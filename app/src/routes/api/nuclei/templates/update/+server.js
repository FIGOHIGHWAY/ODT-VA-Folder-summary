import { json } from '@sveltejs/kit';
import { canUpload } from '$lib/server/permissions.js';
import { startTemplateUpdate, getTemplateUpdateStatus } from '$lib/server/nuclei.js';

// GET: current state of the nuclei-templates update. POST: start one.
export function GET({ locals }) {
	if (!canUpload(locals.user?.role ?? 'user')) return json({ error: 'ไม่มีสิทธิ์' }, { status: 403 });
	return json(getTemplateUpdateStatus());
}

export function POST({ locals }) {
	if (!canUpload(locals.user?.role ?? 'user')) return json({ error: 'ไม่มีสิทธิ์' }, { status: 403 });
	try {
		const by = locals.user?.email ?? locals.user?.name ?? null;
		return json(startTemplateUpdate(by));
	} catch (err) {
		return json({ error: err instanceof Error ? err.message : String(err) }, { status: 502 });
	}
}
