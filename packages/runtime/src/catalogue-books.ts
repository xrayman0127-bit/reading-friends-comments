import type { Env } from './env.ts';
import { json, readJsonBody, validField } from './http.ts';
import { applyRateLimit } from './ratelimit.ts';
import { requireCatalogueAdmin } from './catalogue-admin-auth.ts';
import { constantTimeEqual } from '@staticlayer/protocol';

type Role = 'owner' | 'catalog_admin' | 'catalog_editor';
type BookStatus = 'draft' | 'pending_review' | 'published' | 'archived';

interface BookInput {
  slug: string;
  title: string;
  authors: string[];
  description: string;
  language: string;
  categoryId: string | null;
  isbn: string | null;
  publisher: string | null;
  publicationYear: number | null;
  pageCount: number | null;
}

const PUBLIC_FIELDS = `book_id, slug, title, authors_json, description, language,
  category_id, isbn, publisher, publication_year, page_count, published_at, cover_object_key, pdf_object_key`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanOptional(value: unknown, max: number): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > max || !validField(value, max * 4)) return undefined;
  return value.trim() || null;
}

function parseBookInput(value: unknown, partial = false): { ok: true; input: Partial<BookInput> } | { ok: false } {
  if (!isRecord(value)) return { ok: false };
  const allowed = new Set(['slug', 'title', 'authors', 'description', 'language', 'categoryId', 'isbn', 'publisher', 'publicationYear', 'pageCount']);
  if (Object.keys(value).some((key) => !allowed.has(key))) return { ok: false };
  const input: Partial<BookInput> = {};
  if (!partial || value.slug !== undefined) {
    if (typeof value.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.slug) || value.slug.length > 100) return { ok: false };
    input.slug = value.slug;
  }
  if (!partial || value.title !== undefined) {
    if (typeof value.title !== 'string' || !value.title.trim() || value.title.length > 240 || !validField(value.title, 960)) return { ok: false };
    input.title = value.title.trim();
  }
  if (!partial || value.authors !== undefined) {
    if (!Array.isArray(value.authors) || value.authors.length < 1 || value.authors.length > 10 ||
      value.authors.some((author) => typeof author !== 'string' || !author.trim() || author.length > 120 || !validField(author, 480))) return { ok: false };
    input.authors = value.authors.map((author) => author.trim());
  }
  if (!partial || value.description !== undefined) {
    if (typeof value.description !== 'string' || value.description.length > 12000 || !validField(value.description, 48000)) return { ok: false };
    input.description = value.description.trim();
  }
  if (!partial || value.language !== undefined) {
    if (typeof value.language !== 'string' || !/^[a-z]{2,3}(?:-[A-Z]{2})?$/.test(value.language)) return { ok: false };
    input.language = value.language;
  }
  if (value.categoryId !== undefined || !partial) {
    if (value.categoryId !== undefined && value.categoryId !== null &&
      (typeof value.categoryId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value.categoryId))) return { ok: false };
    input.categoryId = (value.categoryId as string | null | undefined) ?? null;
  }
  for (const [key, max] of [['isbn', 32], ['publisher', 180]] as const) {
    if (value[key] !== undefined || !partial) {
      const parsed = cleanOptional(value[key] ?? null, max);
      if (parsed === undefined) return { ok: false };
      input[key] = parsed;
    }
  }
  for (const [key, min, max] of [['publicationYear', 1400, 2200], ['pageCount', 1, 100000]] as const) {
    if (value[key] !== undefined || !partial) {
      const field = value[key] ?? null;
      if (field !== null && (!Number.isInteger(field) || (field as number) < min || (field as number) > max)) return { ok: false };
      input[key] = field as number | null;
    }
  }
  return { ok: true, input };
}

async function authenticate(request: Request, env: Env, roles: Role[], requireCsrf = true) {
  const result = await requireCatalogueAdmin(request, env);
  if (!result.ok) return { ok: false as const, response: result.response };
  if (!roles.includes(result.auth.admin.role)) return { ok: false as const, response: json({ error: 'forbidden' }, 403) };
  if (requireCsrf) {
    const csrf = request.headers.get('x-csrf-token');
    if (!csrf || csrf.length > 128 || !constantTimeEqual(new TextEncoder().encode(csrf), new TextEncoder().encode(result.auth.csrf))) {
      return { ok: false as const, response: json({ error: 'invalid csrf token' }, 403) };
    }
  }
  return { ok: true as const, admin: result.auth.admin };
}

