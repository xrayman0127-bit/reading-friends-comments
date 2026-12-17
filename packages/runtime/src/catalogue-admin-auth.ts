import {
  bytesToBase64Url,
  base64UrlToBytes,
  randomBytes,
  sha256,
  utf8EncodeStrict,
  constantTimeEqual,
} from '@staticlayer/protocol';
import type { Env } from './env.ts';
import { json, readJsonBody } from './http.ts';
import { applyRateLimit } from './ratelimit.ts';

const COOKIE = '__Host-RFAdminSession';
const SESSION_TTL = 2 * 60 * 60;
const INVITE_TTL = 48 * 60 * 60;
const PBKDF2_ITERATIONS = 310_000;
const encoder = new TextEncoder();

type Role = 'owner' | 'catalog_admin' | 'catalog_editor';
interface AdminRow { admin_id: string; username: string; role: Role; status: string; }
export interface CatalogueAdminAuth { admin: AdminRow; csrf: string; }

function cookieValue(request: Request): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at > 0 && part.slice(0, at).trim() === COOKIE) return part.slice(at + 1).trim();
  }
  return null;
}

async function digest(value: string): Promise<string> {
  return bytesToBase64Url(await sha256(encoder.encode(value)));
}

export async function hashCataloguePassword(password: string, saltBytes = randomBytes(16)): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes as BufferSource, iterations: PBKDF2_ITERATIONS },
    key,
    256,
  );
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${bytesToBase64Url(saltBytes)}$${bytesToBase64Url(new Uint8Array(bits))}`;
}

async function verifyCataloguePassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256' || parts[1] !== String(PBKDF2_ITERATIONS)) return false;
  try {
    const salt = base64UrlToBytes(parts[2] as string);
    const expected = base64UrlToBytes(parts[3] as string);
    const actual = await hashCataloguePassword(password, salt);
    const actualBytes = base64UrlToBytes(actual.split('$')[3] as string);
    return constantTimeEqual(actualBytes, expected);
  } catch {
    return false;
  }
}

function validUsername(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/.test(value);
}
function validPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128;
}

export async function requireCatalogueAdmin(request: Request, env: Env): Promise<
  { ok: true; auth: CatalogueAdminAuth } | { ok: false; response: Response }
> {
  const token = cookieValue(request);
  if (!token || token.length > 128) return { ok: false, response: json({ error: 'unauthorized' }, 401) };
  const tokenHash = await digest(token);
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare(
    `SELECT s.csrf_token, a.admin_id, a.username, a.role, a.status
     FROM rf_admin_sessions s JOIN rf_admin_users a ON a.admin_id = s.admin_id
     WHERE s.session_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
  ).bind(tokenHash, now).first<AdminRow & { csrf_hash: string }>();
  if (!row || row.status !== 'active') return { ok: false, response: json({ error: 'unauthorized' }, 401) };
  return {
    ok: true,
    auth: {
      admin: { admin_id: row.admin_id, username: row.username, role: row.role, status: row.status },
      csrf: row.csrf_token,
    },
  };
}

async function requireCsrf(request: Request, auth: CatalogueAdminAuth): Promise<boolean> {
  const value = request.headers.get('x-csrf-token');
  if (!value || value.length > 128) return false;
  return constantTimeEqual(
    encoder.encode(value),
    encoder.encode(auth.csrf),
  );
}

