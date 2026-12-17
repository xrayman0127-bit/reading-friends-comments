import type { RateLimit } from '@cloudflare/workers-types';
import { json } from './http.ts';

/**
 * Edge-local rate limiting (see docs/cloudflare-assumptions.md §5).
 *
 * Cloudflare's CF-Connecting-IP header identifies the client at the Worker
 * edge. Hash it before using it as a Rate Limit key so the raw IP is never
 * sent to or retained by the Rate Limit service. The route scope prevents
 * unrelated endpoints from consuming one another's allowance.
 *
 * The binding is per-Cloudflare-location and eventually consistent; it is a
 * mitigation, not a security boundary. If the binding or trusted client IP is
 * unavailable (tests/local requests), skip the check rather than falling
 * back to a shared route-wide key that could throttle every visitor.
 */
export async function applyRateLimit(
  request: Request,
  limiter: RateLimit | undefined,
  scope: string,
): Promise<Response | null> {
  if (!limiter) return null;

  const clientIp = request.headers.get('CF-Connecting-IP');
  if (!clientIp || clientIp.length > 64) return null;

  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientIp));
  const fingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const { success } = await limiter.limit({ key: `rf:${scope}:${fingerprint}` });
  return success ? null : json({ error: 'rate limit exceeded' }, 429);
}
