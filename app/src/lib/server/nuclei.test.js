import { describe, it, expect } from 'vitest';
import { parseTemplateUpdateOutput } from './nuclei.js';

describe('parseTemplateUpdateOutput', () => {
	it('reads the version and the added/modified/removed counts', () => {
		const out = [
			'[INF] Successfully updated nuclei-templates (v10.5.3) to /home/phonhat/nuclei-templates. GoodLuck!',
			'Nuclei Templates v10.5.3 Changelog',
			'┌───────┬───────┬──────────┬─────────┐',
			'│ TOTAL │ ADDED │ MODIFIED │ REMOVED │',
			'├───────┼───────┼──────────┼─────────┤',
			'│ 4906  │ 451   │ 4454     │ 1       │',
			'└───────┴───────┴──────────┴─────────┘'
		].join('\n');
		expect(parseTemplateUpdateOutput(out)).toEqual({
			version: 'v10.5.3',
			summary: { added: 451, modified: 4454, removed: 1 }
		});
	});

	it('treats "No new updates found" as a zero-change success', () => {
		const r = parseTemplateUpdateOutput('[INF] No new updates found for nuclei templates');
		expect(r.summary).toEqual({ added: 0, modified: 0, removed: 0 });
	});

	it('returns nulls when the output is unrecognisable', () => {
		expect(parseTemplateUpdateOutput('connection timed out')).toEqual({ version: null, summary: null });
	});
});
