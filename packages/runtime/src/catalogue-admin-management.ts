import type { Env } from './env.ts';
import { json, readJsonBody } from './http.ts';
import { applyRateLimit } from './ratelimit.ts';
import { requireCatalogueAdmin } from './catalogue-admin-auth.ts';
import { constantTimeEqual } from '@staticlayer/protocol';

type ManagedRole = 'catalog_admin' | 'catalog_editor';
type ManagedStatus = 'active' | 'suspended';

async function requireOwner(request: Request, env: Env) {
  const result = await requireCatalogueAdmin(request, env);
  if (!result.ok) return { ok: false as const, response: result.response };
  if (result.auth.admin.role !== 'owner') {
    return { ok: false as const, response: json({ error: 'forbidden' }, 403) };
  }
  const csrf = request.headers.get('x-csrf-token');
  if (!csrf || csrf.length > 128 || !constantTimeEqual(new TextEncoder().encode(csrf), new TextEncoder().encode(result.auth.csrf))) {
    return { ok: false as const, response: json({ error: 'invalid csrf token' }, 403) };
  }
  return { ok: true as const, auth: result.auth };
}

/** Owner-only directory. Never returns password hashes, session tokens, or invite data. */
export async function handleCatalogueAdminList(request: Request, env: Env): Promise<Response> {
  const owner = await requireOwner(request, env);
  if (!owner.ok) return owner.response;
  const rows = await env.DB.prepare(
    `SELECT admin_id, username, role, status, created_at, updated_at, last_login_at
     FROM rf_admin_users ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, username_normalized LIMIT 200`,
  ).all<{
    admin_id: string; username: string; role: string; status: string;
    created_at: number; updated_at: number; last_login_at: number | null;
  }>();
  return json({ admins: rows.results ?? [] });
}

/** Owner may change catalogue roles or suspend/reactivate non-owner accounts. */
export async function handleCatalogueAdminUpdate(
  request: Request,
  env: Env,
  targetAdminId: string,
): Promise<Response> {
  const owner = await requireOwner(request, env);
  if (!owner.ok) return owner.response;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(targetAdminId)) return json({ error: 'invalid admin id' }, 400);
  if (targetAdminId === owner.auth.admin.admin_id) {
    return json({ error: 'you cannot change your own account' }, 403);
  }
  const limited = await applyRateLimit(request, env.RATE_LIMITER, 'catalogue-admin-manage');
  if (limited) return limited;

  const read = await readJsonBody(request, 2048);
  if (!read.ok || typeof read.value !== 'object' || read.value === null || Array.isArray(read.value)) {
    return json({ error: 'invalid body' }, 400);
  }
  const body = read.value as Record<string, unknown>;
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => key !== 'role' && key !== 'status')) {
    return json({ error: 'provide role and/or status only' }, 400);
  }
  const role = body.role;
  const status = body.status;
  if (role !== undefined && role !== 'catalog_admin' && role !== 'catalog_editor') {
    return json({ error: 'invalid role' }, 400);
  }
  if (status !== undefined && status !== 'active' && status !== 'suspended') {
    return json({ error: 'invalid status' }, 400);
  }

  const target = await env.DB.prepare(
    'SELECT admin_id, role, status FROM rf_admin_users WHERE admin_id = ?',
  ).bind(targetAdminId).first<{ admin_id: string; role: string; status: string }>();
  if (!target) return json({ error: 'administrator not found' }, 404);
  if (target.role === 'owner') return json({ error: 'owner account is protected' }, 403);

  const nextRole = (role ?? target.role) as ManagedRole;
  const nextStatus = (status ?? target.status) as ManagedStatus;
  const now = Math.floor(Date.now() / 1000);
  const eventId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      'UPDATE rf_admin_users SET role = ?, status = ?, updated_at = ? WHERE admin_id = ? AND role != \'owner\'',
    ).bind(nextRole, nextStatus, now, targetAdminId),
    // A permission or status change invalidates every existing session.
    env.DB.prepare(
      'UPDATE rf_admin_sessions SET revoked_at = ? WHERE admin_id = ? AND revoked_at IS NULL',
    ).bind(now, targetAdminId),
    env.DB.prepare(
      `INSERT INTO rf_admin_audit
       (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at, metadata_json)
       VALUES (?, ?, 'admin.update', 'admin_user', ?, 'success', ?, ?)`,
    ).bind(eventId, owner.auth.admin.admin_id, targetAdminId, now, JSON.stringify({
      previousRole: target.role, role: nextRole,
      previousStatus: target.status, status: nextStatus,
    })),
  ]);
  return json({ ok: true, admin: { admin_id: targetAdminId, role: nextRole, status: nextStatus }, sessionsRevoked: true });
}
