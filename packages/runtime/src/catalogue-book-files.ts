import { AwsClient } from 'aws4fetch';
import type { Env } from './env.ts';
import { json } from './http.ts';
import { requireCatalogueAdmin } from './catalogue-admin-auth.ts';
import { constantTimeEqual, sha256, bytesToBase64Url } from '@staticlayer/protocol';

type FileKind = 'cover' | 'pdf';

function b2Client(env: Env): { client: AwsClient; objectUrl: (key: string) => string } | null {
  if (!env.B2_ENDPOINT || !env.B2_BUCKET_NAME || !env.B2_REGION || !env.B2_KEY_ID || !env.B2_APPLICATION_KEY) return null;
  let endpoint: URL;
  try {
    endpoint = new URL(env.B2_ENDPOINT);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return null;
  } catch { return null; }
  const base = endpoint.toString().replace(/\/$/, '');
  return {
    client: new AwsClient({
      accessKeyId: env.B2_KEY_ID,
      secretAccessKey: env.B2_APPLICATION_KEY,
      service: 's3',
      region: env.B2_REGION,
      retries: 2,
    }),
    objectUrl: (key: string) => `${base}/${encodeURIComponent(env.B2_BUCKET_NAME!)}/${key.split('/').map(encodeURIComponent).join('/')}`,
  };
}

async function signedB2Fetch(env: Env, url: string, init: RequestInit): Promise<Response> {
  const storage = b2Client(env);
  if (!storage) throw new Error('B2 storage is not configured');
  const signed = await storage.client.sign(url, init);
  return env.B2_S3 ? env.B2_S3.fetch(signed) : fetch(signed);
}

async function putPrivateObject(env: Env, key: string, bytes: ArrayBuffer, type: string, metadata: Record<string, string>): Promise<void> {
  const storage = b2Client(env);
  if (!storage) throw new Error('B2 storage is not configured');
  const headers = new Headers({ 'content-type': type, 'cache-control': 'private, no-store' });
  for (const [name, value] of Object.entries(metadata)) headers.set(`x-amz-meta-${name.toLowerCase()}`, value);
  const response = await signedB2Fetch(env, storage.objectUrl(key), { method: 'PUT', headers, body: bytes });
  if (!response.ok) throw new Error(`B2 upload failed: ${response.status}`);
}

async function getPrivateObject(env: Env, key: string): Promise<Response | null> {
  const storage = b2Client(env);
  if (!storage) return null;
  const response = await signedB2Fetch(env, storage.objectUrl(key), { method: 'GET' });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`B2 download failed: ${response.status}`);
  return response;
}

async function deletePrivateObject(env: Env, key: string): Promise<void> {
  const storage = b2Client(env);
  if (!storage) throw new Error('B2 storage is not configured');
  const response = await signedB2Fetch(env, storage.objectUrl(key), { method: 'DELETE' });
  if (!response.ok && response.status !== 404) throw new Error(`B2 delete failed: ${response.status}`);
}
const LIMITS: Record<FileKind, number> = { cover: 4 * 1024 * 1024, pdf: 25 * 1024 * 1024 };
const TYPES: Record<FileKind, string[]> = {
  cover: ['image/jpeg', 'image/png', 'image/webp'],
  pdf: ['application/pdf'],
};
const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf',
};

function csrfValid(request: Request, token: string): boolean {
  const supplied = request.headers.get('x-csrf-token');
  if (!supplied || supplied.length > 128) return false;
  return constantTimeEqual(new TextEncoder().encode(supplied), new TextEncoder().encode(token));
}

function matchesSignature(kind: FileKind, type: string, bytes: Uint8Array): boolean {
  if (kind === 'pdf') return bytes.length >= 5 && new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-';
  if (type === 'image/png') return bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v, i) => bytes[i] === v);
  if (type === 'image/jpeg') return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (type === 'image/webp') return bytes.length >= 12 && new TextDecoder().decode(bytes.subarray(0,4)) === 'RIFF' && new TextDecoder().decode(bytes.subarray(8,12)) === 'WEBP';
  return false;
}

async function audit(env: Env, actor: string, action: string, bookId: string) {
  await env.DB.prepare(
    "INSERT INTO rf_admin_audit (event_id, actor_admin_id, action, target_type, target_id, outcome, created_at) VALUES (?, ?, ?, 'book_file', ?, 'success', ?)",
  ).bind(crypto.randomUUID(), actor, action, bookId, Math.floor(Date.now() / 1000)).run();
}

