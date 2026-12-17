// Integration tests for the Domains API and the inbox/domain relationship.
import { describe, it, expect, beforeEach, vi } from 'vitest';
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

describe('Domain verification', () => {
  it('exposes the required DNS records', async () => {
    const created = await post('/v0/domains', { name: 'dns.example.com' });
    const res = await request(`/v0/domains/${created.body.id}/dns`, { headers });

    expect(res.status).toBe(200);
    const txt = res.body.records.find((r: any) => r.name.startsWith('_mailgent.'));
    expect(txt.content).toMatch(/^mailgent-verify=[0-9a-f]{32}$/);
    expect(res.body.records.some((r: any) => r.content.includes('_spf.mx.cloudflare.net'))).toBe(true);
    expect(res.body.records.some((r: any) => r.name.startsWith('_dmarc.'))).toBe(true);
  });

  it('exposes the DKIM record once the public key is configured', async () => {
    const created = await post('/v0/domains', { name: 'dkim.example.com' });
    const id = created.body.id;
    const publicKey = 'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ==';

    const bad = await request(`/v0/domains/${id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ dkimPublicKey: 'not base64!' }),
    });
    expect(bad.status).toBe(400);

    const patched = await request(`/v0/domains/${id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ dkimPublicKey: publicKey }),
    });
    expect(patched.status).toBe(200);
    expect(patched.body.dkimPublicKey).toBe(publicKey);

    const dns = await request(`/v0/domains/${id}/dns`, { headers });
    const record = dns.body.records.find(
      (r: any) => r.name === 'mailgent._domainkey.dkim.example.com'
    );
    expect(record.content).toBe(`v=DKIM1; k=rsa; p=${publicKey}`);

    // The selector is a deployment setting
    (env as Record<string, unknown>).DKIM_SELECTOR = 'custom';
    const custom = await request(`/v0/domains/${id}/dns`, { headers });
    expect(
      custom.body.records.some(
        (r: any) => r.name === 'custom._domainkey.dkim.example.com'
      )
    ).toBe(true);
  });

  it('verifies the domain when the TXT record is published', async () => {
    const created = await post('/v0/domains', { name: 'owned.com' });
    const dns = await request(`/v0/domains/${created.body.id}/dns`, { headers });
    const token = dns.body.records[0].content;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      const answer = url.includes('type=TXT') ? [{ data: `"${token}"` }] : [];
      return new Response(JSON.stringify({ Answer: answer }), { status: 200 });
    });

    const res = await request(`/v0/domains/${created.body.id}/verify`, { method: 'POST', headers });
    expect(res.status).toBe(200);
    expect(res.body.verified).toBe(true);
    expect(res.body.domain.status).toBe('verified');
  });

  it('verifies when Cloudflare Email Routing MX is present', async () => {
    const created = await post('/v0/domains', { name: 'mx.com' });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      const answer = url.includes('type=MX') ? [{ data: '10 route1.mx.cloudflare.net.' }] : [];
      return new Response(JSON.stringify({ Answer: answer }), { status: 200 });
    });

    const res = await request(`/v0/domains/${created.body.id}/verify`, { method: 'POST', headers });
    expect(res.status).toBe(200);
  });

  it('rejects verification when no record matches', async () => {
    const created = await post('/v0/domains', { name: 'unowned.com' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ Status: 3 }), { status: 200 })
    );

    const res = await request(`/v0/domains/${created.body.id}/verify`, { method: 'POST', headers });
    expect(res.status).toBe(400);
    expect(res.body.verified).toBe(false);
  });
});

describe('Multi-tenancy', () => {
  it('isolates domains between organizations', async () => {
    const orgA = await seedApiKey(env, 'key-a', 'org_a');
    const orgB = await seedApiKey(env, 'key-b', 'org_b');

    const created = await request('/v0/domains', {
      method: 'POST',
      headers: { ...authHeader(orgA.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'tenant-a.com' }),
    });
    expect(created.status).toBe(201);

    // Org A sees it, org B does not
    const listA = await request('/v0/domains', { headers: authHeader(orgA.key) });
    expect(listA.body.count).toBe(1);

    const listB = await request('/v0/domains', { headers: authHeader(orgB.key) });
    expect(listB.body.count).toBe(0);

    // Org B cannot create an inbox on org A's domain
    const inbox = await request('/v0/inboxes', {
      method: 'POST',
      headers: { ...authHeader(orgB.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'x', domain: 'tenant-a.com' }),
    });
    expect(inbox.status).toBe(400);

    // ...but org A can, after verifying it
    await request(`/v0/domains/${created.body.id}`, {
      method: 'PATCH',
      headers: { ...authHeader(orgA.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'verified' }),
    });
    const inboxA = await request('/v0/inboxes', {
      method: 'POST',
      headers: { ...authHeader(orgA.key), 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'x', domain: 'tenant-a.com' }),
    });
    expect(inboxA.status).toBe(201);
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
