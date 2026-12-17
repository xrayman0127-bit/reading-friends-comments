import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { hashCataloguePassword } from '../../packages/runtime/src/catalogue-admin-auth.ts';
import { spawnWorker } from './worker.ts';

describe('Reading Friends catalogue categories API', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => { await mf?.dispose(); mf = undefined; });

  async function setup() {
    mf = await spawnWorker();
    const db = await mf.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    const ownerHash = await hashCataloguePassword('owner-password-strong-2026');
    const editorHash = await hashCataloguePassword('editor-password-strong-2026');
    await db.prepare("INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('owner-0001', 'ProjectOwner', 'projectowner', ?, 'owner', 'active', ?, ?)").bind(ownerHash, now, now).run();
    await db.prepare("INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('editor-0001', 'BookEditor', 'bookeditor', ?, 'catalog_editor', 'active', ?, ?)").bind(editorHash, now, now).run();
  }

  async function login(username: string, password: string) {
    const response = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
    });
    const body = await response.json() as { csrf?: string };
    return { cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '', csrf: body.csrf ?? '' };
  }
  function headers(session: { cookie: string; csrf: string }) {
    return { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' };
  }

  it('lets an owner create, rename, reorder and deactivate a category; public list hides inactive categories', async () => {
    await setup();
    const owner = await login('ProjectOwner', 'owner-password-strong-2026');
    const created = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', {
      method: 'POST', headers: headers(owner), body: JSON.stringify({ name: 'روايات', slug: 'novels', sortOrder: 4, active: true }),
    });
    expect(created.status).toBe(201);
    const body = await created.json() as { category: { id: string } };
    const updated = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories/' + body.category.id, {
      method: 'PATCH', headers: headers(owner), body: JSON.stringify({ name: 'الروايات', sortOrder: 2, active: false }),
    });
    expect(updated.status).toBe(200);
    const adminList = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', { headers: { cookie: owner.cookie } });
    expect((await adminList.json()).categories[0]).toMatchObject({ name: 'الروايات', sortOrder: 2, active: false });
    const publicList = await mf!.dispatchFetch('https://staticlayer.test/api/rf/categories');
    expect((await publicList.json()).categories).toHaveLength(0);
  });

  it('allows editors to read categories but forbids category mutations', async () => {
    await setup();
    const owner = await login('ProjectOwner', 'owner-password-strong-2026');
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const created = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', {
      method: 'POST', headers: headers(owner), body: JSON.stringify({ name: 'تاريخ', slug: 'history', sortOrder: 0, active: true }),
    });
    expect(created.status).toBe(201);
    const read = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', { headers: { cookie: editor.cookie } });
    expect(read.status).toBe(200);
    const denied = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', {
      method: 'POST', headers: headers(editor), body: JSON.stringify({ name: 'علوم', slug: 'science', sortOrder: 0, active: true }),
    });
    expect(denied.status).toBe(403);
  });

  it('requires CSRF and rejects invalid or duplicate category slugs', async () => {
    await setup();
    const owner = await login('ProjectOwner', 'owner-password-strong-2026');
    const noCsrf = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', {
      method: 'POST', headers: { cookie: owner.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'روايات', slug: 'novels', sortOrder: 0, active: true }),
    });
    expect(noCsrf.status).toBe(403);
    const invalid = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', {
      method: 'POST', headers: headers(owner), body: JSON.stringify({ name: '', slug: 'Bad Slug', sortOrder: -1, active: true }),
    });
    expect(invalid.status).toBe(400);
    const payload = { name: 'روايات', slug: 'novels', sortOrder: 0, active: true };
    expect((await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', { method: 'POST', headers: headers(owner), body: JSON.stringify(payload) })).status).toBe(201);
    expect((await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/categories', { method: 'POST', headers: headers(owner), body: JSON.stringify(payload) })).status).toBe(409);
  });
});
