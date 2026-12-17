// `domain.verified` events: both ways a domain becomes verified - the DNS
// check and an operator setting the status - queue the event for the webhooks
// that subscribed to it, and only on the transition into `verified`.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import app from '../../src/index';
import { processQueueMessage } from '../../src/handlers/webhook-queue';
import { createTestEnv, seedApiKey, authHeader } from '../helpers/env';
import { verifySignature } from '../../src/lib/signature';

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

interface QueuedEvent {
  webhookId: string;
  payload: {
    type: string;
    eventType: string;
    eventId: string;
    domain?: {
      domain: string;
      domainId: string;
      status: string;
      verifiedAt: number;
      method: string;
    };
  };
}

let env: TestEnv;
let headers: Record<string, string>;
// What the queue binding was asked to deliver, in order.
let queued: QueuedEvent[];
let hookCounter = 0;

beforeEach(async () => {
  env = await createTestEnv();
  const { key } = await seedApiKey(env);
  headers = { ...authHeader(key), 'Content-Type': 'application/json' };
  queued = [];
  (env as Record<string, unknown>).WEBHOOK_QUEUE = {
    send: async (message: unknown) => {
      queued.push(message as QueuedEvent);
    },
  };
  hookCounter = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createDomain(name: string) {
  const res = await request(env, '/v0/domains', { ...json({ name }), headers });
  expect(res.status).toBe(201);
  return res.body;
}

async function setStatus(id: string, status: string) {
  return request(env, `/v0/domains/${id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status }),
  });
}

async function createInbox(username: string, domain: string) {
  const res = await request(env, '/v0/inboxes', { ...json({ username, domain }), headers });
  expect(res.status).toBe(201);
  return res.body;
}

async function registerWebhook(eventTypes: string[], inboxIds?: string[]) {
  hookCounter += 1;
  const res = await request(env, '/v0/webhooks', {
    ...json({ url: `https://hook.example.org/d${hookCounter}`, eventTypes, inboxIds }),
    headers,
  });
  expect(res.status).toBe(201);
  return res.body;
}

// Answer the DoH lookups of checkDomainDns: the ownership TXT record, the
// Cloudflare Email Routing MX, or nothing at all.
function mockDns({ token, mx }: { token?: string; mx?: boolean } = {}) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
    const url = String(input);
    const answer = url.includes('type=TXT')
      ? token
        ? [{ data: `"mailgent-verify=${token}"` }]
        : []
      : url.includes('type=MX')
        ? mx
          ? [{ data: '10 route1.mx.cloudflare.net.' }]
          : []
        : [];
    return new Response(JSON.stringify({ Answer: answer }), { status: 200 });
  });
}

