// ============================================================================
// Rate Limit Middleware
// Fixed-window counter per API key, stored in D1.
// ============================================================================

import type { Context, Next } from 'hono';
import type { Env } from '../types';
import { hashApiKey } from './auth';

const WINDOW_MS = 60_000;
const DEFAULT_LIMIT = 120;
const RETENTION_MS = 60 * 60 * 1000;

export async function rateLimitMiddleware(
  c: Context<{ Bindings: Env }>,
  next: Next
): Promise<Response | void> {
  const authHeader = c.req.header('Authorization');
  if (!authHeader) {
    // Unauthenticated requests are rejected by the route's auth middleware
    await next();
    return;
  }

  const apiKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : authHeader;
  if (!apiKey) {
    await next();
    return;
  }

  const limit = Number(c.env.RATE_LIMIT_PER_MINUTE ?? DEFAULT_LIMIT) || DEFAULT_LIMIT;
  const keyHash = await hashApiKey(apiKey);
  const windowStart = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;

  const row = await c.env.DB.prepare(`
    INSERT INTO rate_limits (key_hash, window_start, count)
    VALUES (?, ?, 1)
    ON CONFLICT(key_hash, window_start) DO UPDATE SET count = count + 1
    RETURNING count
  `)
    .bind(keyHash, windowStart)
    .first<{ count: number }>();

  const count = Number(row?.count ?? 1);

  // First hit of a window: prune expired counters
  if (count === 1) {
    await c.env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?')
      .bind(Date.now() - RETENTION_MS)
      .run();
  }

  if (count > limit) {
    const retryAfter = Math.ceil((windowStart + WINDOW_MS - Date.now()) / 1000);
    return c.json(
      { name: 'RateLimitError', message: `Too many requests (limit ${limit}/min)` },
      429,
      { 'Retry-After': String(retryAfter) }
    );
  }

  await next();
}
