import { constantTimeEqual } from '@staticlayer/protocol';
import type { Env } from './env.ts';
import { json, readJsonBody } from './http.ts';
import { hashCataloguePassword } from './catalogue-admin-auth.ts';
import { applyRateLimit } from './ratelimit.ts';

const encoder = new TextEncoder();

function validUsername(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/.test(value);
}
function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 14 && value.length <= 128;
}

function logBootstrapFailure(stage: string, error: unknown, request: Request): void {
  // Never log request bodies, credentials, secret headers, or password hashes.
  const errorType = error instanceof Error ? error.name : 'UnknownError';
  console.error('[rf-owner-bootstrap] failed', {
    stage,
    errorType,
    rayId: request.headers.get('cf-ray') ?? 'unavailable',
  });
}

export async function handleCatalogueOwnerBootstrap(request: Request, env: Env): Promise<Response> {
  let stage = 'rate_limit';

  try {
    const limited = await applyRateLimit(request, env.RATE_LIMITER, 'owner-bootstrap');
    if (limited) return limited;

    stage = 'secret_check';
    const configuredSecret = env.RF_OWNER_BOOTSTRAP_SECRET;
    if (typeof configuredSecret !== 'string' || configuredSecret.length < 32) {
      return json({ error: 'owner bootstrap is not enabled' }, 404);
    }

    const suppliedSecret = request.headers.get('x-rf-bootstrap-secret');
    if (!suppliedSecret || suppliedSecret.length > 256 ||
        !constantTimeEqual(encoder.encode(suppliedSecret), encoder.encode(configuredSecret))) {
      return json({ error: 'not found' }, 404);
    }

    stage = 'request_validation';
    const body = await readJsonBody(request, 4096);
    if (!body.ok || typeof body.value !== 'object' || body.value === null || Array.isArray(body.value)) {
      return json({ error: 'invalid body' }, 400);
    }
    const value = body.value as Record<string, unknown>;
    if (!validUsername(value.username) || !validPassword(value.password)) {
      return json({ error: 'invalid account details' }, 400);
    }

    const now = Math.floor(Date.now() / 1000);
    const adminId = crypto.randomUUID();

    stage = 'password_hash';
    const passwordHash = await hashCataloguePassword(value.password);

    stage = 'owner_insert';
    const created = await env.DB.prepare(
      `INSERT INTO rf_admin_users
        (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'owner', 'active', ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM rf_admin_users WHERE role = 'owner')
       RETURNING admin_id`,
    ).bind(adminId, value.username, value.username.toLowerCase(), passwordHash, now, now)
      .first<{ admin_id: string }>();
    if (!created) return json({ error: 'owner account already initialized' }, 409);

    // The account is now durable. Audit failure must not turn a successful
    // one-time bootstrap into a 500 that could prompt an unsafe retry.
    stage = 'audit_write';
    try {
      await env.DB.prepare(
        "INSERT INTO rf_admin_audit (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at, metadata_json) VALUES (?, NULL, 'owner.bootstrap', 'admin_user', ?, 'success', ?, '{}')",
      ).bind(crypto.randomUUID(), adminId, now).run();
    } catch (error) {
      logBootstrapFailure(stage, error, request);
    }

    // No session or reusable credential is returned. Sign in through the normal
    // login route, then remove RF_OWNER_BOOTSTRAP_SECRET from the Worker.
    return json({ ok: true, username: value.username, role: 'owner', next: 'sign_in_then_remove_bootstrap_secret' }, 201);
  } catch (error) {
    logBootstrapFailure(stage, error, request);
    return json({ error: 'owner bootstrap could not be completed', stage }, 500);
  }
}
