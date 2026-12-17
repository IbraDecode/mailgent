// Tests for the per-key rate limit middleware.
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { createTestEnv, seedApiKey, authHeader, type TestEnv } from '../helpers/env';

let env: TestEnv;

beforeEach(async () => {
  env = await createTestEnv();
});

async function hit(headers: Record<string, string>) {
  const res = await app.fetch(new Request('http://localhost/v0/auth/me', { headers }), env as never);
  return { status: res.status, retryAfter: res.headers.get('Retry-After'), body: await res.json<any>() };
}

describe('Rate limiting', () => {
  it('returns 429 once the per-minute limit is exceeded', async () => {
    env.RATE_LIMIT_PER_MINUTE = '2';
    const { key } = await seedApiKey(env);
    const headers = authHeader(key);

    expect((await hit(headers)).status).toBe(200);
    expect((await hit(headers)).status).toBe(200);

    const limited = await hit(headers);
    expect(limited.status).toBe(429);
    expect(limited.body.name).toBe('RateLimitError');
    expect(Number(limited.retryAfter)).toBeGreaterThan(0);

    // The counter row exists for this window
    const row = await env.DB._client.execute('SELECT count FROM rate_limits');
    expect(Number(row.rows[0].count)).toBe(3);
  });

  it('keeps separate buckets per API key', async () => {
    env.RATE_LIMIT_PER_MINUTE = '1';
    const a = await seedApiKey(env, 'a');
    const b = await seedApiKey(env, 'b');

    expect((await hit(authHeader(a.key))).status).toBe(200);
    expect((await hit(authHeader(a.key))).status).toBe(429);
    // A different key has its own window
    expect((await hit(authHeader(b.key))).status).toBe(200);
  });

  it('does not count unauthenticated requests', async () => {
    env.RATE_LIMIT_PER_MINUTE = '1';
    expect((await hit({})).status).toBe(401);
    expect((await hit({})).status).toBe(401);
    const rows = await env.DB._client.execute('SELECT COUNT(*) AS n FROM rate_limits');
    expect(Number(rows.rows[0].n)).toBe(0);
  });
});
