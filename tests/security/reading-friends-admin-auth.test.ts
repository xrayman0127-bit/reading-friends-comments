import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { hashCataloguePassword } from '../../packages/runtime/src/catalogue-admin-auth.ts';
import { spawnWorker } from './worker.ts';

describe('Reading Friends catalogue administrator authentication', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => {
    await mf?.dispose();
    mf = undefined;
  });

  async function seedOwner() {
    mf = await spawnWorker();
    const db = await mf.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    const passwordHash = await hashCataloguePassword('owner-password-strong-2026');
    await db.prepare(
      "INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('owner-0001', 'ProjectOwner', 'projectowner', ?, 'owner', 'active', ?, ?)",
    ).bind(passwordHash, now, now).run();
    return db;
  }

  async function login(username = 'ProjectOwner', password = 'owner-password-strong-2026') {
    const response = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = await response.json() as { csrf?: string };
    const cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
    return { response, body, cookie };
  }

  it('authenticates an independent admin, protects sessions, and allows owner-only invites', async () => {
    await seedOwner();
    const signedIn = await login();
    expect(signedIn.response.status).toBe(200);
    expect(signedIn.body.csrf).toBeTruthy();
    expect(signedIn.cookie).toContain('__Host-RFAdminSession=');

    const session = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/session', {
      headers: { cookie: signedIn.cookie },
    });
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({
      authenticated: true,
      admin: { username: 'ProjectOwner', role: 'owner' },
      csrf: signedIn.body.csrf,
    });

    const invite = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/invites', {
      method: 'POST',
      headers: {
        cookie: signedIn.cookie,
        'content-type': 'application/json',
        'x-csrf-token': signedIn.body.csrf!,
      },
      body: JSON.stringify({ role: 'catalog_editor' }),
    });
    expect(invite.status).toBe(201);
    const inviteBody = await invite.json() as { invite: string; role: string };
    expect(inviteBody.role).toBe('catalog_editor');
    expect(inviteBody.invite).toBeTruthy();

    const redeemed = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/invites/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        invite: inviteBody.invite,
        username: 'bookEditor',
        password: 'editor-password-strong-2026',
      }),
    });
    expect(redeemed.status).toBe(201);
    expect(await redeemed.json()).toMatchObject({ ok: true, role: 'catalog_editor' });

    const reused = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/invites/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        invite: inviteBody.invite,
        username: 'anotherEditor',
        password: 'another-password-strong-2026',
      }),
    });
    expect(reused.status).toBe(400);

    const editorLogin = await login('bookEditor', 'editor-password-strong-2026');
    expect(editorLogin.response.status).toBe(200);
    const forbidden = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/invites', {
      method: 'POST',
      headers: {
        cookie: editorLogin.cookie,
        'content-type': 'application/json',
        'x-csrf-token': editorLogin.body.csrf!,
      },
      body: JSON.stringify({ role: 'catalog_admin' }),
    });
    expect(forbidden.status).toBe(403);
  });

  it('rejects bad passwords, missing CSRF, and revoked sessions', async () => {
    await seedOwner();
    const bad = await login('ProjectOwner', 'wrong-password');
    expect(bad.response.status).toBe(401);

    const signedIn = await login();
    const noCsrf = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/invites', {
      method: 'POST',
      headers: { cookie: signedIn.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'catalog_admin' }),
    });
    expect(noCsrf.status).toBe(403);

    const logout = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/logout', {
      method: 'POST',
      headers: { cookie: signedIn.cookie },
    });
    expect(logout.status).toBe(200);
    const afterLogout = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/session', {
      headers: { cookie: signedIn.cookie },
    });
    expect(await afterLogout.json()).toEqual({ authenticated: false });
  });
  it('lets only the owner list, suspend, reactivate, and change non-owner admin roles', async () => {
    const db = await seedOwner();
    const now = Math.floor(Date.now() / 1000);
    const editorHash = await hashCataloguePassword('catalog-editor-password-2026');
    await db.prepare(
      "INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('editor-0001', 'CatalogEditor', 'catalogeditor', ?, 'catalog_editor', 'active', ?, ?)",
    ).bind(editorHash, now, now).run();

    const ownerLogin = await login();
    const editorLogin = await login('CatalogEditor', 'catalog-editor-password-2026');
    expect(editorLogin.response.status).toBe(200);

    const directory = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/admins', {
      headers: { cookie: ownerLogin.cookie, 'x-csrf-token': ownerLogin.body.csrf! },
    });
    expect(directory.status).toBe(200);
    const directoryBody = await directory.json() as { admins: Array<Record<string, unknown>> };
    expect(directoryBody.admins).toHaveLength(2);
    expect(directoryBody.admins.some((admin) => 'password_hash' in admin)).toBe(false);

    const suspended = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/admins/editor-0001', {
      method: 'PATCH',
      headers: {
        cookie: ownerLogin.cookie,
        'x-csrf-token': ownerLogin.body.csrf!,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ status: 'suspended' }),
    });
    expect(suspended.status).toBe(200);
    expect(await suspended.json()).toMatchObject({
      ok: true, admin: { role: 'catalog_editor', status: 'suspended' }, sessionsRevoked: true,
    });

    const oldSession = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/session', {
      headers: { cookie: editorLogin.cookie },
    });
    expect(await oldSession.json()).toEqual({ authenticated: false });
    const suspendedLogin = await login('CatalogEditor', 'catalog-editor-password-2026');
    expect(suspendedLogin.response.status).toBe(401);

    const reactivated = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/admins/editor-0001', {
      method: 'PATCH',
      headers: {
        cookie: ownerLogin.cookie,
        'x-csrf-token': ownerLogin.body.csrf!,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ role: 'catalog_admin', status: 'active' }),
    });
    expect(reactivated.status).toBe(200);
    expect(await reactivated.json()).toMatchObject({
      ok: true, admin: { role: 'catalog_admin', status: 'active' },
    });
    const promotedLogin = await login('CatalogEditor', 'catalog-editor-password-2026');
    expect(promotedLogin.response.status).toBe(200);
    expect(promotedLogin.body).toMatchObject({ admin: { role: 'catalog_admin' } });

    const protectedOwner = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/admins/owner-0001', {
      method: 'PATCH',
      headers: {
        cookie: ownerLogin.cookie,
        'x-csrf-token': ownerLogin.body.csrf!,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ status: 'suspended' }),
    });
    expect(protectedOwner.status).toBe(403);

    const selfChange = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/admins/owner-0001', {
      method: 'PATCH',
      headers: {
        cookie: ownerLogin.cookie,
        'x-csrf-token': ownerLogin.body.csrf!,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ role: 'catalog_editor' }),
    });
    expect(selfChange.status).toBe(403);
  });

});
