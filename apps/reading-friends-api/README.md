# Reading Friends Comments API

A clean, independent comments service for the **أصدقاء القراءة** blog. This service does not import or execute StaticLayer code.

## Architecture

- Static Astro site: renders the Arabic RTL comment interface.
- Cloudflare Worker: validates requests and exposes the public/admin API.
- Cloudflare D1: stores comments and short-lived, single-use verification challenges.

The Worker is isolated under `apps/reading-friends-api/`; it has its own name, D1 database, SQL migration, and deployment workflow. The existing `staticlayer-comments` Worker and its database are not modified.

## Public API

- `GET /api/health` — service health.
- `GET /api/comments?path=/posts/example/&limit=20&before=...` — approved comments only, paginated.
- `GET /api/challenge?path=/posts/example/` — short-lived proof-of-work challenge.
- `POST /api/comments` — submit a plain-text comment; new comments enter moderation as `pending`.

## Admin panel

Open the same-origin moderation panel at `/admin.html` on the deployed Worker. It supports password login, pending/approved/rejected filters, approve, reject, and permanent delete. The password and session-signing key are supplied as deployment secrets and are never embedded in the panel.

## Admin API

- `POST /api/admin/login` — password login; issues an HttpOnly, Secure, SameSite=Strict session cookie and a CSRF token.
- `GET /api/admin/comments?status=pending` — moderation queue.
- `PATCH /api/admin/comments/:id` — approve or reject with `X-CSRF-Token`.
- `DELETE /api/admin/comments/:id` — delete with `X-CSRF-Token`.
- `POST /api/admin/logout` — close the session.

## Privacy and security baseline

- Only nickname and comment text are collected; no email field.
- Comments are plain text and must be rendered with `textContent`, never HTML injection.
- Public reads expose approved comments only.
- New submissions require a short-lived, single-use proof-of-work challenge and are held for moderation.
- API CORS is restricted to the exact blog origin.
- SQL uses bound parameters; input sizes and article paths are validated.
- Admin sessions are signed, time-limited, HttpOnly and CSRF-protected.
- The login throttle keeps only a short-lived hash of the connecting IP in Worker memory; IP addresses are not written to D1.

## Deployment

Deployment is intentionally separate from the existing StaticLayer workflow. The dedicated workflow will create/reuse only the `reading-friends-comments` D1 database and deploy only this Worker. It requires the existing Cloudflare API token plus two new GitHub Actions secrets:

- `READING_FRIENDS_ADMIN_PASSWORD`
- `READING_FRIENDS_SESSION_SECRET`

Do not put either secret in source files, commit messages, or chat. The deployment workflow will be added after the first implementation checks.
