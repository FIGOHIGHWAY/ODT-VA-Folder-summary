import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { extractScanDateFromFilename } from './scanDate.js';

const { Pool } = pg;

const connectionString =
	env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/va_scan';

export const pool = new Pool({ connectionString });

/**
 * Extract a bare hostname from a finding's target, which may already be a
 * hostname (Nessus) or a full origin URL (ZAP).
 * @param {string|null|undefined} target
 * @returns {string|null}
 */
export function extractDomain(target) {
	if (!target) return null;
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
		try {
			return new URL(target).hostname.toLowerCase();
		} catch {
			return null;
		}
	}
	return target.split(/[/:]/)[0].toLowerCase() || null;
}

/**
 * Pick the domain to file a report under: the hostname shared by most of its
 * findings, so one stray target doesn't misfile the whole report.
 * @param {Array<{ target?: string|null }>} findings
 * @returns {string|null}
 */
function pickDomain(findings) {
	/** @type {Map<string, number>} */
	const counts = new Map();
	for (const f of findings) {
		const domain = extractDomain(f.target);
		if (!domain) continue;
		counts.set(domain, (counts.get(domain) ?? 0) + 1);
	}
	let best = null;
	let bestCount = 0;
	for (const [domain, count] of counts) {
		if (count > bestCount) {
			best = domain;
			bestCount = count;
		}
	}
	return best;
}

/**
 * Look up a previously imported report by its content hash (sha256 of the
 * raw uploaded file), so a duplicate upload can be recognized and skipped
 * instead of creating a second copy of the same findings.
 * @param {string} contentHash
 * @returns {Promise<{ id: number, original_filename: string, imported_at: Date }|null>}
 */
export async function findReportByContentHash(contentHash) {
	if (!contentHash) return null;
	const { rows } = await pool.query(
		`SELECT id, original_filename, imported_at FROM reports WHERE content_hash = $1 LIMIT 1`,
		[contentHash]
	);
	return rows[0] ?? null;
}

/**
 * Insert a parsed report and its findings inside one transaction.
 * @param {{ sourceTool: 'nessus'|'zap'|'burp', originalFilename: string, findings: Array<object>, contentHash?: string|null, rawHtmlGz?: Buffer|null, domainOverride?: string|null }} input
 * @returns {Promise<{ reportId: number, insertedCount: number, domain: string|null }>}
 */
export async function insertReport({
	sourceTool,
	originalFilename,
	findings,
	contentHash = null,
	rawHtmlGz = null,
	domainOverride = null
}) {
	// When a scan targets an IP but sends a chosen Host header, the findings'
	// target is the IP, so pickDomain would file the report under the IP. The
	// Host header is the real site, so prefer it as the report's domain.
	const domain = domainOverride || pickDomain(findings);
	const scannedAt = extractScanDateFromFilename(originalFilename);
	const client = await pool.connect();
	try {
		await client.query('BEGIN');

		const reportResult = await client.query(
			`INSERT INTO reports (source_tool, original_filename, domain, content_hash, scanned_at, raw_html)
			 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
			[sourceTool, originalFilename, domain, contentHash, scannedAt, rawHtmlGz]
		);
		const reportId = reportResult.rows[0].id;

		for (const f of findings) {
			await client.query(
				`INSERT INTO findings
					(report_id, source_tool, target, identifier, title, severity, description,
					 solution, cvss_score, cve, affected_url_or_port, confidence, raw_evidence)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
				[
					reportId,
					f.source_tool,
					f.target ?? null,
					f.identifier,
					f.title,
					f.severity,
					f.description ?? null,
					f.solution ?? null,
					f.cvss_score ?? null,
					f.cve ?? null,
					f.affected_url_or_port ?? null,
					f.confidence ?? null,
					f.raw_evidence ?? null
				]
			);
		}

		await client.query('COMMIT');
		return { reportId, insertedCount: findings.length, domain };
	} catch (err) {
		await client.query('ROLLBACK');
		throw err;
	} finally {
		client.release();
	}
}

/**
 * Delete a report and every finding filed under it (findings cascade via
 * the report_id foreign key). Irreversible — also discards the stored
 * original file, if one was kept.
 * @param {number} reportId
 * @returns {Promise<{ deleted: boolean, domain: string|null, originalFilename: string|null }>}
 */
export async function deleteReport(reportId) {
	const { rows } = await pool.query(
		`DELETE FROM reports WHERE id = $1 RETURNING domain, original_filename`,
		[reportId]
	);
	if (rows.length === 0) return { deleted: false, domain: null, originalFilename: null };
	return { deleted: true, domain: rows[0].domain, originalFilename: rows[0].original_filename };
}

/**
 * List the most recently imported reports with their finding counts,
 * grouped into folders by domain (null/unrecognized domain goes into an
 * "unknown" bucket). Folders are ordered by most recently active report.
 * @param {number} limit
 * @returns {Promise<Array<{ domain: string, reports: Array<object> }>>}
 */
