# Reading Friends catalogue owner bootstrap (operator runbook)

This is a one-time, operator-controlled action. It is not part of public signup and must not be run until the Worker branch has been reviewed and intentionally deployed.

## Safety model

- The bootstrap route is unavailable unless the Worker secret `RF_OWNER_BOOTSTRAP_SECRET` is configured.
- The secret must contain at least 32 characters and is compared in constant time.
- The request creates only the first `owner`; a partial unique D1 index independently prevents a second owner.
- Owner credentials are submitted over HTTPS and stored as PBKDF2-HMAC-SHA256 hashes (100,000 iterations (the Cloudflare Workers WebCrypto maximum)). The password is never returned.
- The endpoint does not create a session. The new owner must sign in through the normal admin login.
- Remove the bootstrap secret immediately after successful creation. The endpoint then becomes unavailable.
- Do not put the secret in source control, browser code, query strings, issue comments, or chat.

## One-time operator procedure

Only after explicit approval to deploy and access to the intended Cloudflare Worker:

1. Generate a fresh random secret in a trusted terminal:

   ```sh
   openssl rand -base64 48
   ```

2. Store it as a Worker secret (paste the generated value when prompted):

   ```sh
   npx wrangler secret put RF_OWNER_BOOTSTRAP_SECRET
   ```

3. Send one HTTPS POST request to the deployed Worker, with the secret in the header and the intended owner username/password in the JSON body:

   ```sh
   curl --fail-with-body -X POST "https://YOUR-WORKER-HOST/api/rf/admin/bootstrap-owner" \
     -H "Content-Type: application/json" \
     -H "X-RF-Bootstrap-Secret: YOUR_RANDOM_SECRET" \
     --data '{"username":"YOUR_OWNER_USERNAME","password":"YOUR_UNIQUE_PASSWORD_OF_AT_LEAST_14_CHARACTERS"}'
   ```

4. Confirm the response is HTTP 201 and says `role: owner`. Do not repeat the request.
5. Sign in at `/rf-admin.html` using the credentials just created.
6. Immediately delete the one-time secret:

   ```sh
   npx wrangler secret delete RF_OWNER_BOOTSTRAP_SECRET
   ```

7. Verify a later bootstrap attempt returns 404 and the owner can still sign in.

The route does not return credentials or a session cookie. Never use a real password in shell history on a shared device; prefer a secure request client that keeps secrets out of saved history.

## Current repository boundary

This runbook documents the implementation only. It does not provision Cloudflare resources, configure Worker secrets, run production migrations, create the owner account, or deploy anything.