function publicBook(row: Record<string, unknown>) {
  let authors: unknown = [];
  try { authors = JSON.parse(String(row.authors_json)); } catch { authors = []; }
  return {
    id: row.book_id, slug: row.slug, title: row.title, authors,
    description: row.description, language: row.language, categoryId: row.category_id,
    isbn: row.isbn, publisher: row.publisher, publicationYear: row.publication_year,
    pageCount: row.page_count, publishedAt: row.published_at,
    coverUrl: row.cover_object_key ? `/api/rf/books/${row.book_id}/cover` : null,
    pdfUrl: row.pdf_object_key ? `/api/rf/books/${row.book_id}/pdf` : null,
  };
}

/** Public catalogue: published metadata only. Storage object keys and private PDF data never leave the Worker. */
export async function handlePublicBookList(_request: Request, env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT ${PUBLIC_FIELDS} FROM rf_books WHERE status = 'published' ORDER BY published_at DESC, title LIMIT 200`,
  ).all<Record<string, unknown>>();
  return json({ books: (rows.results ?? []).map(publicBook) }, 200, { 'cache-control': 'public, max-age=60' });
}

export async function handleCatalogueBookList(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env, ['owner', 'catalog_admin', 'catalog_editor'], false);
  if (!auth.ok) return auth.response;
  const status = new URL(request.url).searchParams.get('status');
  const allowed: BookStatus[] = ['draft', 'pending_review', 'published', 'archived'];
  if (status && !allowed.includes(status as BookStatus)) return json({ error: 'invalid status' }, 400);
  const query = status
    ? `SELECT book_id, slug, title, authors_json, description, language, category_id, isbn, publisher, publication_year, page_count, status, created_by, updated_by, created_at, updated_at, published_at, cover_object_key, pdf_object_key FROM rf_books WHERE status = ? ORDER BY updated_at DESC LIMIT 200`
    : `SELECT book_id, slug, title, authors_json, description, language, category_id, isbn, publisher, publication_year, page_count, status, created_by, updated_by, created_at, updated_at, published_at, cover_object_key, pdf_object_key FROM rf_books ORDER BY updated_at DESC LIMIT 200`;
  const rows = status
    ? await env.DB.prepare(query).bind(status).all<Record<string, unknown>>()
    : await env.DB.prepare(query).all<Record<string, unknown>>();
  return json({ books: (rows.results ?? []).map((row) => ({ ...publicBook(row), status: row.status, createdBy: row.created_by, updatedBy: row.updated_by, createdAt: row.created_at, updatedAt: row.updated_at })) });
}

export async function handleCatalogueBookCreate(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env, ['owner', 'catalog_admin', 'catalog_editor']);
  if (!auth.ok) return auth.response;
  const limited = await applyRateLimit(request, env.RATE_LIMITER, 'book-create');
  if (limited) return limited;
  const read = await readJsonBody(request, 65536);
  if (!read.ok) return json({ error: 'invalid body' }, read.status);
  const parsed = parseBookInput(read.value);
  if (!parsed.ok) return json({ error: 'invalid book fields' }, 400);
  const book = parsed.input as BookInput;
  if (book.categoryId) {
    const category = await env.DB.prepare('SELECT category_id FROM rf_book_categories WHERE category_id = ? AND active = 1').bind(book.categoryId).first();
    if (!category) return json({ error: 'category not found' }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      `INSERT INTO rf_books (book_id, slug, title, authors_json, description, language, category_id, isbn, publisher, publication_year, page_count, status, created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    ).bind(id, book.slug, book.title, JSON.stringify(book.authors), book.description, book.language, book.categoryId, book.isbn, book.publisher, book.publicationYear, book.pageCount, auth.admin.admin_id, auth.admin.admin_id, now, now).run();
  } catch {
    return json({ error: 'book slug already exists or category is invalid' }, 409);
  }
  await audit(env, auth.admin.admin_id, 'book.create', id, now);
  return json({ ok: true, book: { id, slug: book.slug, status: 'draft' } }, 201);
}