function sessionCookie(token: string, maxAge: number): string {
  return `${COOKIE}=${token}; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

export async function handleCatalogueAdminLogin(request: Request, env: Env): Promise<Response> {
  const limited = await applyRateLimit(env.RATE_LIMITER, 'rf-admin-login');
  if (limited) return limited;
  const read = await readJsonBody(request, 4096);
  if (!read.ok || typeof read.value !== 'object' || read.value === null) return json({ error: 'invalid body' }, 400);
  const body = read.value as Record<string, unknown>;
  if (!validUsername(body.username) || typeof body.password !== 'string' || body.password.length > 128) {
    return json({ error: 'invalid credentials' }, 401);
  }
  const username = body.username.toLowerCase();
  const row = await env.DB.prepare(
    'SELECT admin_id, username, role, status, password_hash FROM rf_admin_users WHERE username_normalized = ?',
  ).bind(username).first<AdminRow & { password_hash: string }>();
  if (!row || row.status !== 'active' || !(await verifyCataloguePassword(body.password, row.password_hash))) {
    return json({ error: 'invalid credentials' }, 401);
  }

  const token = bytesToBase64Url(randomBytes(32));
  const csrf = bytesToBase64Url(randomBytes(32));
  const now = Math.floor(Date.now() / 1000);
  const tokenHash = await digest(token);
  await env.DB.batch([
    env.DB.prepare('INSERT INTO rf_admin_sessions (session_hash, admin_id, csrf_token, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .bind(tokenHash, row.admin_id, csrf, now, now + SESSION_TTL),
    env.DB.prepare('UPDATE rf_admin_users SET last_login_at = ?, updated_at = ? WHERE admin_id = ?')
      .bind(now, now, row.admin_id),
  ]);
  return json({ admin: { username: row.username, role: row.role }, csrf }, 200, {
    'set-cookie': sessionCookie(token, SESSION_TTL),
  });
}

export async function handleCatalogueAdminSession(request: Request, env: Env): Promise<Response> {
  const result = await requireCatalogueAdmin(request, env);
  if (!result.ok) return json({ authenticated: false }, 200);
  return json({ authenticated: true, admin: { username: result.auth.admin.username, role: result.auth.admin.role }, csrf: result.auth.csrf });
}

export async function handleCatalogueAdminLogout(request: Request, env: Env): Promise<Response> {
  const token = cookieValue(request);
  if (token) {
    await env.DB.prepare('UPDATE rf_admin_sessions SET revoked_at = ? WHERE session_hash = ? AND revoked_at IS NULL')
      .bind(Math.floor(Date.now() / 1000), await digest(token)).run();
  }
  return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', 0) });
}

export async function handleCatalogueInviteCreate(request: Request, env: Env): Promise<Response> {
  const result = await requireCatalogueAdmin(request, env);
  if (!result.ok) return result.response;
  if (result.auth.admin.role !== 'owner') return json({ error: 'forbidden' }, 403);
  if (!(await requireCsrf(request, result.auth))) return json({ error: 'invalid csrf token' }, 403);
  const limited = await applyRateLimit(env.RATE_LIMITER, 'rf-admin-invite');
  if (limited) return limited;

  const read = await readJsonBody(request, 2048);
  if (!read.ok || typeof read.value !== 'object' || read.value === null) return json({ error: 'invalid body' }, 400);
  const role = (read.value as Record<string, unknown>).role;
  if (role !== 'catalog_admin' && role !== 'catalog_editor') return json({ error: 'invalid role' }, 400);

  const token = bytesToBase64Url(randomBytes(32));
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare(
    'INSERT INTO rf_admin_invites (invite_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
  ).bind(await digest(token), role, result.auth.admin.admin_id, now, now + INVITE_TTL).run();
  await env.DB.prepare(
    "INSERT INTO rf_admin_audit (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at) VALUES (?, ?, 'invite.create', 'admin_invite', ?, 'success', ?)",
  ).bind(crypto.randomUUID(), result.auth.admin.admin_id, role, now).run();
  return json({ invite: token, role, expiresAt: now + INVITE_TTL }, 201);
}

export async function handleCatalogueInviteRedeem(request: Request, env: Env): Promise<Response> {
  const limited = await applyRateLimit(env.RATE_LIMITER, 'rf-admin-invite-redeem');
  if (limited) return limited;
  const read = await readJsonBody(request, 4096);
  if (!read.ok || typeof read.value !== 'object' || read.value === null) return json({ error: 'invalid body' }, 400);
  const body = read.value as Record<string, unknown>;
  if (typeof body.invite !== 'string' || body.invite.length > 128 ||
      !validUsername(body.username) || !validPassword(body.password)) {
    return json({ error: 'invalid invitation or account details' }, 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const inviteHash = await digest(body.invite);
  const invite = await env.DB.prepare(
    'SELECT role FROM rf_admin_invites WHERE invite_hash = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
  ).bind(inviteHash, now).first<{ role: 'catalog_admin' | 'catalog_editor' }>();
  if (!invite) return json({ error: 'invitation invalid or expired' }, 400);

  const adminId = crypto.randomUUID();
  const username = body.username;
  const passwordHash = await hashCataloguePassword(body.password);
  const usernameNormalized = username.toLowerCase();
  // Claim the invite first. Only the request that changes redeemed_at from
  // NULL receives a role; concurrent redemption attempts cannot both succeed.
  const claimed = await env.DB.prepare(
    'UPDATE rf_admin_invites SET redeemed_at = ? WHERE invite_hash = ? AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > ? RETURNING role',
  ).bind(now, inviteHash, now).first<{ role: 'catalog_admin' | 'catalog_editor' }>();
  if (!claimed) return json({ error: 'invitation already used' }, 409);

  const adminId = crypto.randomUUID();
  const username = body.username;
  const passwordHash = await hashCataloguePassword(body.password);
  const usernameNormalized = username.toLowerCase();
  try {
    await env.DB.prepare(
      "INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'active', ?, ?)",
    ).bind(adminId, username, usernameNormalized, passwordHash, claimed.role, now, now).run();
  } catch {
    return json({ error: 'username unavailable; invitation has been consumed, request a new one' }, 409);
  }
  await env.DB.prepare(
    "INSERT INTO rf_admin_audit (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at) VALUES (?, ?, 'invite.redeem', 'admin_user', ?, 'success', ?)",
  ).bind(crypto.randomUUID(), adminId, adminId, now).run();
  return json({ ok: true, username, role: invite.role }, 201);
}
