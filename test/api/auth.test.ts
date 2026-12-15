// API key bootstrap: the first key is created without authentication, every
// later key requires an existing one.
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { createTestEnv, seedApiKey, authHeader } from '../helpers/env';

type TestEnv = import('../helpers/env').TestEnv;

async function request(env: TestEnv, path: string, init: RequestInit = {}) {
  const res = await app.fetch(new Request(`http://localhost${path}`, init), env as never);
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

const createKey = (headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify({ name: 'new-key' }),
});

describe('API key bootstrap', () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = await createTestEnv();
  });

  it('creates the first key without authentication', async () => {
    const res = await request(env, '/v0/auth/api-keys', createKey());

    expect(res.status).toBe(201);
    expect(res.body.key).toMatch(/^mg_[0-9a-f]{64}$/);
  });

  it('rejects unauthenticated key creation once a key exists', async () => {
    await seedApiKey(env);

    const res = await request(env, '/v0/auth/api-keys', createKey());

    expect(res.status).toBe(401);
  });

  it('lets an authenticated caller create another key', async () => {
    const { key } = await seedApiKey(env);

    const res = await request(env, '/v0/auth/api-keys', createKey(authHeader(key)));

    expect(res.status).toBe(201);
  });
});
