import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { spawnWorker } from './worker.ts';

const BOOTSTRAP_SECRET = 'test-only-owner-bootstrap-secret-which-is-long-enough-2026';

describe('Reading Friends one-time catalogue owner bootstrap', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => { await mf?.dispose(); mf = undefined; });

  async function setup(secret?: string) {
    mf = await spawnWorker({}, secret ? { RF_OWNER_BOOTSTRAP_SECRET: secret } : {});
    return mf;
  }

  async function bootstrap(headers: Record<string, string>, username = 'ProjectOwner', password = 'a-very-strong-owner-password-2026') {
    return mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/bootstrap-owner', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ username, password }),
    });
  }

  it('creates the first owner once, then requires normal sign-in', async () => {
    await setup(BOOTSTRAP_SECRET);
    const response = await bootstrap({ 'x-rf-bootstrap-secret': BOOTSTRAP_SECRET });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ok: true, username: 'ProjectOwner', role: 'owner' });
    expect(response.headers.get('set-cookie')).toBeNull();

    const db = await mf!.getD1Database('DB');
    const rows = await db.prepare("SELECT admin_id, username, role, status, password_hash FROM rf_admin_users").all<Record<string, string>>();
    expect(rows.results).toHaveLength(1);
    expect(rows.results[0]).toMatchObject({ username: 'ProjectOwner', role: 'owner', status: 'active' });
    expect(rows.results[0]?.password_hash).toMatch(/^pbkdf2-sha256\$310000\$/);

    const audit = await db.prepare(
      "SELECT action, target_type, target_id, outcome FROM rf_admin_audit WHERE action = 'owner.bootstrap'",
    ).all<Record<string, string>>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0]).toMatchObject({
      action: 'owner.bootstrap',
      target_type: 'admin_user',
      target_id: rows.results[0]?.admin_id,
      outcome: 'success',
    });

    const second = await bootstrap({ 'x-rf-bootstrap-secret': BOOTSTRAP_SECRET }, 'AnotherOwner', 'another-very-strong-password-2026');
    expect(second.status).toBe(409);
    expect((await db.prepare("SELECT COUNT(*) AS count FROM rf_admin_users WHERE role = 'owner'").first<{ count: number }>())?.count).toBe(1);

    const login = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'ProjectOwner', password: 'a-very-strong-owner-password-2026' }),
    });
    expect(login.status).toBe(200);
  });

  it('rolls back owner creation when the audit write fails', async () => {
    await setup(BOOTSTRAP_SECRET);

    // Warm runtime schema bootstrap before removing the audit table.
    await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    const db = await mf!.getD1Database('DB');
    await db.exec('DROP TABLE rf_admin_audit');

    const response = await bootstrap({ 'x-rf-bootstrap-secret': BOOTSTRAP_SECRET });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      error: 'owner bootstrap could not be completed',
      stage: 'owner_commit',
    });

    const owners = await db.prepare(
      "SELECT COUNT(*) AS count FROM rf_admin_users WHERE role = 'owner'",
    ).first<{ count: number }>();
    expect(owners?.count).toBe(0);
  });

  it('does not expose bootstrap when no secret is configured or when secret is wrong', async () => {
    await setup();
    expect((await bootstrap({ 'x-rf-bootstrap-secret': BOOTSTRAP_SECRET })).status).toBe(404);
    await mf!.dispose();
    await setup(BOOTSTRAP_SECRET);
    expect((await bootstrap({ 'x-rf-bootstrap-secret': 'wrong-secret-value-which-is-long-enough' })).status).toBe(404);
    const db = await mf!.getD1Database('DB');
    expect((await db.prepare('SELECT COUNT(*) AS count FROM rf_admin_users').first<{ count: number }>())?.count).toBe(0);
  });

  it('rejects weak credentials and keeps the single-owner database constraint', async () => {
    await setup(BOOTSTRAP_SECRET);
    expect((await bootstrap({ 'x-rf-bootstrap-secret': BOOTSTRAP_SECRET }, 'ab', 'too-short')).status).toBe(400);
    const db = await mf!.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    await db.prepare("INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('owner-0001', 'ExistingOwner', 'existingowner', 'test-hash', 'owner', 'active', ?, ?)").bind(now, now).run();
    await expect(db.prepare("INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('owner-0002', 'SecondOwner', 'secondowner', 'test-hash', 'owner', 'active', ?, ?)").bind(now, now).run()).rejects.toThrow();
  });
});
