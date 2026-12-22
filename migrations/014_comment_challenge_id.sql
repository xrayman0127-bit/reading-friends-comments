-- Restore the challenge_id column required by the atomic comment submit.
-- Legacy installer-created comments tables may predate this column.
ALTER TABLE comments ADD COLUMN challenge_id TEXT NOT NULL DEFAULT '';
