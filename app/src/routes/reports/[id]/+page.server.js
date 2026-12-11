import { error } from '@sveltejs/kit';
import { listFindingSummariesForReport, hasOriginalFile, getReportMeta, listHostRegistry } from '$lib/server/db.js';
import { buildNetworkSummary } from '$lib/server/cidr.js';
import { canDelete, canUpload } from '$lib/server/permissions.js';
import { withoutFalsePositives } from '$lib/triage.js';
import { groupReportFindings } from '$lib/reportGroups.js';

// Instances kept per group sent to the browser. A report can hold tens of
// thousands of findings; grouping + this cap keep the page payload small.
const REPORT_INSTANCE_CAP = 300;

export async function load({ params, locals }) {
	const reportId = Number(params.id);
	if (!Number.isInteger(reportId)) {
		throw error(400, 'invalid report id');
	}
	const [findings, hasOriginal, meta, hosts] = await Promise.all([
		listFindingSummariesForReport(reportId),
		hasOriginalFile(reportId),
		getReportMeta(reportId),
		listHostRegistry()
	]);
	if (!meta) {
		throw error(404, 'report not found');
	}
	const networkSummary = meta.scan_target ? buildNetworkSummary(meta.scan_target, withoutFalsePositives(findings)) : null;
	// Group on the server and send only the groups (plus a capped slice of each
	// group's instances), never the full findings list — a 10k-finding report
	// otherwise shipped 10k rows to the browser and froze it.
	return {
		reportId,
		groups: groupReportFindings(findings, REPORT_INSTANCE_CAP),
		totalInstances: findings.length,
		instanceCap: REPORT_INSTANCE_CAP,
		hasOriginal,
		meta,
		networkSummary,
		hosts,
		canDelete: canDelete(locals.user?.role ?? 'user'),
		canTriage: canUpload(locals.user?.role ?? 'user')
	};
}
