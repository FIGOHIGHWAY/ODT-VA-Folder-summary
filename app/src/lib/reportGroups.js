import { needsReviewReason } from './triage.js';

const SEV_RANK = { critical: 5, high: 4, medium: 3, low: 2, info: 1, informational: 1 };
const sevRank = (s) => SEV_RANK[(s ?? '').toLowerCase()] ?? 0;

/**
 * Collapse a report's findings into one group per vulnerability title
 * (`triage_domain | title_key`), the way the report page shows them, and do it
 * on the server so the browser never receives tens of thousands of raw rows.
 *
 * A single ZAP scan can report the same issue on thousands of URLs. The
 * aggregate fields (highest severity, highest CVSS, a CVE, needs-review) are
 * computed over EVERY instance, but only the first `instanceCap` instances
 * travel to the client for the row's expander — `instanceCount` keeps the real
 * total for the "N จุด" badge and the "…and N more" note.
 *
 * @param {Array<any>} findings rows from listFindingSummariesForReport
 * @param {number} [instanceCap] instances kept per group (default 300)
 * @returns {Array<any>} groups, most severe first then largest
 */
export function groupReportFindings(findings, instanceCap = 300) {
	/** @type {Map<string, any>} */
	const map = new Map();
	for (const f of findings) {
		const key = `${f.triage_domain}|${f.title_key}`;
		let g = map.get(key);
		if (!g) {
			g = {
				key,
				title: f.title,
				title_key: f.title_key,
				triage_domain: f.triage_domain,
				triage_status: f.triage_status,
				triage_reason: f.triage_reason,
				severity: f.severity,
				identifier: f.identifier,
				cvss_score: f.cvss_score,
				cve: f.cve,
				needsReview: false,
				instanceCount: 0,
				instances: []
			};
			map.set(key, g);
		}
		g.instanceCount += 1;
		if (g.instances.length < instanceCap) g.instances.push(f);
		if (sevRank(f.severity) > sevRank(g.severity)) g.severity = f.severity;
		if ((Number(f.cvss_score) || 0) > (Number(g.cvss_score) || 0)) g.cvss_score = f.cvss_score;
		if (f.cve && !g.cve) g.cve = f.cve;
		if (needsReviewReason(f)) g.needsReview = true;
	}
	return [...map.values()].sort(
		(a, b) => sevRank(b.severity) - sevRank(a.severity) || b.instanceCount - a.instanceCount
	);
}
