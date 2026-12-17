import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { spawnWorker } from './worker.ts';

/**
 * D1 schema bootstrap regression tests.
 *
 * The installer creates an empty D1 database. DB-backed endpoints must lazily
 * create the complete schema before querying it, including all migration
 * columns and indexes — not merely the tables.
 */

describe('D1 schema bootstrap (installer gap)', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => {
    await mf?.dispose();
    mf = undefined;
  });

  it('auto-migrates an empty database before serving a DB-backed API call', async () => {
    mf = await spawnWorker({ skipMigrations: true });
    const db = await mf.getD1Database('DB');

    const before = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='comments'")
      .first();
    expect(before).toBeNull();

    const res = await mf.dispatchFetch('https://staticlayer.test/api/admin/comments?status=pending');
    expect(res.status).toBe(401);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'unauthorized' });

    for (const table of [
      'comments', 'reactions', 'settings', 'moderation_lists', 'blocked_terms',
      'used_challenges', 'polls', 'poll_votes', 'comment_flags', 'comment_votes',
      'rf_admin_users', 'rf_admin_invites', 'rf_admin_sessions', 'rf_book_categories', 'rf_books', 'rf_admin_audit',
    ]) {
      const row = await db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
        .bind(table)
        .first();
      expect(row, `table ${table} should exist after bootstrap`).toBeTruthy();
    }

    const columns = await db.prepare('PRAGMA table_info(comments)').all<{ name: string }>();
    const columnNames = columns.results.map((column) => column.name);
    expect(columnNames).toContain('parent_id');
    expect(columnNames).toContain('is_owner');
    expect(columnNames).toContain('pinned');

    const parentIndex = await db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_comments_parent'")
      .first();
    expect(parentIndex, 'nested-reply index should exist after bootstrap').toBeTruthy();
  });

  it('health stays JSON even on an empty database (no DB dependency)', async () => {
    mf = await spawnWorker({ skipMigrations: true });
    const res = await mf.dispatchFetch('https://staticlayer.test/api/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { schemaVersion: number };
    expect(body.schemaVersion).toBe(13);
  });

  it('bootstrap is idempotent across repeated calls', async () => {
    mf = await spawnWorker({ skipMigrations: true });
    const db = await mf.getD1Database('DB');

    for (let i = 0; i < 3; i += 1) {
      const res = await mf.dispatchFetch('https://staticlayer.test/api/admin/comments?status=pending');
      expect(res.status).toBe(401);
    }

    const count = await db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='table' AND name='comments'")
      .first<{ c: number }>();
    expect(count?.c).toBe(1);

    const indexCount = await db
      .prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type='index' AND name='idx_comments_parent'")
      .first<{ c: number }>();
    expect(indexCount?.c).toBe(1);
  });
});
