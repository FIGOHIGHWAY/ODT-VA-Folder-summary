import { describe, it, expect } from 'vitest';
import { groupReportFindings } from './reportGroups.js';

const f = (over) => ({
	id: Math.random(),
	triage_domain: 'web.kku.ac.th',
	title_key: 'xss',
	title: 'Reflected XSS',
	severity: 'medium',
	cvss_score: null,
	cve: null,
	triage_status: null,
	triage_reason: null,
	confidence: null,
	...over
});

describe('groupReportFindings', () => {
	it('collapses one issue on many URLs into a single group with the real count', () => {
		const findings = Array.from({ length: 5000 }, (_, i) => f({ id: i, affected_url_or_port: `https://web.kku.ac.th/p/${i}` }));
		const groups = groupReportFindings(findings, 300);
		expect(groups).toHaveLength(1);
		expect(groups[0].instanceCount).toBe(5000);
		// Only the cap travels to the browser, not all 5000.
		expect(groups[0].instances).toHaveLength(300);
	});

	it('keeps the highest severity, cvss and a cve across instances', () => {
		const groups = groupReportFindings([
			f({ id: 1, severity: 'low', cvss_score: 2.1 }),
			f({ id: 2, severity: 'critical', cvss_score: 9.1, cve: 'CVE-2026-1' }),
			f({ id: 3, severity: 'medium', cvss_score: 5 })
		]);
		expect(groups[0].severity).toBe('critical');
		expect(groups[0].cvss_score).toBe(9.1);
		expect(groups[0].cve).toBe('CVE-2026-1');
		expect(groups[0].instanceCount).toBe(3);
	});

	it('separates different titles and hosts, sorted by severity then size', () => {
		const groups = groupReportFindings([
			f({ title_key: 'xss', severity: 'low' }),
			f({ title_key: 'sqli', severity: 'critical' }),
			f({ title_key: 'sqli', severity: 'critical', triage_domain: 'other.kku.ac.th' })
		]);
		expect(groups.map((g) => g.key)).toEqual([
			'web.kku.ac.th|sqli',
			'other.kku.ac.th|sqli',
			'web.kku.ac.th|xss'
		]);
	});
});
