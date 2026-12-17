import { afterEach, describe, expect, it } from 'vitest';
import type { Miniflare } from 'miniflare';
import { spawnWorker } from './worker.ts';

describe('Reading Friends catalogue admin static dashboard', () => {
  let mf: Miniflare | undefined;
  afterEach(async () => { await mf?.dispose(); mf = undefined; });

  it('serves the Arabic admin dashboard and its script with restrictive headers', async () => {
    mf = await spawnWorker();
    const page = await mf.dispatchFetch('https://staticlayer.test/rf-admin.html');
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const html = await page.text();
    expect(html).toContain('إدارة مكتبة أصدقاء القراءة');
    expect(html).toContain('/rf-admin.js');

    const script = await mf.dispatchFetch('https://staticlayer.test/rf-admin.js');
    expect(script.status).toBe(200);
    expect(script.headers.get('cache-control')).toBe('no-store');
    const js = await script.text();
    expect(js).toContain('/api/rf/admin/login');
    expect(js).toContain('/api/rf/admin/books');
    expect(js).toContain('/api/rf/admin/admins');
  });
});
