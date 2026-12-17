-- Reading Friends book catalogue and independent administrator accounts.
-- Additive only: existing comments, reader submissions, and settings remain untouched.

CREATE TABLE IF NOT EXISTS rf_admin_users (
  admin_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  username_normalized TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'catalog_admin', 'catalog_editor')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_rf_admin_users_status
  ON rf_admin_users(status, role);

CREATE TABLE IF NOT EXISTS rf_admin_invites (
  invite_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('catalog_admin', 'catalog_editor')),
  created_by TEXT NOT NULL REFERENCES rf_admin_users(admin_id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  redeemed_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_rf_admin_invites_expiry
  ON rf_admin_invites(expires_at, redeemed_at, revoked_at);

CREATE TABLE IF NOT EXISTS rf_admin_sessions (
  session_hash TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL REFERENCES rf_admin_users(admin_id),
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_rf_admin_sessions_admin
  ON rf_admin_sessions(admin_id, expires_at, revoked_at);

CREATE TABLE IF NOT EXISTS rf_book_categories (
  category_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rf_books (
  book_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  authors_json TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  language TEXT NOT NULL,
  category_id TEXT REFERENCES rf_book_categories(category_id),
  isbn TEXT,
  publisher TEXT,
  publication_year INTEGER,
  cover_object_key TEXT,
  pdf_object_key TEXT,
  pdf_size_bytes INTEGER,
  pdf_sha256 TEXT,
  page_count INTEGER,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'pending_review', 'published', 'archived')),
  created_by TEXT NOT NULL REFERENCES rf_admin_users(admin_id),
  updated_by TEXT NOT NULL REFERENCES rf_admin_users(admin_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  published_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_rf_books_status_updated
  ON rf_books(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_rf_books_category_status
  ON rf_books(category_id, status, title);

CREATE TABLE IF NOT EXISTS rf_admin_audit (
  event_id TEXT PRIMARY KEY,
  actor_admin_id TEXT REFERENCES rf_admin_users(admin_id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'denied', 'failure')),
  created_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_rf_admin_audit_created
  ON rf_admin_audit(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rf_admin_audit_actor
  ON rf_admin_audit(actor_admin_id, created_at DESC);