/** Upload raw bytes to a private Backblaze B2 bucket through its S3-compatible API. */
export async function handleBookFileUpload(request: Request, env: Env, bookId: string, kind: string): Promise<Response> {
  const auth = await requireCatalogueAdmin(request, env);
  if (!auth.ok) return auth.response;
  if (!csrfValid(request, auth.auth.csrf)) return json({ error: 'invalid csrf token' }, 403);
  if (kind !== 'cover' && kind !== 'pdf') return json({ error: 'invalid file kind' }, 400);
  const fileKind = kind as FileKind;
  if (!b2Client(env)) return json({ error: 'private file storage is not configured' }, 503);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(bookId)) return json({ error: 'invalid book id' }, 400);

  const type = (request.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!TYPES[fileKind].includes(type)) return json({ error: 'unsupported file type' }, 415);
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > LIMITS[fileKind])) {
    return json({ error: 'file too large' }, 413);
  }
  if (!request.body) return json({ error: 'empty file' }, 400);
  let bytes: ArrayBuffer;
  try { bytes = await request.arrayBuffer(); } catch { return json({ error: 'invalid file body' }, 400); }
  if (bytes.byteLength === 0) return json({ error: 'empty file' }, 400);
  if (bytes.byteLength > LIMITS[fileKind]) return json({ error: 'file too large' }, 413);
  const data = new Uint8Array(bytes);
  if (!matchesSignature(fileKind, type, data)) return json({ error: 'file signature does not match content type' }, 415);

  const book = await env.DB.prepare('SELECT status, created_by, cover_object_key, pdf_object_key FROM rf_books WHERE book_id = ?')
    .bind(bookId).first<{ status: string; created_by: string; cover_object_key: string | null; pdf_object_key: string | null }>();
  if (!book) return json({ error: 'book not found' }, 404);
  const manager = auth.auth.admin.role === 'owner' || auth.auth.admin.role === 'catalog_admin';
  if (book.status === 'archived' || (!manager && (book.created_by !== auth.auth.admin.admin_id || book.status !== 'draft'))) {
    return json({ error: 'book cannot be modified by this administrator' }, 403);
  }

  const digest = bytesToBase64Url(await sha256(data));
  const key = `reading-friends/books/${bookId}/${crypto.randomUUID()}.${EXTENSIONS[type]}`;
  try {
    await putPrivateObject(env, key, bytes, type, { sha256: digest, bookid: bookId, kind: fileKind });
  } catch {
    return json({ error: 'private storage upload failed' }, 502);
  }

  const column = fileKind === 'cover' ? 'cover_object_key' : 'pdf_object_key';
  const now = Math.floor(Date.now() / 1000);
  try {
    if (fileKind === 'pdf') {
      await env.DB.prepare(`UPDATE rf_books SET ${column} = ?, pdf_size_bytes = ?, pdf_sha256 = ?, updated_by = ?, updated_at = ? WHERE book_id = ?`)
        .bind(key, bytes.byteLength, digest, auth.auth.admin.admin_id, now, bookId).run();
    } else {
      await env.DB.prepare(`UPDATE rf_books SET ${column} = ?, updated_by = ?, updated_at = ? WHERE book_id = ?`)
        .bind(key, auth.auth.admin.admin_id, now, bookId).run();
    }
  } catch {
    await deletePrivateObject(env, key);
    return json({ error: 'file metadata could not be saved' }, 500);
  }
  const previous = fileKind === 'cover' ? book.cover_object_key : book.pdf_object_key;
  if (previous && previous !== key) {
    try { await deletePrivateObject(env, previous); } catch { /* stale private object is harmless; cleanup can retry */ }
  }
  await audit(env, auth.auth.admin.admin_id, `book.${fileKind}.upload`, bookId);
  return json({ ok: true, kind: fileKind, sizeBytes: bytes.byteLength, sha256: digest });
}

/** Stream private files only through the Worker; never reveal object keys or bucket URLs. */
export async function handlePublicBookFile(_request: Request, env: Env, bookId: string, kind: string): Promise<Response> {
  if ((kind !== 'cover' && kind !== 'pdf') || !/^[A-Za-z0-9_-]{8,64}$/.test(bookId)) return json({ error: 'not found' }, 404);
  if (!b2Client(env)) return json({ error: 'not found' }, 404);
  const column = kind === 'cover' ? 'cover_object_key' : 'pdf_object_key';
  const row = await env.DB.prepare(`SELECT ${column} AS object_key FROM rf_books WHERE book_id = ? AND status = 'published'`)
    .bind(bookId).first<{ object_key: string | null }>();
  if (!row?.object_key) return json({ error: 'not found' }, 404);
  let object: Response | null;
  try { object = await getPrivateObject(env, row.object_key); } catch { return json({ error: 'private file storage unavailable' }, 502); }
  if (!object?.body) return json({ error: 'not found' }, 404);
  const headers = new Headers();
  const storedType = object.headers.get('content-type') ?? 'application/octet-stream';
  headers.set('content-type', kind === 'cover' ? storedType : 'application/pdf');
  headers.set('cache-control', 'private, no-store');
  headers.set('x-content-type-options', 'nosniff');
  if (kind === 'pdf') headers.set('content-disposition', 'attachment; filename="book.pdf"');
  const size = object.headers.get('content-length');
  if (size) headers.set('content-length', size);
  return new Response(object.body, { status: 200, headers });
}
