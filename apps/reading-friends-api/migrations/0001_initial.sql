-- Reading Friends Comments v1 — independent D1 schema.
-- Only approved comments are exposed by the public API.
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  article_path TEXT NOT NULL,
  nickname TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at INTEGER NOT NULL,
  moderated_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_comments_public
  ON comments (article_path, status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_comments_moderation
  ON comments (status, created_at ASC);

CREATE TABLE IF NOT EXISTS comment_challenges (
  id TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  article_path TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1))
);

CREATE INDEX IF NOT EXISTS idx_challenges_expiry
  ON comment_challenges (expires_at);
