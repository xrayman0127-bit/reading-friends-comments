import type { Env } from './env.ts';
import { json, readJsonBody, validField } from './http.ts';
import { requireCatalogueAdmin } from './catalogue-admin-auth.ts';
import { constantTimeEqual } from '@staticlayer/protocol';

type Role = 'owner' | 'catalog_admin' | 'catalog_editor';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function authenticate(request: Request, env: Env, write = false) {
  const result = await requireCatalogueAdmin(request, env);
  if (!result.ok) return { ok: false as const, response: result.response };
  if (write && result.auth.admin.role === 'catalog_editor') {
    return { ok: false as const, response: json({ error: 'forbidden' }, 403) };
  }
  if (write) {
    const token = request.headers.get('x-csrf-token');
    if (!token || token.length > 128 ||
      !constantTimeEqual(new TextEncoder().encode(token), new TextEncoder().encode(result.auth.csrf))) {
      return { ok: false as const, response: json({ error: 'invalid csrf token' }, 403) };
    }
  }
  return { ok: true as const, admin: result.auth.admin };
}

function parseCategory(value: unknown, partial = false) {
  if (!record(value)) return null;
  const allowed = new Set(['name', 'slug', 'sortOrder', 'active']);
  if (Object.keys(value).length === 0 || Object.keys(value).some((key) => !allowed.has(key))) return null;
  const out: { name?: string; slug?: string; sortOrder?: number; active?: boolean } = {};
  if (!partial || value.name !== undefined) {
    if (typeof value.name !== 'string' || !value.name.trim() || value.name.trim().length > 80 || !validField(value.name, 320)) return null;
    out.name = value.name.trim();
  }
  if (!partial || value.slug !== undefined) {
    if (typeof value.slug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.slug) || value.slug.length > 80) return null;
    out.slug = value.slug;
  }
  if (value.sortOrder !== undefined || !partial) {
    if (!Number.isInteger(value.sortOrder) || (value.sortOrder as number) < 0 || (value.sortOrder as number) > 100000) return null;
    out.sortOrder = value.sortOrder as number;
  }
  if (value.active !== undefined || !partial) {
    if (typeof value.active !== 'boolean') return null;
    out.active = value.active;
  }
  return out;
}

function safeCategory(row: Record<string, unknown>) {
  return { id: row.category_id, name: row.name, slug: row.slug, sortOrder: row.sort_order, active: row.active === 1 };
}

export async function handlePublicCategoryList(_request: Request, env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    'SELECT category_id, name, slug, sort_order, active FROM rf_book_categories WHERE active = 1 ORDER BY sort_order, name LIMIT 200',
  ).all<Record<string, unknown>>();
  return json({ categories: (rows.results ?? []).map(safeCategory) }, 200, { 'cache-control': 'public, max-age=60' });
}

export async function handleCatalogueCategoryList(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!auth.ok) return auth.response;
  const rows = await env.DB.prepare(
    'SELECT category_id, name, slug, sort_order, active FROM rf_book_categories ORDER BY sort_order, name LIMIT 200',
  ).all<Record<string, unknown>>();
  return json({ categories: (rows.results ?? []).map(safeCategory) });
}

export async function handleCatalogueCategoryCreate(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env, true);
  if (!auth.ok) return auth.response;
  const body = await readJsonBody(request, 8192);
  if (!body.ok) return json({ error: 'invalid body' }, body.status);
  const parsed = parseCategory(body.value);
  if (!parsed) return json({ error: 'invalid category fields' }, 400);
  const now = Math.floor(Date.now() / 1000), id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO rf_book_categories (category_id, name, slug, sort_order, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(id, parsed.name, parsed.slug, parsed.sortOrder, parsed.active ? 1 : 0, now, now).run();
  } catch {
    return json({ error: 'category slug already exists' }, 409);
  }
  await audit(env, auth.admin.admin_id, 'category.create', id, now);
  return json({ ok: true, category: { id, ...parsed } }, 201);
}

export async function handleCatalogueCategoryUpdate(request: Request, env: Env, categoryId: string): Promise<Response> {
  const auth = await authenticate(request, env, true);
  if (!auth.ok) return auth.response;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(categoryId)) return json({ error: 'invalid category id' }, 400);
  const body = await readJsonBody(request, 8192);
  if (!body.ok) return json({ error: 'invalid body' }, body.status);
  const parsed = parseCategory(body.value, true);
  if (!parsed) return json({ error: 'invalid category fields' }, 400);
  const current = await env.DB.prepare('SELECT category_id FROM rf_book_categories WHERE category_id = ?').bind(categoryId).first();
  if (!current) return json({ error: 'category not found' }, 404);
  const fields: Array<[keyof typeof parsed, string]> = [
    ['name', 'name'], ['slug', 'slug'], ['sortOrder', 'sort_order'], ['active', 'active'],
  ];
  const sets: string[] = [], values: unknown[] = [];
  for (const [key, column] of fields) {
    if (parsed[key] !== undefined) {
      sets.push(column + ' = ?');
      values.push(key === 'active' ? (parsed.active ? 1 : 0) : parsed[key]);
    }
  }
  const now = Math.floor(Date.now() / 1000);
  sets.push('updated_at = ?'); values.push(now, categoryId);
  try {
    await env.DB.prepare('UPDATE rf_book_categories SET ' + sets.join(', ') + ' WHERE category_id = ?').bind(...values).run();
  } catch {
    return json({ error: 'category slug already exists' }, 409);
  }
  await audit(env, auth.admin.admin_id, 'category.update', categoryId, now);
  return json({ ok: true, categoryId });
}

async function audit(env: Env, actor: string, action: string, target: string, now: number) {
  await env.DB.prepare(
    "INSERT INTO rf_admin_audit (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at) VALUES (?, ?, ?, 'category', ?, 'success', ?)",
  ).bind(crypto.randomUUID(), actor, action, target, now).run();
}
