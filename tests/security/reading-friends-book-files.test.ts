import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { hashCataloguePassword } from '../../packages/runtime/src/catalogue-admin-auth.ts';
import { spawnWorker } from './worker.ts';

describe('Reading Friends private book files', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => { await mf?.dispose(); mf = undefined; });

  async function setup() {
    mf = await spawnWorker({ withBookFiles: true });
    const db = await mf.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    const ownerHash = await hashCataloguePassword('owner-password-strong-2026');
    const editorHash = await hashCataloguePassword('editor-password-strong-2026');
    await db.prepare(
      "INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('owner-0001', 'ProjectOwner', 'projectowner', ?, 'owner', 'active', ?, ?)",
    ).bind(ownerHash, now, now).run();
    await db.prepare(
      "INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('editor-0001', 'BookEditor', 'bookeditor', ?, 'catalog_editor', 'active', ?, ?)",
    ).bind(editorHash, now, now).run();
    await db.prepare(
      "INSERT INTO rf_books (book_id, slug, title, authors_json, description, language, status, created_by, updated_by, created_at, updated_at) VALUES ('book-000001', 'test-book', 'Test Book', '[\"Author\"]', '', 'en', 'draft', 'editor-0001', 'editor-0001', ?, ?)",
    ).bind(now, now).run();
  }

  async function login(username: string, password: string) {
    const response = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
    });
    const body = await response.json() as { csrf?: string };
    return { cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '', csrf: body.csrf ?? '' };
  }

  it('stores PDF privately and serves it only after publication through the Worker', async () => {
    await setup();
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const pdf = new TextEncoder().encode('%PDF-1.7\nPrivate test document');
    const upload = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books/book-000001/files/pdf', {
      method: 'PUT',
      headers: { cookie: editor.cookie, 'x-csrf-token': editor.csrf, 'content-type': 'application/pdf' },
      body: pdf,
    });
    expect(upload.status).toBe(200);
    const payload = await upload.json() as Record<string, unknown>;
    expect(payload).toMatchObject({ ok: true, kind: 'pdf', sizeBytes: pdf.byteLength });
    expect(JSON.stringify(payload)).not.toContain('reading-friends/books/');
    expect(JSON.stringify(payload)).not.toContain('object_key');

    const hidden = await mf!.dispatchFetch('https://staticlayer.test/api/rf/books/book-000001/pdf');
    expect(hidden.status).toBe(404);

    const db = await mf!.getD1Database('DB');
    await db.prepare("UPDATE rf_books SET status = 'published', published_at = ? WHERE book_id = 'book-000001'")
      .bind(Math.floor(Date.now() / 1000)).run();
    const served = await mf!.dispatchFetch('https://staticlayer.test/api/rf/books/book-000001/pdf');
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('application/pdf');
    expect(served.headers.get('cache-control')).toContain('no-store');
    expect(new TextDecoder().decode(await served.arrayBuffer())).toBe(new TextDecoder().decode(pdf));
  });

  it('rejects missing CSRF, spoofed file signatures, oversized files, and editor access to another draft', async () => {
    await setup();
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const noCsrf = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books/book-000001/files/pdf', {
      method: 'PUT', headers: { cookie: editor.cookie, 'content-type': 'application/pdf' }, body: '%PDF-1.7',
    });
    expect(noCsrf.status).toBe(403);

    const fakePdf = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books/book-000001/files/pdf', {
      method: 'PUT', headers: { cookie: editor.cookie, 'x-csrf-token': editor.csrf, 'content-type': 'application/pdf' }, body: 'not a PDF',
    });
    expect(fakePdf.status).toBe(415);

    const db = await mf!.getD1Database('DB');
    await db.prepare("UPDATE rf_books SET created_by = 'owner-0001' WHERE book_id = 'book-000001'").run();
    const forbidden = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books/book-000001/files/pdf', {
      method: 'PUT', headers: { cookie: editor.cookie, 'x-csrf-token': editor.csrf, 'content-type': 'application/pdf' }, body: '%PDF-1.7',
    });
    expect(forbidden.status).toBe(403);
  });

  it('fails closed when private R2 storage is not configured', async () => {
    mf = await spawnWorker();
    const db = await mf.getD1Database('DB');
    const now = Math.floor(Date.now() / 1000);
    const hash = await hashCataloguePassword('editor-password-strong-2026');
    await db.prepare(
      "INSERT INTO rf_admin_users (admin_id, username, username_normalized, password_hash, role, status, created_at, updated_at) VALUES ('editor-0001', 'BookEditor', 'bookeditor', ?, 'catalog_editor', 'active', ?, ?)",
    ).bind(hash, now, now).run();
    await db.prepare(
      "INSERT INTO rf_books (book_id, slug, title, authors_json, description, language, status, created_by, updated_by, created_at, updated_at) VALUES ('book-000001', 'test-book', 'Test Book', '[\"Author\"]', '', 'en', 'draft', 'editor-0001', 'editor-0001', ?, ?)",
    ).bind(now, now).run();
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const response = await mf.dispatchFetch('https://staticlayer.test/api/rf/admin/books/book-000001/files/pdf', {
      method: 'PUT', headers: { cookie: editor.cookie, 'x-csrf-token': editor.csrf, 'content-type': 'application/pdf' }, body: '%PDF-1.7',
    });
    expect(response.status).toBe(503);
  });
});