export async function listReportsByDomain(limit = 200) {
	const { rows } = await pool.query(
		`SELECT r.id, r.source_tool, r.original_filename, r.imported_at, r.domain,
		        r.raw_html IS NOT NULL AS has_original,
		        COUNT(f.id)::int AS finding_count
		 FROM reports r
		 LEFT JOIN findings f ON f.report_id = r.id
		 GROUP BY r.id
		 ORDER BY r.imported_at DESC
		 LIMIT $1`,
		[limit]
	);

	/** @type {Map<string, Array<object>>} */
	const byDomain = new Map();
	for (const row of rows) {
		const key = row.domain || 'unknown';
		if (!byDomain.has(key)) byDomain.set(key, []);
		byDomain.get(key).push(row);
	}

	return [...byDomain.entries()]
		.map(([domain, reportsInDomain]) => ({ domain, reports: reportsInDomain }))
		.sort((a, b) => {
			if (a.domain === 'unknown') return 1;
			if (b.domain === 'unknown') return -1;
			return new Date(b.reports[0].imported_at) - new Date(a.reports[0].imported_at);
		});
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

// Reusable CTE: for each domain (treating a missing domain as its own
// 'unknown' group), the set of report ids from its most recent scan round
// (every report whose *effective* date — scanned_at when we could recover
// it from the filename, else imported_at — falls on that domain's latest
// such date). Joined against wherever "only the latest round" should
// apply — the dashboard summarizes the current state, not the full scan
// history. scanned_at matters because batch/catch-up uploads can happen
// months after the scan actually ran, which would otherwise group an old
// scan into a "round" alongside unrelated recent uploads.
const LATEST_ROUND_REPORTS_CTE = `
	WITH report_dates AS (
		SELECT id, COALESCE(domain, 'unknown') AS domain_key,
		       COALESCE(scanned_at, imported_at)::date AS effective_date
		FROM reports
	),
	domain_latest_date AS (
		SELECT domain_key, MAX(effective_date) AS max_date
		FROM report_dates
		GROUP BY domain_key
	),
	latest_round_reports AS (
		SELECT rd.id
		FROM report_dates rd
		JOIN domain_latest_date d ON d.domain_key = rd.domain_key AND rd.effective_date = d.max_date
	)
`;

// Triage decisions apply per domain + normalized title (findings.title_key),
// so they carry over to later scan rounds. Both fragments expect the
// findings table aliased `f` and reports aliased `r`.
const TRIAGE_JOIN = `LEFT JOIN finding_triage ft
	ON ft.domain = COALESCE(r.domain, 'unknown') AND ft.title_key = f.title_key`;
const TRIAGE_COLUMNS = `COALESCE(r.domain, 'unknown') AS triage_domain, ft.status AS triage_status, ft.reason AS triage_reason,
	ft.decided_by AS triage_by, ft.decided_at AS triage_at`;
// Statistics, share links and exports leave out findings marked false positive.
const NOT_FALSE_POSITIVE = `NOT EXISTS (
	SELECT 1 FROM finding_triage ftx
	WHERE ftx.status = 'false_positive'
	  AND ftx.domain = COALESCE(r.domain, 'unknown') AND ftx.title_key = f.title_key)`;

/**
 * Overall counters for the dashboard: totals plus a findings-by-severity and
 * findings-by-tool breakdown, scoped to each domain's most recent scan round
 * only (not the full historical scan record).
 * @returns {Promise<{
 *   totalReports: number, totalFindings: number, totalDomains: number,
 *   yearsCovered: Array<number>,
 *   bySeverity: Array<{ severity: string, count: number }>,
 *   byTool: Array<{ source_tool: string, count: number }>
 * }>}
 */
export async function getDashboardSummary() {
	const [{ rows: totals }, { rows: severityRows }, { rows: toolRows }, { rows: yearRows }] =
		await Promise.all([
			pool.query(
				`${LATEST_ROUND_REPORTS_CTE}
				 SELECT
					(SELECT COUNT(*) FROM latest_round_reports)::int AS total_reports,
					(SELECT COUNT(*) FROM findings f JOIN reports r ON r.id = f.report_id
					  WHERE f.report_id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE})::int AS total_findings,
					(SELECT COUNT(DISTINCT domain) FROM reports WHERE domain IS NOT NULL AND id IN (SELECT id FROM latest_round_reports))::int AS total_domains`
			),
			pool.query(
				`${LATEST_ROUND_REPORTS_CTE}
				 SELECT f.severity, COUNT(*)::int AS count
				 FROM findings f JOIN reports r ON r.id = f.report_id
				 WHERE f.report_id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE}
				 GROUP BY f.severity`
			),
			pool.query(
				`${LATEST_ROUND_REPORTS_CTE}
				 SELECT f.source_tool, COUNT(*)::int AS count
				 FROM findings f JOIN reports r ON r.id = f.report_id
				 WHERE f.report_id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE}
				 GROUP BY f.source_tool`
			),
			pool.query(
				`${LATEST_ROUND_REPORTS_CTE}
				 SELECT DISTINCT EXTRACT(YEAR FROM COALESCE(r.scanned_at, r.imported_at))::int AS year
				 FROM reports r
				 WHERE r.id IN (SELECT id FROM latest_round_reports)
				 ORDER BY year`
			)
		]);

	const countBySeverity = new Map(severityRows.map((r) => [r.severity, r.count]));
	const bySeverity = SEVERITY_ORDER.map((severity) => ({
		severity,
		count: countBySeverity.get(severity) ?? 0
	}));

	return {
		totalReports: totals[0].total_reports,
		totalFindings: totals[0].total_findings,
		totalDomains: totals[0].total_domains,
		yearsCovered: yearRows.map((r) => r.year),
		bySeverity,
		byTool: toolRows
	};
}

/**
 * Findings-by-severity counts broken down per calendar year (by each
 * report's effective date — scanned_at when recoverable, else
 * imported_at), for the dashboard's year-over-year chart — scoped to each
 * domain's latest scan round only.
 * @returns {Promise<Array<{ year: number, total: number, critical: number, high: number, medium: number, low: number, info: number }>>}
 */
export async function getYearlyBreakdown() {
	const { rows } = await pool.query(
		`${LATEST_ROUND_REPORTS_CTE}
		 SELECT EXTRACT(YEAR FROM COALESCE(r.scanned_at, r.imported_at))::int AS year,
		        f.severity, COUNT(*)::int AS count
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 WHERE f.report_id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE}
		 GROUP BY year, f.severity
		 ORDER BY year`
	);

	/** @type {Map<number, object>} */
	const byYear = new Map();
	for (const row of rows) {
		if (!byYear.has(row.year)) {
			byYear.set(
				row.year,
				Object.fromEntries([
					['year', row.year],
					['total', 0],
					...SEVERITY_ORDER.map((s) => [s, 0])
				])
			);
		}
		const entry = byYear.get(row.year);
		entry[row.severity] = row.count;
		entry.total += row.count;
	}

	return [...byYear.values()].sort((a, b) => a.year - b.year);
}

// How many of the most recent buckets each period returns, so a long history
// doesn't render hundreds of bars.
const ACTIVITY_BUCKETS = { day: 90, week: 52, month: 36, year: 100 };

/**
 * Activity over time: for each period bucket (day / week / month / year, by
 * each report's effective date — scanned_at when recoverable, else
 * imported_at), how many reports were imported and how many findings were
 * found, broken down by severity. Unlike the dashboard's other stats this
 * spans the *whole* scan history (every round), since it answers "how much
 * scanning happened when", not "what's the current state". False positives are
 * excluded from the finding counts. Returns the most recent buckets only.
 * @param {'day'|'week'|'month'|'year'} period
 * @returns {Promise<Array<{ bucket: string, reports: number, total: number,
 *   critical: number, high: number, medium: number, low: number, info: number }>>}
 */
export async function getActivityBreakdown(period = 'month') {
	if (!Object.prototype.hasOwnProperty.call(ACTIVITY_BUCKETS, period)) {
		throw new Error(`ช่วงเวลาไม่ถูกต้อง: ${period} (รองรับ day, week, month, year)`);
	}

	const [{ rows: sevRows }, { rows: repRows }] = await Promise.all([
		pool.query(
			`SELECT date_trunc($1, COALESCE(r.scanned_at, r.imported_at)) AS bucket,
			        f.severity, COUNT(*)::int AS count
			 FROM findings f
			 JOIN reports r ON r.id = f.report_id
			 WHERE ${NOT_FALSE_POSITIVE}
			 GROUP BY bucket, f.severity`,
			[period]
		),
		pool.query(
			`SELECT date_trunc($1, COALESCE(r.scanned_at, r.imported_at)) AS bucket,
			        COUNT(*)::int AS reports
			 FROM reports r
			 GROUP BY bucket`,
			[period]
		)
	]);

	/** @type {Map<string, object>} */
	const byBucket = new Map();
	const ensure = (iso) => {
		if (!byBucket.has(iso)) {
			byBucket.set(
				iso,
				Object.fromEntries([
					['bucket', iso],
					['reports', 0],
					['total', 0],
					...SEVERITY_ORDER.map((s) => [s, 0])
				])
			);
		}
		return byBucket.get(iso);
	};

	for (const row of repRows) {
		if (!row.bucket) continue;
		ensure(row.bucket.toISOString()).reports = row.reports;
	}
	for (const row of sevRows) {
		if (!row.bucket) continue;
		const entry = ensure(row.bucket.toISOString());
		entry[row.severity] = row.count;
		entry.total += row.count;
	}

	const all = [...byBucket.values()].sort((a, b) => (a.bucket < b.bucket ? -1 : 1));
	return all.slice(-ACTIVITY_BUCKETS[period]);
}

/**
 * Top domains by total finding count, scoped to each domain's latest scan
 * round only (not the full historical scan record) — powers the
 * dashboard's "top domains" table.
 * @param {number} limit
 * @returns {Promise<Array<{ domain: string, count: number, critical: number, high: number }>>}
 */
export async function getTopDomainsByFindingCount(limit = 5) {
	const { rows } = await pool.query(
		`${LATEST_ROUND_REPORTS_CTE}
		 SELECT
		   COALESCE(r.domain, 'unknown') AS domain,
		   COUNT(*)::int AS count,
		   COUNT(*) FILTER (WHERE f.severity = 'critical')::int AS critical,
		   COUNT(*) FILTER (WHERE f.severity = 'high')::int AS high
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 WHERE r.id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE}
		 GROUP BY domain
		 ORDER BY count DESC, domain
		 LIMIT $1`,
		[limit]
	);
	return rows;
}

/**
 * Most frequently found vulnerabilities, grouped by title (ignoring case and
 * punctuation, since tools spell e.g. "Cross-site scripting" differently),
 * scoped to each
 * domain's latest scan round. `severity` narrows to one level; omitted, it
 * covers everything except info (which would otherwise crowd out the list).
 * @param {{ severity?: string|null, limit?: number }} [opts]
 * @returns {Promise<Array<{ title: string, severity: string, count: number,
 *   domains: number, tools: string[] }>>}
 */
export async function getTopVulnerabilities({ severity = null, limit = 10 } = {}) {
	const { rows } = await pool.query(
		`${LATEST_ROUND_REPORTS_CTE}
		 SELECT
		   MODE() WITHIN GROUP (ORDER BY f.title) AS title,
		   (ARRAY_AGG(f.severity ORDER BY
		     ARRAY_POSITION(ARRAY['critical','high','medium','low','info'], f.severity)))[1] AS severity,
		   COUNT(*)::int AS count,
		   COUNT(DISTINCT COALESCE(r.domain, 'unknown'))::int AS domains,
		   ARRAY_AGG(DISTINCT f.source_tool) AS tools
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 WHERE r.id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE}
		   AND (CASE WHEN $1::text IS NULL THEN f.severity <> 'info' ELSE f.severity = $1 END)
		 GROUP BY f.title_key
		 ORDER BY count DESC, domains DESC, title
		 LIMIT $2`,
		[severity, limit]
	);
	return rows;
}

/**
 * Domain breakdown for a single severity — how many findings of that
 * severity each domain has, most first, scoped to each domain's latest scan
 * round. Powers the dashboard's drill-down from a severity total to "which
 * domains does this come from".
 * @param {string} severity
 * @returns {Promise<Array<{ domain: string, count: number }>>}
 */
export async function getDomainCountsBySeverity(severity) {
	const { rows } = await pool.query(
		`${LATEST_ROUND_REPORTS_CTE}
		 SELECT COALESCE(r.domain, 'unknown') AS domain, COUNT(*)::int AS count
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 WHERE f.severity = $1 AND r.id IN (SELECT id FROM latest_round_reports)
		   AND ${NOT_FALSE_POSITIVE}
		 GROUP BY domain
		 ORDER BY count DESC, domain`,
		[severity]
	);
	return rows;
}

/**
 * Findings of a single severity within a single domain, most recent first,
 * scoped to that domain's latest scan round — the next drill-down step
 * after {@link getDomainCountsBySeverity}.
 * @param {string} severity
 * @param {string} domain
 */
export async function listFindingsBySeverityAndDomain(severity, domain) {
	const { rows } = await pool.query(
		`${LATEST_ROUND_REPORTS_CTE}
		 SELECT f.*, r.original_filename, r.imported_at AS report_imported_at, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE f.severity = $1 AND COALESCE(r.domain, 'unknown') = $2
		   AND r.id IN (SELECT id FROM latest_round_reports) AND ${NOT_FALSE_POSITIVE}
		 ORDER BY r.imported_at DESC, f.id`,
		[severity, domain]
	);
	return rows;
}

/**
 * Full-text-ish search across findings (title, identifier, description,
 * solution, CVE, target) and their parent report's domain, case-insensitive.
 * @param {string} query
 * @param {number} limit
 * @returns {Promise<Array<object>>}
 */
export async function searchFindings(query, limit = 200) {
	const trimmed = query.trim();
	if (!trimmed) return [];

	const pattern = `%${trimmed}%`;
	const { rows } = await pool.query(
		`SELECT f.id, f.report_id, f.source_tool, f.target, f.identifier, f.title, f.severity,
		        f.description, f.solution, f.cvss_score, f.cve, f.affected_url_or_port,
		        f.confidence, f.raw_evidence, r.domain, r.original_filename, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE f.title ILIKE $1
		    OR f.identifier ILIKE $1
		    OR f.description ILIKE $1
		    OR f.solution ILIKE $1
		    OR f.cve ILIKE $1
		    OR f.target ILIKE $1
		    OR r.domain ILIKE $1
		 ORDER BY
		   CASE f.severity
		     WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
		     WHEN 'low' THEN 3 ELSE 4
		   END, f.id DESC
		 LIMIT $2`,
		[pattern, limit]
	);
	return rows;
}

/**
 * Get the most recently cached AI summary for a domain, if one exists.
 * @param {string} domain
 */
export async function getAiSummary(domain) {
	const { rows } = await pool.query(
		`SELECT domain, summary, model, finding_count, created_at FROM ai_summaries WHERE domain = $1`,
		[domain]
	);
	return rows[0] ?? null;
}

/**
 * Cache (upsert) an AI-generated summary for a domain.
 * @param {{ domain: string, summary: string, model: string, findingCount: number }} params
 */
export async function saveAiSummary({ domain, summary, model, findingCount }) {
	await pool.query(
		`INSERT INTO ai_summaries (domain, summary, model, finding_count, created_at)
		 VALUES ($1, $2, $3, $4, now())
		 ON CONFLICT (domain) DO UPDATE SET
		   summary = EXCLUDED.summary, model = EXCLUDED.model,
		   finding_count = EXCLUDED.finding_count, created_at = EXCLUDED.created_at`,
		[domain, summary, model, findingCount]
	);
}

/**
 * Get every active (non-revoked) share link for a domain — one domain can
 * have several active links at once, each scoped to a different scan round
 * (round_date), plus at most one "all rounds" link (round_date IS NULL).
 * @param {string} domain
 * @returns {Promise<Array<{ token: string, domain: string, round_date: string|null, created_at: Date }>>}
 */
export async function getActiveShareLinks(domain) {
	const { rows } = await pool.query(
		`SELECT token, domain, round_date, created_at FROM share_links
		 WHERE domain = $1 AND revoked_at IS NULL
		 ORDER BY round_date DESC NULLS LAST, created_at DESC`,
		[domain]
	);
	return rows;
}

/**
 * Get the active share link for a domain scoped to one specific round
 * (or the "all rounds" link when roundDate is null), if one exists.
 * @param {string} domain
 * @param {string|null} roundDate YYYY-MM-DD, or null for the "all rounds" link
 */
export async function getActiveShareLinkForRound(domain, roundDate = null) {
	const { rows } = await pool.query(
		`SELECT token, domain, round_date, created_at FROM share_links
		 WHERE domain = $1 AND revoked_at IS NULL AND round_date IS NOT DISTINCT FROM $2
		 ORDER BY created_at DESC LIMIT 1`,
		[domain, roundDate]
	);
	return rows[0] ?? null;
}

/**
 * Create a new share link for a domain (an unguessable random token — the
 * link itself is the access control, so no login is required to view it),
 * scoped to one scan round, or every round when roundDate is null.
 * @param {{ domain: string, roundDate?: string|null, createdBy?: string|null }} params
 */
export async function createShareLink({ domain, roundDate = null, createdBy = null }) {
	const token = randomBytes(18).toString('base64url');
	const { rows } = await pool.query(
		`INSERT INTO share_links (token, domain, round_date, created_by) VALUES ($1, $2, $3, $4)
		 RETURNING token, domain, round_date, created_at`,
		[token, domain, roundDate, createdBy]
	);
	return rows[0];
}

/**
 * Revoke the active share link for a domain scoped to one specific round
 * (or the "all rounds" link when roundDate is null).
 * @param {string} domain
 * @param {string|null} roundDate
 */
export async function revokeShareLinkForRound(domain, roundDate = null) {
	await pool.query(
		`UPDATE share_links SET revoked_at = now()
		 WHERE domain = $1 AND revoked_at IS NULL AND round_date IS NOT DISTINCT FROM $2`,
		[domain, roundDate]
	);
}

/**
 * List every active (non-revoked) share link across every domain — the
 * central "manage all share links" view, so an admin doesn't have to open
 * each domain folder individually to see what's currently shared.
 * @returns {Promise<Array<{ token: string, domain: string, round_date: string|null, created_by: string|null, created_at: Date }>>}
 */
export async function listAllActiveShareLinks() {
	const { rows } = await pool.query(
		`SELECT token, domain, round_date, created_by, created_at FROM share_links
		 WHERE revoked_at IS NULL
		 ORDER BY created_at DESC`
	);
	return rows;
}

/**
 * Revoke a single share link by its token directly — used by the central
 * link-management page, where the exact token (not just domain+round) is
 * already known.
 * @param {string} token
 */
export async function revokeShareLinkByToken(token) {
	await pool.query(`UPDATE share_links SET revoked_at = now() WHERE token = $1`, [token]);
}

/**
 * Resolve a share token to its domain and scoped round date, or null if the
 * token doesn't exist or has been revoked.
 * @param {string} token
 * @returns {Promise<{ domain: string, roundDate: string|null }|null>}
 */
export async function resolveShareToken(token) {
	const { rows } = await pool.query(
		`SELECT domain, round_date FROM share_links WHERE token = $1 AND revoked_at IS NULL`,
		[token]
	);
	if (!rows[0]) return null;
	return { domain: rows[0].domain, roundDate: rows[0].round_date };
}

/**
 * List reports + finding counts for a single domain, most recent first —
 * the scoped view a share link exposes (no cross-domain data).
 * @param {string} domain
 */
export async function listReportsForDomain(domain) {
	const { rows } = await pool.query(
		`SELECT r.id, r.source_tool, r.original_filename, r.imported_at, r.scanned_at,
		        r.raw_html IS NOT NULL AS has_original,
		        COUNT(f.id)::int AS finding_count
		 FROM reports r
		 LEFT JOIN findings f ON f.report_id = r.id
		 WHERE r.domain = $1
		 GROUP BY r.id
		 ORDER BY COALESCE(r.scanned_at, r.imported_at) DESC`,
		[domain]
	);
	return rows;
}

/**
 * List every finding across every report filed under a domain, most severe
 * first — the flattened view a share link shows.
 * @param {string} domain
 */
export async function listFindingsForDomain(domain) {
	const { rows } = await pool.query(
		`SELECT f.*, r.original_filename, r.imported_at AS report_imported_at, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE r.domain = $1
		 ORDER BY
		   CASE f.severity
		     WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
		     WHEN 'low' THEN 3 ELSE 4
		   END, f.id`,
		[domain]
	);
	return rows;
}

/**
 * Reports for a single domain scoped to one scan round (by effective date —
 * scanned_at when recoverable, else imported_at), or every report when
 * roundDate is null. Backs a round-scoped share link.
 * @param {string} domain
 * @param {string|null} roundDate YYYY-MM-DD, or null for every round
 */
export async function listReportsForDomainRound(domain, roundDate) {
	if (roundDate === null) return listReportsForDomain(domain);
	const { rows } = await pool.query(
		`SELECT r.id, r.source_tool, r.original_filename, r.imported_at, r.scanned_at,
		        COUNT(f.id)::int AS finding_count
		 FROM reports r
		 LEFT JOIN findings f ON f.report_id = r.id
		 WHERE r.domain = $1 AND COALESCE(r.scanned_at, r.imported_at)::date = $2
		 GROUP BY r.id
		 ORDER BY COALESCE(r.scanned_at, r.imported_at) DESC`,
		[domain, roundDate]
	);
	return rows;
}

/**
 * Findings for a single domain scoped to one scan round (by effective
 * date), or every finding when roundDate is null. Backs a round-scoped
 * share link.
 * @param {string} domain
 * @param {string|null} roundDate YYYY-MM-DD, or null for every round
 */
export async function listFindingsForDomainRound(domain, roundDate) {
	if (roundDate === null) return listFindingsForDomain(domain);
	const { rows } = await pool.query(
		`SELECT f.*, r.original_filename, r.imported_at AS report_imported_at, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE r.domain = $1 AND COALESCE(r.scanned_at, r.imported_at)::date = $2
		 ORDER BY
		   CASE f.severity
		     WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
		     WHEN 'low' THEN 3 ELSE 4
		   END, f.id`,
		[domain, roundDate]
	);
	return rows;
}

/**
 * Findings for only the most recent scan "round" of a domain — every report
 * imported on the same calendar date as the domain's latest import (so a
 * ZAP+Nessus pair uploaded together the same day counts as one round, but
 * older rounds are excluded). Used for exports, where "latest" should mean
 * the newest scan, not every scan ever run against the domain.
 * @param {string} domain
 */
export async function listFindingsForLatestRound(domain) {
	const { rows } = await pool.query(
		`WITH latest_date AS (
			SELECT MAX(imported_at::date) AS d FROM reports WHERE domain = $1
		 )
		 SELECT f.*, r.original_filename, r.imported_at AS report_imported_at, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE r.domain = $1 AND r.imported_at::date = (SELECT d FROM latest_date)
		 ORDER BY
		   CASE f.severity
		     WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
		     WHEN 'low' THEN 3 ELSE 4
		   END, f.id`,
		[domain]
	);
	return rows;
}

/**
 * Get a single central setting's value (e.g. the AI system prompt), or null
 * if it has never been set (caller should fall back to a hardcoded default).
 * @param {string} key
 * @returns {Promise<string|null>}
 */
export async function getSetting(key) {
	const { rows } = await pool.query(`SELECT value FROM settings WHERE key = $1`, [key]);
	return rows[0]?.value ?? null;
}

/**
 * Upsert a central setting.
 * @param {{ key: string, value: string, updatedBy?: string|null }} params
 */
export async function setSetting({ key, value, updatedBy = null }) {
	await pool.query(
		`INSERT INTO settings (key, value, updated_at, updated_by)
		 VALUES ($1, $2, now(), $3)
		 ON CONFLICT (key) DO UPDATE SET
		   value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
		[key, value, updatedBy]
	);
}

/**
 * List every email added to the DB-managed allowlist (in addition to the
 * ALLOWED_EMAILS env var), most recently added first.
 * @returns {Promise<Array<{ email: string, note: string|null, role: string, added_by: string|null, added_at: Date }>>}
 */
export async function listAllowedUsers() {
	const { rows } = await pool.query(
		`SELECT email, note, role, added_by, added_at FROM allowed_users ORDER BY added_at DESC`
	);
	return rows;
}

/**
 * Add an email to the DB-managed allowlist, or update its note/role if it's
 * already there.
 * @param {{ email: string, note?: string|null, role?: string, addedBy?: string|null }} params
 */
export async function addAllowedUser({ email, note = null, role = 'user', addedBy = null }) {
	const normalized = email.trim().toLowerCase();
	await pool.query(
		`INSERT INTO allowed_users (email, note, role, added_by, added_at)
		 VALUES ($1, $2, $3, $4, now())
		 ON CONFLICT (email) DO UPDATE SET note = EXCLUDED.note, role = EXCLUDED.role, added_by = EXCLUDED.added_by`,
		[normalized, note, role, addedBy]
	);
}

/**
 * Change the role of an existing DB-managed allowlist entry.
 * @param {string} email
 * @param {string} role
 */
export async function setAllowedUserRole(email, role) {
	await pool.query(`UPDATE allowed_users SET role = $2 WHERE email = $1`, [
		email.trim().toLowerCase(),
		role
	]);
}

/**
 * Look up the role for a DB-managed allowlist entry, or null if the email
 * isn't in the table (e.g. it's only in the ALLOWED_EMAILS env var).
 * @param {string} email
 * @returns {Promise<string|null>}
 */
export async function getAllowedUserRole(email) {
	const { rows } = await pool.query(`SELECT role FROM allowed_users WHERE email = $1`, [
		email.trim().toLowerCase()
	]);
	return rows[0]?.role ?? null;
}

/**
 * Remove an email from the DB-managed allowlist. Emails from the
 * ALLOWED_EMAILS env var are not affected — this can't lock out whoever is
 * configured there.
 * @param {string} email
 */
export async function removeAllowedUser(email) {
	await pool.query(`DELETE FROM allowed_users WHERE email = $1`, [email.trim().toLowerCase()]);
}

/**
 * Check whether an email exists in the DB-managed allowlist.
 * @param {string} email
 */
export async function isEmailInAllowedUsers(email) {
	const { rows } = await pool.query(`SELECT 1 FROM allowed_users WHERE email = $1`, [
		email.trim().toLowerCase()
	]);
	return rows.length > 0;
}

/**
 * Get a user's own AI Gateway credentials (per-user — never a shared/global
 * key), or null if they haven't connected one yet.
 * @param {string} email
 * @returns {Promise<{ email: string, api_key: string, base_url: string|null, model: string|null, updated_at: Date }|null>}
 */
export async function getUserAiKey(email) {
	const { rows } = await pool.query(
		`SELECT email, api_key, base_url, model, updated_at FROM user_ai_keys WHERE email = $1`,
		[email.trim().toLowerCase()]
	);
	return rows[0] ?? null;
}

/**
 * Save (upsert) a user's own AI Gateway credentials.
 * @param {{ email: string, apiKey: string, baseUrl?: string|null, model?: string|null }} params
 */
export async function setUserAiKey({ email, apiKey, baseUrl = null, model = null }) {
	await pool.query(
		`INSERT INTO user_ai_keys (email, api_key, base_url, model, updated_at)
		 VALUES ($1, $2, $3, $4, now())
		 ON CONFLICT (email) DO UPDATE SET
		   api_key = EXCLUDED.api_key, base_url = EXCLUDED.base_url,
		   model = EXCLUDED.model, updated_at = now()`,
		[email.trim().toLowerCase(), apiKey, baseUrl, model]
	);
}

/**
 * Remove a user's own AI Gateway credentials (disconnect).
 * @param {string} email
 */
export async function deleteUserAiKey(email) {
	await pool.query(`DELETE FROM user_ai_keys WHERE email = $1`, [email.trim().toLowerCase()]);
}

/**
 * List findings for a given report.
 * @param {number} reportId
 */
/**
 * Fetch a report's own metadata (tool, filename, domain, dates) plus the
 * originating scan job's target, if it came from a live scan — so a
 * zero-finding report can still show what was actually scanned instead of
 * rendering as a blank page.
 * @param {number} reportId
 */
export async function getReportMeta(reportId) {
	const { rows } = await pool.query(
		`SELECT r.id, r.source_tool, r.original_filename, r.domain, r.scanned_at, r.imported_at,
		        sj.target AS scan_target, sj.extra AS scan_extra, sj.resolved_targets AS scan_resolved_targets
		 FROM reports r
		 LEFT JOIN scan_jobs sj ON sj.report_id = r.id
		 WHERE r.id = $1`,
		[reportId]
	);
	return rows[0] ?? null;
}

export async function listFindingsForReport(reportId) {
	// Only the columns the PDF export reads (group-by-title + network summary +
	// false-positive filter). SELECT f.* pulled heavy columns (raw payloads,
	// descriptions) the PDF never uses, which blew up memory on 10k-finding
	// reports. Add a column here if a new consumer of this function needs it.
	const { rows } = await pool.query(
		`SELECT f.title, f.title_key, f.severity, f.target, f.affected_url_or_port,
		        f.cve, f.cvss_score, f.solution, f.source_tool, f.confidence,
		        ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE f.report_id = $1 ORDER BY
		 CASE f.severity
		   WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
		   WHEN 'low' THEN 3 ELSE 4
		 END, f.id`,
		[reportId]
	);
	return rows;
}

/**
 * Light finding list for the report page: the columns needed to render and
 * group the table, WITHOUT the heavy description/solution/raw_evidence. A
 * single ZAP scan can have tens of thousands of findings whose raw_evidence
 * alone is tens of MB — shipping all of that to the browser froze the tab.
 * The full detail of one finding is fetched on demand via getFindingDetail.
 * @param {number} reportId
 */
export async function listFindingSummariesForReport(reportId) {
	const { rows } = await pool.query(
		`SELECT f.id, f.report_id, f.source_tool, f.target, f.identifier, f.title,
		        f.title_key, f.severity, f.cvss_score, f.cve, f.affected_url_or_port,
		        f.confidence, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE f.report_id = $1 ORDER BY
		 CASE f.severity
		   WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2
		   WHEN 'low' THEN 3 ELSE 4
		 END, f.id`,
		[reportId]
	);
	return rows;
}

/**
 * Full detail of a single finding, including the heavy columns omitted from
 * the list, for lazy-loading when a row is expanded on the report page.
 * @param {number} findingId
 */
export async function getFindingDetail(findingId) {
	const { rows } = await pool.query(
		`SELECT f.*, ${TRIAGE_COLUMNS}
		 FROM findings f
		 JOIN reports r ON r.id = f.report_id
		 ${TRIAGE_JOIN}
		 WHERE f.id = $1`,
		[findingId]
	);
	return rows[0] ?? null;
}

/**
 * Whether a report still has its original uploaded file kept (only true
 * for uploads from after this feature shipped) — cheap existence check
 * that doesn't fetch the (potentially large) blob itself.
 * @param {number} reportId
 */
export async function hasOriginalFile(reportId) {
	const { rows } = await pool.query(
		`SELECT raw_html IS NOT NULL AS has_it FROM reports WHERE id = $1`,
		[reportId]
	);
	return rows[0]?.has_it ?? false;
}

/**
 * Get the original uploaded file (still gzip-compressed) for a report, if
 * we kept one — only uploads from after this feature shipped have it;
 * older reports return null for raw_html.
 * @param {number} reportId
 * @returns {Promise<{ original_filename: string, raw_html: Buffer|null }|null>}
 */
export async function getReportRawHtml(reportId) {
	const { rows } = await pool.query(
		`SELECT original_filename, source_tool, raw_html FROM reports WHERE id = $1`,
		[reportId]
	);
	return rows[0] ?? null;
}

/**
 * Record a newly launched scan job (Nessus scan id / OpenVAS task id / Nuclei
 * job id) so its status survives page reloads and shows up in the scan
 * history list.
 * @param {{ tool: 'nessus'|'openvas'|'nuclei', target: string, externalId: string, extra?: string|null, createdBy?: string|null }} params
 * @returns {Promise<number>} the new scan_jobs row id
 */
export async function insertScanJob({
	tool,
	target,
	externalId,
	extra = null,
	resolvedTargets = null,
	createdBy = null
}) {
	const { rows } = await pool.query(
		`INSERT INTO scan_jobs (tool, target, external_id, extra, resolved_targets, created_by)
		 VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
		[tool, target, externalId, extra, resolvedTargets, createdBy]
	);
	return rows[0].id;
}

/**
 * Mark the scan job matching (tool, externalId) as finished, either
 * successfully (with the resulting report id) or with an error.
 * @param {'nessus'|'openvas'|'nuclei'} tool
 * @param {string} externalId
 * @param {{ status: 'done'|'error', reportId?: number|null, errorMessage?: string|null }} update
 */
export async function updateScanJobByExternalId(tool, externalId, { status, reportId = null, errorMessage = null }) {
	await pool.query(
		`UPDATE scan_jobs SET status = $1, report_id = $2, error_message = $3, updated_at = now()
		 WHERE tool = $4 AND external_id = $5`,
		[status, reportId, errorMessage, tool, externalId]
	);
}

/**
 * One scan job by (tool, externalId) — used by the service API to report a
 * scan's state to the system that launched it.
 * @param {'nessus'|'openvas'|'nuclei'} tool
 * @param {string} externalId
 */
export async function getScanJobByExternalId(tool, externalId) {
	const { rows } = await pool.query(
		`SELECT id, tool, target, external_id, extra, status, report_id, error_message, created_by, created_at, updated_at
		 FROM scan_jobs WHERE tool = $1 AND external_id = $2 ORDER BY id DESC LIMIT 1`,
		[tool, externalId]
	);
	return rows[0] ?? null;
}

/**
 * How many scans one caller (scan_jobs.created_by) has running right now —
 * the service API caps this per calling system.
 * @param {string} createdBy
 */
export async function countRunningScanJobsBy(createdBy) {
	const { rows } = await pool.query(
		`SELECT count(*)::int AS n FROM scan_jobs WHERE created_by = $1 AND status = 'running'`,
		[createdBy]
	);
	return rows[0]?.n ?? 0;
}

/**
 * List the most recent scan jobs across all tools, for the scan history view.
 * @param {number} limit
 */
export async function listRecentScanJobs(limit = 30) {
	const { rows } = await pool.query(
		`SELECT sj.id, sj.tool, sj.target, sj.external_id, sj.extra, sj.resolved_targets, sj.status,
		        sj.report_id, sj.error_message, sj.created_by, sj.created_at, r.original_filename
		 FROM scan_jobs sj
		 LEFT JOIN reports r ON r.id = sj.report_id
		 ORDER BY sj.created_at DESC
		 LIMIT $1`,
		[limit]
	);
	return rows;
}

/** List saved IP/target groups, newest first, for reuse across scan tools. */
export async function listIpGroups() {
	const { rows } = await pool.query(`SELECT id, name, targets, created_by, created_at FROM ip_groups ORDER BY created_at DESC`);
	return rows;
}

/**
 * Save a named group of targets (comma/newline-separated) so it can be
 * re-selected later instead of retyping the same host list.
 * @param {{ name: string, targets: string, createdBy?: string|null }} params
 * @returns {Promise<number>} the new ip_groups row id
 */
export async function createIpGroup({ name, targets, createdBy = null }) {
	const { rows } = await pool.query(
		`INSERT INTO ip_groups (name, targets, created_by) VALUES ($1, $2, $3) RETURNING id`,
		[name, targets, createdBy]
	);
	return rows[0].id;
}

/** @param {number} id */
export async function deleteIpGroup(id) {
	await pool.query(`DELETE FROM ip_groups WHERE id = $1`, [id]);
}

/** Every host-registry entry, for the management page and for annotating findings. */
export async function listHostRegistry() {
	const { rows } = await pool.query(
		`SELECT id, ip, hostname, label, note, created_by, created_at, updated_at
		 FROM host_registry ORDER BY hostname NULLS LAST, ip`
	);
	return rows;
}

/**
 * Add or update a host entry, keyed by IP (one physical server = one IP).
 * Re-saving an existing IP updates its hostname/label/note.
 * @param {{ ip: string, hostname?: string|null, label: string, note?: string|null, savedBy?: string|null }} input
 */
export async function upsertHostEntry({ ip, hostname = null, label, note = null, savedBy = null }) {
	const { rows } = await pool.query(
		`INSERT INTO host_registry (ip, hostname, label, note, created_by)
		 VALUES ($1, $2, $3, $4, $5)
		 ON CONFLICT (ip) DO UPDATE
		   SET hostname = EXCLUDED.hostname, label = EXCLUDED.label,
		       note = EXCLUDED.note, updated_at = now()
		 RETURNING id`,
		[ip, hostname, label, note, savedBy]
	);
	return rows[0].id;
}

export async function deleteHostEntry(id) {
	await pool.query(`DELETE FROM host_registry WHERE id = $1`, [id]);
}

export const TRIAGE_STATUSES = ['confirmed', 'false_positive', 'accepted_risk'];

/**
 * Record a triage decision for every finding with this normalized title on
 * this domain — current and future scan rounds alike.
 * @param {{ domain: string, titleKey: string, status: string, reason?: string|null, decidedBy?: string|null }} input
 */
export async function setFindingTriage({ domain, titleKey, status, reason = null, decidedBy = null }) {
	const { rows } = await pool.query(
		`INSERT INTO finding_triage (domain, title_key, status, reason, decided_by, decided_at)
		 VALUES ($1, $2, $3, $4, $5, now())
		 ON CONFLICT (domain, title_key) DO UPDATE
		   SET status = EXCLUDED.status, reason = EXCLUDED.reason,
		       decided_by = EXCLUDED.decided_by, decided_at = now()
		 RETURNING status AS triage_status, reason AS triage_reason,
		           decided_by AS triage_by, decided_at AS triage_at`,
		[domain, titleKey, status, reason, decidedBy]
	);
	return rows[0];
}

/** Undo a triage decision, returning those findings to "not yet reviewed". */
export async function clearFindingTriage(domain, titleKey) {
	await pool.query(`DELETE FROM finding_triage WHERE domain = $1 AND title_key = $2`, [domain, titleKey]);
}

/** Registry entries for one hostname — the distinct servers that share the name. */
export async function listHostRegistryByHostname(hostname) {
	const { rows } = await pool.query(
		`SELECT id, ip, hostname, label, note FROM host_registry WHERE lower(hostname) = lower($1) ORDER BY ip`,
		[hostname]
	);
	return rows;
}
