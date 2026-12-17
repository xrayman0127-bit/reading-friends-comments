import { describe, expect, it } from 'vitest';
import type { RateLimit } from '@cloudflare/workers-types';
import { applyRateLimit } from '../../packages/runtime/src/ratelimit.ts';

describe('client-scoped rate limiting', () => {
  it('uses a stable, hashed client fingerprint and keeps route scopes separate', async () => {
    const keys: string[] = [];
    const limiter = {
      limit: async ({ key }: { key: string }) => { keys.push(key); return { success: true }; },
    } as unknown as RateLimit;

    const request = (ip: string) => new Request('https://worker.test/', {
      headers: { 'CF-Connecting-IP': ip },
    });

    expect(await applyRateLimit(request('203.0.113.10'), limiter, 'admin-login')).toBeNull();
    expect(await applyRateLimit(request('203.0.113.10'), limiter, 'admin-login')).toBeNull();
    expect(await applyRateLimit(request('203.0.113.11'), limiter, 'admin-login')).toBeNull();
    expect(await applyRateLimit(request('203.0.113.10'), limiter, 'owner-bootstrap')).toBeNull();

    expect(keys).toHaveLength(4);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).not.toBe(keys[2]);
    expect(keys[0]).not.toBe(keys[3]);
    expect(keys.every((key) => !key.includes('203.0.113.10'))).toBe(true);
    expect(keys.every((key) => key.startsWith('rf:'))).toBe(true);
  });

  it('does not apply a shared global bucket when the trusted edge IP is absent', async () => {
    let calls = 0;
    const limiter = {
      limit: async () => { calls += 1; return { success: false }; },
    } as unknown as RateLimit;

    const response = await applyRateLimit(new Request('https://worker.test/'), limiter, 'admin-login');
    expect(response).toBeNull();
    expect(calls).toBe(0);
  });

  it('returns 429 when the client-specific bucket is exhausted', async () => {
    const limiter = {
      limit: async () => ({ success: false }),
    } as unknown as RateLimit;
    const response = await applyRateLimit(new Request('https://worker.test/', {
      headers: { 'CF-Connecting-IP': '203.0.113.20' },
    }), limiter, 'admin-login');

    expect(response?.status).toBe(429);
  });
});
