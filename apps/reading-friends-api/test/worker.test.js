import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

function makeEnv() {
  const statements = [];
  const DB = {
    prepare(sql) {
      const statement = {
        first: async () => ({ ok: 1 }),
        bind(...values) {
          statements.push({ sql, values });
          return {
            run: async () => ({ meta: { changes: 1 } }),
            first: async () => ({ ok: 1 }),
            all: async () => ({ results: [] }),
          };
        },
      };
      return statement;
    },
    batch: async () => [{ meta: { changes: 1 } }, { meta: { changes: 1 } }],
  };
  return {
    env: { DB, ALLOWED_ORIGIN: "https://xrayman0127-bit.github.io", POW_DIFFICULTY: "10" },
    statements,
  };
}

test("health endpoint verifies service identity and D1 availability", async () => {
  const { env, statements } = makeEnv();
  const response = await worker.fetch(new Request("https://api.example/api/health"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    name: "reading-friends-comments",
    status: "ok",
    database: "ok",
    version: "1.0.0",
  });
  assert.equal(statements.length, 0);
});

test("rejects requests from an origin outside the allowlist", async () => {
  const { env } = makeEnv();
  const response = await worker.fetch(new Request("https://api.example/api/health", {
    headers: { Origin: "https://evil.example" },
  }), env);
  assert.equal(response.status, 403);
});

test("challenge endpoint rejects malformed article paths", async () => {
  const { env, statements } = makeEnv();
  const response = await worker.fetch(new Request("https://api.example/api/challenge?path=not-a-path"), env);
  assert.equal(response.status, 400);
  assert.equal(statements.length, 0);
});

test("challenge endpoint issues a short-lived challenge for a valid article path", async () => {
  const { env, statements } = makeEnv();
  const response = await worker.fetch(new Request("https://api.example/api/challenge?path=%2Fposts%2Ffirst-book%2F"), env);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.match(body.id, /^[a-f0-9]{32}$/);
  assert.match(body.nonce, /^[a-f0-9]{48}$/);
  assert.equal(body.difficulty, 10);
  assert.equal(body.expiresIn, 180);
  assert.equal(statements.length, 2);
});

test("public comments endpoint rejects an invalid article path", async () => {
  const { env, statements } = makeEnv();
  const response = await worker.fetch(new Request("https://api.example/api/comments?path=bad"), env);
  assert.equal(response.status, 400);
  assert.equal(statements.length, 0);
});

test("comment submission validates input before database writes", async () => {
  const { env, statements } = makeEnv();
  const response = await worker.fetch(new Request("https://api.example/api/comments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ articlePath: "/posts/a/", nickname: "A", body: "Hi" }),
  }), env);
  assert.equal(response.status, 400);
  assert.equal(statements.length, 0);
});
