import type { Env } from './env.ts';

/**
 * Idempotent D1 schema bootstrap (migrations 001..011).
 *
 * The installers create the D1 database and bind it as `DB`, but they cannot
 * run `wrangler d1 migrations apply` on the customer's account — so the
 * runtime applies the same DDL lazily, once per isolate, before any DB-backed
 * API call. Every statement is `IF NOT EXISTS`, so concurrent isolates and
 * re-deploys are safe; after the first run the batch is skipped entirely.
 *
 * Migrations 007/008/009 use `ALTER TABLE ... ADD COLUMN`, which has no
 * `IF NOT EXISTS` form in SQLite — they run separately and ignore only
 * duplicate-column errors on databases that already have the columns.
 */

const SCHEMA_STATEMENTS: string[] = [
  // 001_initial.sql
  `CREATE TABLE IF NOT EXISTS used_challenges (
    challenge_id TEXT PRIMARY KEY,
    used_at      INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS comments (
    id           TEXT PRIMARY KEY,
    article_path TEXT NOT NULL,
    nickname     TEXT NOT NULL DEFAULT '',
    body         TEXT NOT NULL,
    status       TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    challenge_id TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_comments_article_path
    ON comments (article_path, created_at)`,
  // 002_admin_queue.sql
  `CREATE INDEX IF NOT EXISTS idx_comments_status_created
    ON comments (status, created_at)`,
  // 003_reactions.sql
  `CREATE TABLE IF NOT EXISTS reactions (
    id TEXT PRIMARY KEY,
    article_path TEXT NOT NULL,
    reaction TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_reactions_article
    ON reactions(article_path, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_reactions_article_reaction
    ON reactions(article_path, reaction)`,
  // 004_moderation.sql
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS moderation_lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('allow', 'block')),
    value TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, value)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_moderation_lists_kind ON moderation_lists (kind)`,
  // 005_blocked_terms.sql
  `CREATE TABLE IF NOT EXISTS blocked_terms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    term TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  )`,
  // 006_polls.sql
  `CREATE TABLE IF NOT EXISTS polls (
    id TEXT PRIMARY KEY,
    article_path TEXT NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    multi INTEGER NOT NULL DEFAULT 0,
    single_vote INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_polls_article ON polls (article_path, status)`,
  `CREATE TABLE IF NOT EXISTS poll_votes (
    id TEXT PRIMARY KEY,
    poll_id TEXT NOT NULL,
    option TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    challenge_id TEXT NOT NULL,
    voter_hash TEXT,
    UNIQUE (poll_id, voter_hash)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_poll_votes_poll ON poll_votes (poll_id, option)`,
  // 007_nested.sql / 008_owner_replies.sql / 009_pinned.sql
  `CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments (parent_id, created_at)`,
  // 010_flags.sql
  `CREATE TABLE IF NOT EXISTS comment_flags (
    id TEXT PRIMARY KEY,
    comment_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    challenge_id TEXT NOT NULL UNIQUE
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_comment_flags_comment
    ON comment_flags (comment_id, created_at)`,
  // 011_votes.sql
  `CREATE TABLE IF NOT EXISTS comment_votes (
    id TEXT PRIMARY KEY,
    comment_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    challenge_id TEXT NOT NULL UNIQUE,
    voter_hash TEXT,
    UNIQUE (comment_id, voter_hash)
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS idx_comment_votes_comment ON comment_votes (comment_id)`,
];

let schemaReady = false;

/**
 * Apply the schema once per isolate. Resolves immediately (no DB call) on
 * subsequent calls within the same isolate. Throws if the batch fails, so the
 * caller can surface a clear 500 instead of a Cloudflare HTML error page.
 */
export async function ensureSchema(env: Env): Promise<void> {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA_STATEMENTS.map((sql) => env.DB.prepare(sql)));

  // SQLite has no portable ADD COLUMN IF NOT EXISTS. Ignore only the expected
  // duplicate-column error; permission, storage, and SQL errors must surface.
  const additiveMigrations = [
    'ALTER TABLE comments ADD COLUMN parent_id TEXT',
    'ALTER TABLE comments ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE comments ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0',
  ];
  for (const sql of additiveMigrations) {
    try {
      await env.DB.prepare(sql).run();
    } catch (error) {
      const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
      if (!message.includes('duplicate column name')) throw error;
    }
  }

  // Migration 007's index depends on parent_id, so create it only after the
  // additive columns are present (also repairs databases bootstrapped by the
  // previous implementation).
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_comments_parent ON comments (parent_id, created_at)',
  ).run();

  schemaReady = true;
}

/** Test-only: clear the once-per-isolate cache (each Miniflare D1 is fresh). */
export function resetSchemaBootstrapForTests(): void {
  schemaReady = false;
}
