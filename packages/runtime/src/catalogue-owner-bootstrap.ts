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

function logBootstrapFailure(
  stage: string,
  error: unknown,
  request: Request,
  sensitiveValues: readonly string[],
): void {
  // Log only a short, redacted diagnostic. Never log bodies, credentials,
  // secret headers, or password hashes.
  const errorType = error instanceof Error ? error.name : 'UnknownError';
  let errorMessage = error instanceof Error ? error.message : 'Non-Error exception';
  for (const value of sensitiveValues) {
    if (value.length > 0) errorMessage = errorMessage.split(value).join('[redacted]');
  }
  console.error('[rf-owner-bootstrap] failed', {
    stage,
    errorType,
    errorMessage: errorMessage.slice(0, 240),
    rayId: request.headers.get('cf-ray') ?? 'unavailable',
  });
}

export async function handleCatalogueOwnerBootstrap(request: Request, env: Env): Promise<Response> {
  let stage = 'rate_limit';
  const sensitiveValues: string[] = [];

  try {
    const limited = await applyRateLimit(request, env.RATE_LIMITER, 'owner-bootstrap');
    if (limited) return limited;

    stage = 'secret_check';
    const configuredSecret = env.RF_OWNER_BOOTSTRAP_SECRET;
    if (typeof configuredSecret !== 'string' || configuredSecret.length < 32) {
      return json({ error: 'owner bootstrap is not enabled' }, 404);
    }
    sensitiveValues.push(configuredSecret);

    const suppliedSecret = request.headers.get('x-rf-bootstrap-secret');
    if (suppliedSecret) sensitiveValues.push(suppliedSecret);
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
    sensitiveValues.push(value.password);

    const now = Math.floor(Date.now() / 1000);
    const adminId = crypto.randomUUID();
    const eventId = crypto.randomUUID();

    stage = 'password_hash';
    const passwordHash = await hashCataloguePassword(value.password);
    sensitiveValues.push(passwordHash);

    // D1 batch is transactional: if either the owner insert or its audit
    // insert fails, neither write is committed.
    stage = 'owner_commit';
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO rf_admin_users
          (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at)
         SELECT ?, ?, ?, ?, 'owner', 'active', ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM rf_admin_users WHERE role = 'owner')
         RETURNING admin_id`,
      ).bind(adminId, value.username, value.username.toLowerCase(), passwordHash, now, now),
      env.DB.prepare(
        `INSERT INTO rf_admin_audit
          (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at, metadata_json)
         SELECT ?, NULL, 'owner.bootstrap', 'admin_user', ?, 'success', ?, '{}'
         WHERE EXISTS (SELECT 1 FROM rf_admin_users WHERE admin_id = ?)`,
      ).bind(eventId, adminId, now, adminId),
    ]);

    if ((results[0]?.meta.changes ?? 0) === 0) {
      return json({ error: 'owner account already initialized' }, 409);
    }
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('owner bootstrap transaction did not complete both writes');
    }

    // No session or reusable credential is returned. Sign in through the normal
    // login route, then remove RF_OWNER_BOOTSTRAP_SECRET from the Worker.
    return json({ ok: true, username: value.username, role: 'owner', next: 'sign_in_then_remove_bootstrap_secret' }, 201);
  } catch (error) {
    logBootstrapFailure(stage, error, request, sensitiveValues);
    return json({ error: 'owner bootstrap could not be completed', stage }, 500);
  }
}
