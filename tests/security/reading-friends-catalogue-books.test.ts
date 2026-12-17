import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { hashCataloguePassword } from '../../packages/runtime/src/catalogue-admin-auth.ts';
import { spawnWorker } from './worker.ts';

describe('Reading Friends book catalogue API', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => {
    await mf?.dispose();
    mf = undefined;
  });

  async function setup() {
    mf = await spawnWorker();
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
  }

  async function login(username: string, password: string) {
    const response = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = await response.json() as { csrf?: string };
    return { cookie: response.headers.get('set-cookie')?.split(';')[0] ?? '', csrf: body.csrf ?? '' };
  }

  function headers(session: { cookie: string; csrf: string }) {
    return { cookie: session.cookie, 'x-csrf-token': session.csrf, 'content-type': 'application/json' };
  }

  const book = {
    slug: 'the-art-of-reading',
    title: 'The Art of Reading',
    authors: ['A. Writer'],
    description: 'A real catalogue record created in a test.',
    language: 'en',
    categoryId: null,
    isbn: null,
    publisher: 'Reading Friends Press',
    publicationYear: 2024,
    pageCount: 180,
  };

  it('lets an editor create a draft and submit it, while public catalogue hides it until published', async () => {
    await setup();
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const created = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'POST', headers: headers(editor), body: JSON.stringify(book),
    });
    expect(created.status).toBe(201);
    const createdBody = await created.json() as { book: { id: string; status: string } };
    expect(createdBody.book.status).toBe('draft');

    const hidden = await mf!.dispatchFetch('https://staticlayer.test/api/rf/books');
    expect((await hidden.json()).books).toHaveLength(0);

    const submitted = await mf!.dispatchFetch(`https://staticlayer.test/api/rf/admin/books/${createdBody.book.id}/submit`, {
      method: 'POST', headers: headers(editor),
    });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toMatchObject({ status: 'pending_review' });

    const owner = await login('ProjectOwner', 'owner-password-strong-2026');
    const published = await mf!.dispatchFetch(`https://staticlayer.test/api/rf/admin/books/${createdBody.book.id}/publish`, {
      method: 'POST', headers: headers(owner),
    });
    expect(published.status).toBe(200);
    const visible = await mf!.dispatchFetch('https://staticlayer.test/api/rf/books');
    const publicBody = await visible.json() as { books: Array<Record<string, unknown>> };
    expect(publicBody.books).toHaveLength(1);
    expect(publicBody.books[0]).toMatchObject({ slug: book.slug, title: book.title, authors: book.authors });
    expect(JSON.stringify(publicBody)).not.toContain('pdf_object_key');
    expect(JSON.stringify(publicBody)).not.toContain('created_by');
  });

  it('prevents an editor from publishing, editing another admin\'s draft, or archiving books', async () => {
    await setup();
    const owner = await login('ProjectOwner', 'owner-password-strong-2026');
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const created = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'POST', headers: headers(owner), body: JSON.stringify({ ...book, slug: 'owners-book' }),
    });
    const id = ((await created.json()) as { book: { id: string } }).book.id;

    const publish = await mf!.dispatchFetch(`https://staticlayer.test/api/rf/admin/books/${id}/publish`, {
      method: 'POST', headers: headers(editor),
    });
    expect(publish.status).toBe(403);

    const edit = await mf!.dispatchFetch(`https://staticlayer.test/api/rf/admin/books/${id}`, {
      method: 'PATCH', headers: headers(editor), body: JSON.stringify({ title: 'Tampered title' }),
    });
    expect(edit.status).toBe(403);

    const archive = await mf!.dispatchFetch(`https://staticlayer.test/api/rf/admin/books/${id}/archive`, {
      method: 'POST', headers: headers(editor),
    });
    expect(archive.status).toBe(403);
  });

  it('allows authenticated read-only catalogue listing without a CSRF token', async () => {
    await setup();
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const response = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'GET', headers: { cookie: editor.cookie },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).books).toHaveLength(0);
  });

  it('requires CSRF and rejects malformed metadata and duplicate slugs', async () => {
    await setup();
    const editor = await login('BookEditor', 'editor-password-strong-2026');
    const noCsrf = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'POST', headers: { cookie: editor.cookie, 'content-type': 'application/json' }, body: JSON.stringify(book),
    });
    expect(noCsrf.status).toBe(403);

    const invalid = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'POST', headers: headers(editor), body: JSON.stringify({ ...book, authors: [] }),
    });
    expect(invalid.status).toBe(400);

    const first = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'POST', headers: headers(editor), body: JSON.stringify(book),
    });
    expect(first.status).toBe(201);
    const duplicate = await mf!.dispatchFetch('https://staticlayer.test/api/rf/admin/books', {
      method: 'POST', headers: headers(editor), body: JSON.stringify(book),
    });
    expect(duplicate.status).toBe(409);
  });
});
