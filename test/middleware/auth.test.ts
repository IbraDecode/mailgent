// Unit tests for the auth middleware helpers.
import { describe, it, expect, beforeEach } from 'vitest';
import { Hono } from 'hono';
import {
  authMiddleware,
  optionalAuthMiddleware,
  getIdentity,
  getApiKey,
  hashApiKey,
} from '../../src/middleware/auth';
import { createTestEnv, seedApiKey, type TestEnv } from '../helpers/env';

let env: TestEnv;

beforeEach(async () => {
  env = await createTestEnv();
});

function appWith(middleware: ReturnType<typeof authMiddleware> | ReturnType<typeof optionalAuthMiddleware>) {
  const app = new Hono<{ Bindings: TestEnv }>();
  app.use('*', middleware);
  app.all('/', (c) =>
    c.json({
      identity: getIdentity(c),
      keyId: getApiKey(c)?.id ?? null,
    })
  );
  return app;
}

async function call(
  app: Hono<{ Bindings: TestEnv }>,
  authorization?: string
) {
  const headers = authorization ? { Authorization: authorization } : {};
  const res = await app.fetch(new Request('http://localhost/', { headers }), env);
  return { status: res.status, body: await res.json<any>() };
}

describe('hashApiKey', () => {
  it('is a stable 64-char hex digest', async () => {
    const a = await hashApiKey('mg_key');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashApiKey('mg_key')).toBe(a);
    expect(await hashApiKey('other')).not.toBe(a);
  });
});

describe('authMiddleware', () => {
  it('rejects a missing, empty or invalid key', async () => {
    const app = appWith(authMiddleware());
    expect((await call(app)).status).toBe(401);
    expect((await call(app, 'Bearer ')).status).toBe(401);
    expect((await call(app, 'Bearer wrong')).status).toBe(401);
  });

  it('accepts a valid key and exposes the identity', async () => {
    const { key, id } = await seedApiKey(env);
    const app = appWith(authMiddleware());

    const res = await call(app, `Bearer ${key}`);
    expect(res.status).toBe(200);
    expect(res.body.keyId).toBe(id);
    expect(res.body.identity.apiKeyId).toBe(id);
  });

  it('rejects an expired key', async () => {
    const { key } = await seedApiKey(env);
    await env.DB._client.execute('UPDATE api_keys SET expires_at = ?', [Date.now() - 1000]);
    const app = appWith(authMiddleware());

    const res = await call(app, `Bearer ${key}`);
    expect(res.status).toBe(401);
  });

  it('accepts a key that has not expired yet', async () => {
    const { key } = await seedApiKey(env);
    await env.DB._client.execute('UPDATE api_keys SET expires_at = ?', [Date.now() + 60_000]);
    const app = appWith(authMiddleware());

    expect((await call(app, `Bearer ${key}`)).status).toBe(200);
  });

  it('enforces read-only scopes', async () => {
    const { key } = await seedApiKey(env);
    await env.DB._client.execute(`UPDATE api_keys SET scopes = '["read"]'`);
    const app = appWith(authMiddleware());

    expect((await call(app, `Bearer ${key}`)).status).toBe(200);

    const write = await app.fetch(
      new Request('http://localhost/', { method: 'POST', headers: { Authorization: `Bearer ${key}` } }),
      env
    );
    expect(write.status).toBe(403);
  });
});

describe('optionalAuthMiddleware', () => {
  it('passes through without a key', async () => {
    const app = appWith(optionalAuthMiddleware());
    const res = await call(app);
    expect(res.status).toBe(200);
    expect(res.body.identity).toBeNull();
  });

  it('passes through an invalid key without identity', async () => {
    const app = appWith(optionalAuthMiddleware());
    const res = await call(app, 'Bearer wrong');
    expect(res.status).toBe(200);
    expect(res.body.identity).toBeNull();
  });

  it('sets the identity for a valid key', async () => {
    const { key, id } = await seedApiKey(env);
    const app = appWith(optionalAuthMiddleware());

    const res = await call(app, `Bearer ${key}`);
    expect(res.body.keyId).toBe(id);
    expect(res.body.identity.organizationId).toBe('default');
  });
});