export async function handleCatalogueBookUpdate(request: Request, env: Env, bookId: string): Promise<Response> {
  const auth = await authenticate(request, env, ['owner', 'catalog_admin', 'catalog_editor']);
  if (!auth.ok) return auth.response;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(bookId)) return json({ error: 'invalid book id' }, 400);
  const read = await readJsonBody(request, 65536);
  if (!read.ok) return json({ error: 'invalid body' }, read.status);
  const parsed = parseBookInput(read.value, true);
  if (!parsed.ok || Object.keys(parsed.input).length === 0) return json({ error: 'invalid book fields' }, 400);
  const current = await env.DB.prepare('SELECT status, created_by FROM rf_books WHERE book_id = ?').bind(bookId).first<{ status: BookStatus; created_by: string }>();
  if (!current) return json({ error: 'book not found' }, 404);
  const isManager = auth.admin.role === 'owner' || auth.admin.role === 'catalog_admin';
  if (current.status === 'archived' || (!isManager && (current.created_by !== auth.admin.admin_id || current.status !== 'draft'))) {
    return json({ error: 'book cannot be edited by this administrator' }, 403);
  }
  const fields: Array<[keyof BookInput, string]> = [
    ['slug', 'slug'], ['title', 'title'], ['authors', 'authors_json'], ['description', 'description'],
    ['language', 'language'], ['categoryId', 'category_id'], ['isbn', 'isbn'], ['publisher', 'publisher'],
    ['publicationYear', 'publication_year'], ['pageCount', 'page_count'],
  ];
  const updates: string[] = [];
  const values: unknown[] = [];
  for (const [key, column] of fields) {
    if (parsed.input[key] !== undefined) {
      updates.push(`${column} = ?`);
      values.push(key === 'authors' ? JSON.stringify(parsed.input[key]) : parsed.input[key]);
    }
  }
  if (parsed.input.categoryId) {
    const category = await env.DB.prepare('SELECT category_id FROM rf_book_categories WHERE category_id = ? AND active = 1').bind(parsed.input.categoryId).first();
    if (!category) return json({ error: 'category not found' }, 400);
  }
  const now = Math.floor(Date.now() / 1000);
  updates.push('updated_by = ?', 'updated_at = ?');
  values.push(auth.admin.admin_id, now, bookId);
  try {
    await env.DB.prepare(`UPDATE rf_books SET ${updates.join(', ')} WHERE book_id = ?`).bind(...values).run();
  } catch {
    return json({ error: 'book slug already exists or category is invalid' }, 409);
  }
  await audit(env, auth.admin.admin_id, 'book.update', bookId, now);
  return json({ ok: true, bookId });
}

export async function handleCatalogueBookSubmit(request: Request, env: Env, bookId: string): Promise<Response> {
  const auth = await authenticate(request, env, ['owner', 'catalog_admin', 'catalog_editor']);
  if (!auth.ok) return auth.response;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(bookId)) return json({ error: 'invalid book id' }, 400);
  const current = await env.DB.prepare('SELECT status, created_by FROM rf_books WHERE book_id = ?').bind(bookId).first<{ status: BookStatus; created_by: string }>();
  if (!current) return json({ error: 'book not found' }, 404);
  const manager = auth.admin.role !== 'catalog_editor';
  if (current.status !== 'draft' || (!manager && current.created_by !== auth.admin.admin_id)) return json({ error: 'book cannot be submitted' }, 403);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE rf_books SET status = 'pending_review', updated_by = ?, updated_at = ? WHERE book_id = ? AND status = 'draft'")
    .bind(auth.admin.admin_id, now, bookId).run();
  await audit(env, auth.admin.admin_id, 'book.submit_review', bookId, now);
  return json({ ok: true, status: 'pending_review' });
}

export async function handleCatalogueBookPublish(request: Request, env: Env, bookId: string): Promise<Response> {
  const auth = await authenticate(request, env, ['owner', 'catalog_admin']);
  if (!auth.ok) return auth.response;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(bookId)) return json({ error: 'invalid book id' }, 400);
  const current = await env.DB.prepare('SELECT status FROM rf_books WHERE book_id = ?').bind(bookId).first<{ status: BookStatus }>();
  if (!current) return json({ error: 'book not found' }, 404);
  if (current.status !== 'pending_review' && current.status !== 'draft') return json({ error: 'book cannot be published from current status' }, 409);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE rf_books SET status = 'published', published_at = ?, updated_by = ?, updated_at = ? WHERE book_id = ?")
    .bind(now, auth.admin.admin_id, now, bookId).run();
  await audit(env, auth.admin.admin_id, 'book.publish', bookId, now);
  return json({ ok: true, status: 'published' });
}

export async function handleCatalogueBookArchive(request: Request, env: Env, bookId: string): Promise<Response> {
  const auth = await authenticate(request, env, ['owner', 'catalog_admin']);
  if (!auth.ok) return auth.response;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(bookId)) return json({ error: 'invalid book id' }, 400);
  const current = await env.DB.prepare('SELECT status FROM rf_books WHERE book_id = ?').bind(bookId).first<{ status: BookStatus }>();
  if (!current) return json({ error: 'book not found' }, 404);
  if (current.status === 'archived') return json({ ok: true, status: 'archived' });
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE rf_books SET status = 'archived', updated_by = ?, updated_at = ? WHERE book_id = ?")
    .bind(auth.admin.admin_id, now, bookId).run();
  await audit(env, auth.admin.admin_id, 'book.archive', bookId, now);
  return json({ ok: true, status: 'archived' });
}

async function audit(env: Env, actor: string, action: string, target: string, now: number) {
  await env.DB.prepare(
    'INSERT INTO rf_admin_audit (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at) VALUES (?, ?, ?, \'book\', ?, \'success\', ?)',
  ).bind(crypto.randomUUID(), actor, action, target, now).run();
}
