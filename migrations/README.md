# migrations/

D1 SQL migrations for StaticLayer and the Reading Friends catalogue (001–014).

| Migration | Purpose |
| --- | --- |
| `001_initial.sql` | `comments` and `used_challenges` tables and article index |
| `002_admin_queue.sql` | Moderation queue index |
| `003_reactions.sql` | Anonymous reactions |
| `004_moderation.sql` | Settings and allow/block lists |
| `005_blocked_terms.sql` | Blocked terms |
| `006_polls.sql` | Polls and poll votes |
| `007_nested.sql` | Nested comment replies and parent index |
| `008_owner_replies.sql` | Owner-reply flag and parent index |
| `009_pinned.sql` | Pinned-comment flag |
| `010_flags.sql` | Anonymous comment flags |
| `011_votes.sql` | Anonymous comment votes |
| `012_reading_friends_catalogue_admin.sql` | Isolated book catalogue, admin accounts, invitations, sessions, and audit log |
| `013_single_catalogue_owner.sql` | Database-enforced single owner account |
| `014_comment_challenge_id.sql` | Restore the challenge_id column on legacy comments tables |

## Fresh installer deployments

The Web Installer creates the D1 database and deploys the Worker. It does not
have a D1 SQL execution/migrations API step. Before any database-backed API
route is served, the Worker runs the idempotent schema bootstrap in
`packages/runtime/src/schema.ts`. That bootstrap mirrors the schema in these
14 migration files. The health endpoint reports `SCHEMA_VERSION = 14`.

Do not run the raw `ALTER TABLE` migration files against a database that has
already been bootstrapped by the Worker: Wrangler's `d1_migrations` ledger is
not populated by runtime bootstrap, and the additive migrations would then be
attempted a second time. For an independently managed D1 database where you
choose Wrangler migrations instead, apply all migrations exactly once, in
numeric order, before serving traffic:

```sh
npx wrangler d1 migrations apply <database-name> --remote
```

For local development, use the local database configured by the relevant
Wrangler file:

```sh
npx wrangler d1 migrations apply <database-name> --local
```

Keep the schema bootstrap and SQL migrations in sync. Any new migration must
update all three of:
1. the numbered SQL migration file;
2. `packages/runtime/src/schema.ts`;
3. `SCHEMA_VERSION` in `packages/runtime/src/version.ts`.

The schema-bootstrap integration test verifies that a completely empty D1
database receives all required tables, additive columns, and indexes, and
that legacy comments tables are repaired without losing existing rows.
