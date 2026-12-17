// Cross-organization boundaries of the tenancy work: domain lookups by id, the
// globally unique domain name, the organization an auto-provisioned inbox
// joins, and the events that leave for another tenant's webhook.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import app from '../../src/index';
import emailInboundHandler from '../../src/handlers/email-inbound';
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

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

let env: TestEnv;
let headersA: Record<string, string>;
let headersB: Record<string, string>;

beforeEach(async () => {
  env = await createTestEnv();
  const orgA = await seedApiKey(env, 'org-a-key', 'org_a');
  const orgB = await seedApiKey(env, 'org-b-key', 'org_b');
  headersA = { ...authHeader(orgA.key), 'Content-Type': 'application/json' };
  headersB = { ...authHeader(orgB.key), 'Content-Type': 'application/json' };
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createDomainFor(headers: Record<string, string>, name: string) {
  const res = await request(env, '/v0/domains', { ...json({ name }), headers });
  expect(res.status).toBe(201);
  return res.body;
}

describe('Domain isolation by id', () => {
  it('hides another organization domain on get, patch, dns, verify and delete', async () => {
    const domain = await createDomainFor(headersA, 'tenant-a.com');

    const foreignRoutes: [string, string, unknown][] = [
      ['GET', `/v0/domains/${domain.id}`, undefined],
      ['PATCH', `/v0/domains/${domain.id}`, { status: 'verified' }],
      ['GET', `/v0/domains/${domain.id}/dns`, undefined],
      ['POST', `/v0/domains/${domain.id}/verify`, undefined],
      ['DELETE', `/v0/domains/${domain.id}`, undefined],
    ];

    for (const [method, path, body] of foreignRoutes) {
      const res = await request(env, path, {
        method,
        headers: headersB,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    // The owner still reads it, and it stayed pending.
    const owner = await request(env, `/v0/domains/${domain.id}`, { headers: headersA });
    expect(owner.status).toBe(200);
    expect(owner.body.status).toBe('pending');
  });
});

describe('Domain name uniqueness', () => {
  it('rejects a domain name another organization already owns', async () => {
    const created = await createDomainFor(headersA, 'shared.com');
    expect(created.name).toBe('shared.com');

    // Domain names are globally unique, so a second registration is a clean
    // 400 instead of a crash on the unique constraint.
    const duplicate = await request(env, '/v0/domains', {
      ...json({ name: 'shared.com' }),
      headers: headersB,
    });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.message).toBe('Domain already exists');
  });
});

describe('Auto-provisioned inboxes', () => {
  it('joins the organization that owns the domain', async () => {
    const domain = await createDomainFor(headersA, 'tenant-a.com');
    await request(env, `/v0/domains/${domain.id}`, {
      method: 'PATCH',
      headers: headersA,
      body: JSON.stringify({ status: 'verified' }),
    });

    const raw = [
      'From: Sender <sender@example.org>',
      'To: fresh@tenant-a.com',
      'Subject: Hello',
      'Message-ID: <fresh-1@tenant-a.com>',
      'Content-Type: text/plain; charset="UTF-8"',
      '',
      'hi there',
    ].join('\r\n');

    const inbound = new Hono<{ Bindings: TestEnv }>();
    inbound.post('/inbound', emailInboundHandler);
    const res = await inbound.fetch(
      new Request('http://localhost/inbound', { method: 'POST', body: raw }),
      env
    );
    expect(res.status).toBe(200);

    // The inbox lands with the domain's tenant, not with the default one.
    const listA = await request(env, '/v0/inboxes', { headers: headersA });
    expect(listA.body.data.some((i: any) => i.email === 'fresh@tenant-a.com')).toBe(true);

    const listB = await request(env, '/v0/inboxes', { headers: headersB });
    expect(listB.body.data.some((i: any) => i.email === 'fresh@tenant-a.com')).toBe(false);
  });
});

describe('Event delivery across organizations', () => {
  it('does not queue one organization events to another organization webhook', async () => {
    // Both tenants register an unscoped webhook for the same event type.
    const hookA = await request(env, '/v0/webhooks', {
      ...json({ url: 'https://hook.a.example/sent', eventTypes: ['message.sent'] }),
      headers: headersA,
    });
    const hookB = await request(env, '/v0/webhooks', {
      ...json({ url: 'https://hook.b.example/sent', eventTypes: ['message.sent'] }),
      headers: headersB,
    });
    expect(hookA.status).toBe(201);
    expect(hookB.status).toBe(201);

    // Organization A sends a message from its own inbox.
    const inbox = await request(env, '/v0/inboxes', { ...json({ username: 'alice' }), headers: headersA });
    expect(inbox.status).toBe(201);

    const queued: Array<{ webhookId: string }> = [];
    (env as Record<string, unknown>).WEBHOOK_QUEUE = {
      send: async (message: unknown) => {
        queued.push(message as { webhookId: string });
      },
    };
    (env as Record<string, unknown>).SEND_EMAIL = {
      send: vi.fn().mockResolvedValue({ messageId: 'cf-1' }),
    };

    const sent = await request(env, `/v0/inboxes/${inbox.body.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers: headersA,
    });
    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(true);

    expect(queued).toHaveLength(1);
    expect(queued[0].webhookId).toBe(hookA.body.id);
  });
});
