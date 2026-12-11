// Integration tests for the Domains API and the inbox/domain relationship.
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { createTestEnv, seedApiKey, authHeader, type TestEnv } from '../helpers/env';

let env: TestEnv;
let headers: Record<string, string>;

beforeEach(async () => {
  env = await createTestEnv();
  const { key } = await seedApiKey(env);
  headers = { ...authHeader(key), 'Content-Type': 'application/json' };
});

async function request(path: string, init: RequestInit = {}) {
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

const post = (path: string, body: unknown) =>
  request(path, { method: 'POST', headers, body: JSON.stringify(body) });

describe('Domains API', () => {
  it('requires authentication', async () => {
    const res = await request('/v0/domains');
    expect(res.status).toBe(401);
  });

  it('creates a domain in pending state', async () => {
    const res = await post('/v0/domains', { name: 'Example.COM.' });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe('example.com');
    expect(res.body.status).toBe('pending');
  });

  it('rejects invalid and duplicate domain names', async () => {
    expect((await post('/v0/domains', { name: 'not a domain' })).status).toBe(400);
    expect((await post('/v0/domains', {})).status).toBe(400);
    expect((await post('/v0/domains', { name: 'dup.com' })).status).toBe(201);
    const dup = await post('/v0/domains', { name: 'dup.com' });
    expect(dup.status).toBe(400);
  });

  it('gets, lists, verifies and deletes a domain', async () => {
    const created = await post('/v0/domains', { name: 'mail.example.com' });
    const id = created.body.id;

    expect((await request(`/v0/domains/${id}`, { headers })).body.name).toBe('mail.example.com');
    expect((await request('/v0/domains', { headers })).body.count).toBe(1);

    const verified = await request(`/v0/domains/${id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'verified' }),
    });
    expect(verified.body.status).toBe('verified');
    expect(verified.body.verifiedAt).toBeTruthy();

    const bad = await request(`/v0/domains/${id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'nope' }),
    });
    expect(bad.status).toBe(400);

    const del = await request(`/v0/domains/${id}`, { method: 'DELETE', headers });
    expect(del.body.success).toBe(true);
    expect((await request(`/v0/domains/${id}`, { headers })).status).toBe(404);
  });

  it('refuses to delete a domain that inboxes still use', async () => {
    const created = await post('/v0/domains', { name: 'inuse.com' });
    await request(`/v0/domains/${created.body.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'verified' }),
    });
    await post('/v0/inboxes', { username: 'user', domain: 'inuse.com' });

    const del = await request(`/v0/domains/${created.body.id}`, { method: 'DELETE', headers });
    expect(del.status).toBe(409);
  });
});

describe('Inboxes with domains', () => {
  it('rejects an inbox on an unregistered domain', async () => {
    const res = await post('/v0/inboxes', { username: 'a', domain: 'unknown.com' });
    expect(res.status).toBe(400);
  });

  it('rejects an inbox on a pending domain', async () => {
    await post('/v0/domains', { name: 'pending.com' });
    const res = await post('/v0/inboxes', { username: 'a', domain: 'pending.com' });
    expect(res.status).toBe(400);
  });

  it('allows an inbox on a verified domain', async () => {
    const domain = await post('/v0/domains', { name: 'ok.com' });
    await request(`/v0/domains/${domain.body.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ status: 'verified' }),
    });
    const res = await post('/v0/inboxes', { username: 'a', domain: 'ok.com' });
    expect(res.status).toBe(201);
    expect(res.body.email).toBe('a@ok.com');
  });
});