describe('domain.verified webhooks', () => {
  it('queues the event when PATCH marks the domain verified', async () => {
    const webhook = await registerWebhook(['domain.verified']);
    const domain = await createDomain('patch.example.com');

    const res = await setStatus(domain.id, 'verified');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('verified');

    expect(queued).toHaveLength(1);
    expect(queued[0].webhookId).toBe(webhook.id);
    expect(queued[0].payload.type).toBe('event');
    expect(queued[0].payload.eventType).toBe('domain.verified');
    expect(queued[0].payload.eventId).toMatch(/^evt_/);
    expect(queued[0].payload.domain).toMatchObject({
      domain: 'patch.example.com',
      domainId: domain.id,
      status: 'verified',
      method: 'manual',
    });
    expect(queued[0].payload.domain!.verifiedAt).toBeGreaterThan(0);
  });

  it('stays quiet unless the status actually transitions', async () => {
    await registerWebhook(['domain.verified']);
    const domain = await createDomain('once.example.com');

    await setStatus(domain.id, 'verified');
    expect(queued).toHaveLength(1);

    // Re-patching the same status and touching the DKIM key are not events.
    expect((await setStatus(domain.id, 'verified')).status).toBe(200);
    const dkim = await request(env, `/v0/domains/${domain.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ dkimPublicKey: 'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQ==' }),
    });
    expect(dkim.status).toBe(200);
    expect(queued).toHaveLength(1);

    // Leaving and coming back is a new transition, so a new event.
    expect((await setStatus(domain.id, 'pending')).status).toBe(200);
    expect(queued).toHaveLength(1);
    await setStatus(domain.id, 'verified');
    expect(queued).toHaveLength(2);
    expect(queued[1].payload.domain?.domain).toBe('once.example.com');
  });

  it('queues the event when the ownership TXT record passes the check', async () => {
    const webhook = await registerWebhook(['domain.verified']);
    const domain = await createDomain('txt.example.com');
    const dns = await request(env, `/v0/domains/${domain.id}/dns`, { headers });
    const token = String(dns.body.records[0].content).replace('mailgent-verify=', '');

    mockDns({ token });
    const res = await request(env, `/v0/domains/${domain.id}/verify`, {
      method: 'POST',
      headers,
    });

    expect(res.status).toBe(200);
    expect(res.body.verified).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0].webhookId).toBe(webhook.id);
    expect(queued[0].payload.domain).toMatchObject({
      domain: 'txt.example.com',
      domainId: domain.id,
      method: 'txt',
    });
  });

  it('reports the Cloudflare MX route as the verification method', async () => {
    await registerWebhook(['domain.verified']);
    const domain = await createDomain('mx.example.com');

    mockDns({ mx: true });
    const res = await request(env, `/v0/domains/${domain.id}/verify`, {
      method: 'POST',
      headers,
    });

    expect(res.status).toBe(200);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.domain?.method).toBe('mx');
  });

  it('queues nothing when the DNS check fails', async () => {
    await registerWebhook(['domain.verified']);
    const domain = await createDomain('unowned.example.com');

    mockDns();
    const res = await request(env, `/v0/domains/${domain.id}/verify`, {
      method: 'POST',
      headers,
    });

    expect(res.status).toBe(400);
    expect(res.body.verified).toBe(false);
    expect(queued).toHaveLength(0);
  });

  it('ignores webhooks that did not subscribe to the event', async () => {
    await registerWebhook(['message.received']);
    const domain = await createDomain('quiet.example.com');

    await setStatus(domain.id, 'verified');
    expect(queued).toHaveLength(0);
  });

  it('reaches only webhooks scoped to an inbox on that domain', async () => {
    const domainA = await createDomain('alpha.example.com');
    await setStatus(domainA.id, 'verified');
    const inboxA = await createInbox('a', 'alpha.example.com');

    const domainB = await createDomain('beta.example.com');
    await setStatus(domainB.id, 'verified');
    const inboxB = await createInbox('b', 'beta.example.com');

    const hookA = await registerWebhook(['domain.verified'], [inboxA.id]);
    const hookB = await registerWebhook(['domain.verified'], [inboxB.id]);

    // Disable then re-verify A: a real transition into `verified`.
    await setStatus(domainA.id, 'pending');
    await setStatus(domainA.id, 'verified');
    expect(queued).toHaveLength(1);
    expect(queued[0].webhookId).toBe(hookA.id);

    queued = [];
    await setStatus(domainB.id, 'pending');
    await setStatus(domainB.id, 'verified');
    expect(queued).toHaveLength(1);
    expect(queued[0].webhookId).toBe(hookB.id);
  });

  it('skips disconnected webhooks', async () => {
    const webhook = await registerWebhook(['domain.verified']);
    await env.DB._client.execute({
      sql: 'UPDATE webhooks SET status = ? WHERE id = ?',
      args: ['disconnected', webhook.id],
    });
    const domain = await createDomain('gone.example.com');

    await setStatus(domain.id, 'verified');
    expect(queued).toHaveLength(0);
  });

  it('keeps the request successful when the queue rejects', async () => {
    await registerWebhook(['domain.verified']);
    const domain = await createDomain('flaky.example.com');
    (env as Record<string, unknown>).WEBHOOK_QUEUE = {
      send: async () => {
        throw new Error('queue unavailable');
      },
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await setStatus(domain.id, 'verified');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('verified');
  });

  it('delivers the queued event through the queue consumer', async () => {
    const webhook = await registerWebhook(['domain.verified']);
    const domain = await createDomain('deliver.example.com');
    await setStatus(domain.id, 'verified');
    expect(queued).toHaveLength(1);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', { status: 200 }));

    const bytes = new TextEncoder().encode(JSON.stringify(queued[0]));
    const outcome = await processQueueMessage(bytes.buffer as ArrayBuffer, env);

    expect(outcome).toEqual({ delivered: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://hook.example.org/d1');
    const headersSent = init?.headers as Record<string, string>;
    expect(headersSent['Mgent-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]+$/);
    const body = JSON.parse(String(init?.body));
    expect(body.eventType).toBe('domain.verified');
    expect(body.domain).toMatchObject({
      domain: 'deliver.example.com',
      domainId: domain.id,
      method: 'manual',
    });
    expect(
      await verifySignature(String(init?.body), headersSent['Mgent-Signature'], webhook.secret)
    ).toBe(true);

    const deliveries = await env.DB._client.execute({
      sql: 'SELECT event_type, success, response_status FROM webhook_deliveries WHERE webhook_id = ?',
      args: [webhook.id],
    });
    expect(deliveries.rows).toHaveLength(1);
    expect(String(deliveries.rows[0].event_type)).toBe('domain.verified');
    expect(Number(deliveries.rows[0].success)).toBe(1);
    expect(Number(deliveries.rows[0].response_status)).toBe(200);
  });
});
