const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

const encoder = new TextEncoder();
const loginAttempts = new Map();
const challengeAttempts = new Map();
const SESSION_COOKIE = "__Host-rf_admin";

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin || origin === new URL(request.url).origin || origin !== env.ALLOWED_ORIGIN) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers": "content-type, x-csrf-token",
    "access-control-max-age": "86400",
    "vary": "Origin",
  };
}

function withCors(response, headers) {
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

function randomHex(bytes = 24) {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(data, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return new Uint8Array(digest);
}

async function hmac(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function hasLeadingZeroBits(bytes, bits) {
  const whole = Math.floor(bits / 8);
  const rest = bits % 8;
  for (let i = 0; i < whole; i++) if (bytes[i] !== 0) return false;
  return rest === 0 || (bytes[whole] >> (8 - rest)) === 0;
}

function validArticlePath(value) {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 500
    && value.startsWith("/")
    && !value.includes("\\")
    && !/[?#\u0000-\u001f]/.test(value);
}

async function readJson(request, limit = 8192) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > limit) return null;
  const text = await request.text();
  if (encoder.encode(text).byteLength > limit) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

async function issueChallenge(request, env) {
  const url = new URL(request.url);
  const article = url.searchParams.get("path") || "";
  if (!validArticlePath(article)) return json({ error: "مسار المقال غير صالح." }, 400);
  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const clientKey = toHex(await sha256(ip));
  if (challengeAttempts.size > 5000) {
    for (const [entry, state] of challengeAttempts) if (state.until <= now) challengeAttempts.delete(entry);
  }
  const attempts = challengeAttempts.get(clientKey) || { count: 0, until: now + 60000 };
  if (attempts.until <= now) { attempts.count = 0; attempts.until = now + 60000; }
  if (attempts.count >= 30) return json({ error: "طلبات تحقق كثيرة. انتظر دقيقة ثم حاول مجددًا." }, 429);
  attempts.count += 1;
  challengeAttempts.set(clientKey, attempts);
  const id = randomHex(16);
  const nonce = randomHex(24);
  await env.DB.prepare(
    "INSERT INTO comment_challenges (id, nonce, article_path, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(id, nonce, article, now, now + 180000).run();
  // Opportunistic bounded cleanup; old challenges contain no visitor identity.
  await env.DB.prepare(
    "DELETE FROM comment_challenges WHERE expires_at < ?",
  ).bind(now - 3600000).run();
  return json({ id, nonce, difficulty: Math.max(10, Math.min(20, Number(env.POW_DIFFICULTY) || 14)), expiresIn: 180 });
}

async function submitComment(request, env) {
  const data = await readJson(request);
  if (!data) return json({ error: "تعذر قراءة الطلب." }, 400);
  const article = data.articlePath;
  const nickname = typeof data.nickname === "string" ? data.nickname.trim() : "";
  const body = typeof data.body === "string" ? data.body.trim() : "";
  if (!validArticlePath(article)) return json({ error: "مسار المقال غير صالح." }, 400);
  if (nickname.length < 2 || nickname.length > 40) return json({ error: "الاسم يجب أن يكون بين حرفين و40 حرفًا." }, 400);
  if (body.length < 3 || body.length > 2000) return json({ error: "التعليق يجب أن يكون بين 3 و2000 حرف." }, 400);
  if (typeof data.website === "string" && data.website.trim()) return json({ ok: true, message: "تم استلام تعليقك للمراجعة." });

  const challengeId = typeof data.challengeId === "string" ? data.challengeId : "";
  const proof = typeof data.proof === "string" ? data.proof : "";
  const counter = typeof data.counter === "string" ? data.counter : "";
  if (!/^[a-f0-9]{32}$/.test(challengeId) || !/^\d{1,16}$/.test(counter)) {
    return json({ error: "انتهت صلاحية التحقق. حاول مجددًا." }, 400);
  }
  const challenge = await env.DB.prepare(
    "SELECT nonce, article_path, expires_at, consumed FROM comment_challenges WHERE id = ?",
  ).bind(challengeId).first();
  if (!challenge || challenge.consumed || challenge.expires_at < Date.now() || challenge.article_path !== article) {
    return json({ error: "انتهت صلاحية التحقق. حاول مجددًا." }, 409);
  }
  const difficulty = Math.max(10, Math.min(20, Number(env.POW_DIFFICULTY) || 14));
  const digest = await sha256(challenge.nonce + ":" + counter);
  if (!hasLeadingZeroBits(digest, difficulty) || !constantTimeEqual(toHex(digest), proof)) {
    return json({ error: "فشل التحقق من الطلب." }, 400);
  }

  const id = randomHex(16);
  const now = Date.now();
  const results = await env.DB.batch([
    env.DB.prepare(
      "UPDATE comment_challenges SET consumed = 1 WHERE id = ? AND consumed = 0 AND expires_at >= ?",
    ).bind(challengeId, now),
    env.DB.prepare(
      "INSERT INTO comments (id, article_path, nickname, body, status, created_at) SELECT ?, ?, ?, ?, 'pending', ? WHERE changes() = 1",
    ).bind(id, article, nickname, body, now),
  ]);
  if (!results[1] || results[1].meta.changes !== 1) {
    return json({ error: "تم استخدام طلب التحقق أو انتهت صلاحيته. حاول مجددًا." }, 409);
  }
  return json({ ok: true, message: "وصل تعليقك، وسيظهر بعد مراجعته." }, 201);
}

async function listComments(request, env) {
  const url = new URL(request.url);
  const article = url.searchParams.get("path") || "";
  if (!validArticlePath(article)) return json({ error: "مسار المقال غير صالح." }, 400);
  const limit = Math.max(1, Math.min(30, Number(url.searchParams.get("limit")) || Number(env.MAX_PAGE_SIZE) || 20));
  const cursor = url.searchParams.get("before");
  let cursorTime = null;
  let cursorId = null;
  if (cursor) {
    try {
      const decoded = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
      const split = decoded.indexOf(":");
      const timeText = decoded.slice(0, split);
      const idText = decoded.slice(split + 1);
      if (split < 1 || !/^\\d{1,16}$/.test(timeText) || !/^[a-f0-9]{32}$/.test(idText)) {
        return json({ error: "مؤشر الصفحة غير صالح." }, 400);
      }
      cursorTime = Number(timeText);
      cursorId = idText;
    } catch {
      return json({ error: "مؤشر الصفحة غير صالح." }, 400);
    }
  }
  const rows = cursorTime !== null
    ? await env.DB.prepare(
      "SELECT id, nickname, body, created_at FROM comments WHERE article_path = ? AND status = 'approved' AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?",
    ).bind(article, cursorTime, cursorTime, cursorId, limit + 1).all()
    : await env.DB.prepare(
      "SELECT id, nickname, body, created_at FROM comments WHERE article_path = ? AND status = 'approved' ORDER BY created_at DESC, id DESC LIMIT ?",
    ).bind(article, limit + 1).all();
  const items = rows.results.slice(0, limit);
  const last = items[items.length - 1];
  const nextCursor = rows.results.length > limit && last
    ? btoa(String(last.created_at) + ":" + last.id).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_")
    : null;
  return json({
    comments: items,
    nextCursor,
  }, 200, { "cache-control": "public, max-age=30, s-maxage=60" });
}

function parseCookies(request) {
  return (request.headers.get("cookie") || "").split(";").map((part) => part.trim());
}

async function createSession(csrf, expiry, secret) {
  const payload = btoa(JSON.stringify({ csrf, expiry })).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const signature = toHex(await hmac(payload, secret));
  return payload + "." + signature;
}

async function readSession(request, env) {
  const entry = parseCookies(request).find((part) => part.startsWith(SESSION_COOKIE + "="));
  if (!entry) return null;
  const token = entry.slice(SESSION_COOKIE.length + 1);
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = toHex(await hmac(payload, env.SESSION_SECRET));
  if (!constantTimeEqual(signature, expected)) return null;
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = JSON.parse(atob(normalized));
    if (!decoded || decoded.expiry < Date.now() || typeof decoded.csrf !== "string") return null;
    return decoded;
  } catch {
    return null;
  }
}

async function adminLogin(request, env) {
  const data = await readJson(request, 2048);
  const password = typeof data?.password === "string" ? data.password : "";
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) return json({ error: "إعدادات الإدارة غير مكتملة." }, 503);
  if (loginAttempts.size > 5000) { for (const [entry, state] of loginAttempts) if (state.until <= now) loginAttempts.delete(entry); }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = toHex(await sha256(ip));
  const now = Date.now();
  const attempts = loginAttempts.get(key) || { count: 0, until: now + 900000 };
  if (attempts.until <= now) { attempts.count = 0; attempts.until = now + 900000; }
  if (attempts.count >= 6) return json({ error: "محاولات كثيرة. انتظر قليلًا ثم حاول مجددًا." }, 429);
  const supplied = toHex(await sha256(password));
  const expected = toHex(await sha256(env.ADMIN_PASSWORD));
  if (!constantTimeEqual(supplied, expected)) {
    attempts.count += 1;
    loginAttempts.set(key, attempts);
    return json({ error: "كلمة المرور غير صحيحة." }, 401);
  }
  loginAttempts.delete(key);
  const csrf = randomHex(24);
  const expiry = now + 8 * 60 * 60 * 1000;
  const token = await createSession(csrf, expiry, env.SESSION_SECRET);
  return json({ ok: true, csrf, expiresAt: expiry }, 200, {
    "set-cookie": SESSION_COOKIE + "=" + token + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=28800",
  });
}

async function requireAdmin(request, env, mutation = false) {
  const session = await readSession(request, env);
  if (!session) return { error: json({ error: "يلزم تسجيل الدخول." }, 401) };
  if (mutation && !constantTimeEqual(request.headers.get("x-csrf-token") || "", session.csrf)) {
    return { error: json({ error: "رمز حماية الطلب غير صالح." }, 403) };
  }
  return { session };
}

async function adminComments(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth.error) return auth.error;
  const status = new URL(request.url).searchParams.get("status") || "pending";
  if (!["pending", "approved", "rejected"].includes(status)) return json({ error: "حالة غير صالحة." }, 400);
  const rows = await env.DB.prepare(
    "SELECT id, article_path, nickname, body, status, created_at FROM comments WHERE status = ? ORDER BY created_at ASC LIMIT 100",
  ).bind(status).all();
  return json({ comments: rows.results, csrf: auth.session.csrf });
}

async function moderateComment(request, env, id) {
  const auth = await requireAdmin(request, env, true);
  if (auth.error) return auth.error;
  if (!/^[a-f0-9]{32}$/.test(id)) return json({ error: "معرّف غير صالح." }, 400);
  if (request.method === "DELETE") {
    const result = await env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
    return result.meta.changes ? json({ ok: true }) : json({ error: "التعليق غير موجود." }, 404);
  }
  const data = await readJson(request, 1024);
  if (!["approved", "rejected"].includes(data?.status)) return json({ error: "حالة غير صالحة." }, 400);
  const result = await env.DB.prepare(
    "UPDATE comments SET status = ?, moderated_at = ? WHERE id = ?",
  ).bind(data.status, Date.now(), id).run();
  return result.meta.changes ? json({ ok: true }) : json({ error: "التعليق غير موجود." }, 404);
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (request.method === "OPTIONS") return new Response(null, { status: 204 });
  if (path === "/admin") return Response.redirect(new URL("/admin.html", request.url), 302);
  if ((path === "/admin.html" || path === "/admin.js") && env.ASSETS) return env.ASSETS.fetch(request);
  if (path === "/api/health" && request.method === "GET") {
    try {
      const database = await env.DB.prepare("SELECT 1 AS ok").first();
      if (database?.ok !== 1) throw new Error("D1 health check failed");
      return json({ name: "reading-friends-comments", status: "ok", database: "ok", version: "1.0.0" });
    } catch {
      return json({ name: "reading-friends-comments", status: "degraded", database: "unavailable", version: "1.0.0" }, 503);
    }
  }
  if (path === "/api/challenge" && request.method === "GET") return issueChallenge(request, env);
  if (path === "/api/comments" && request.method === "GET") return listComments(request, env);
  if (path === "/api/comments" && request.method === "POST") return submitComment(request, env);
  if (path === "/api/admin/login" && request.method === "POST") return adminLogin(request, env);
  if (path === "/api/admin/comments" && request.method === "GET") return adminComments(request, env);
  const match = path.match(/^\/api\/admin\/comments\/([a-f0-9]{32})$/);
  if (match && (request.method === "PATCH" || request.method === "DELETE")) return moderateComment(request, env, match[1]);
  if (path === "/api/admin/logout" && request.method === "POST") {
    const auth = await requireAdmin(request, env, true);
    if (auth.error) return auth.error;
    return json({ ok: true }, 200, { "set-cookie": SESSION_COOKIE + "=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
  }
  return json({ error: "المسار غير موجود." }, 404);
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    const requestOrigin = request.headers.get("Origin");
    if (requestOrigin && requestOrigin !== new URL(request.url).origin && !cors["access-control-allow-origin"]) {
      return json({ error: "مصدر الطلب غير مسموح." }, 403);
    }
    try {
      return withCors(await handle(request, env), cors);
    } catch {
      return withCors(json({ error: "حدث خطأ داخلي. حاول لاحقًا." }, 500), cors);
    }
  },
};
