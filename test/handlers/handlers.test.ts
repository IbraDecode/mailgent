// Tests for the inbound email handler and the webhook queue consumer.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import emailInboundHandler from '../../src/handlers/email-inbound';
import { processQueueMessage } from '../../src/handlers/webhook-queue';
import worker from '../../src/index';
import { createTestEnv, type TestEnv } from '../helpers/env';
import { signPayload, verifySignature } from '../../src/lib/signature';

function inboundApp() {
  const app = new Hono<{ Bindings: TestEnv }>();
  app.post('/inbound', emailInboundHandler);
  return app;
}

function rawEmail(overrides: Record<string, string> = {}, body = 'Hello from the sender') {
  const headers: Record<string, string> = {
    From: 'Sender <sender@example.org>',
    To: 'agent@example.com',
    Subject: 'Inbound test',
    'Message-ID': `<${Math.random().toString(16).slice(2)}@example.org>`,
    'Content-Type': 'text/plain; charset="UTF-8"',
    ...overrides,
  };
  const headerBlock = Object.entries(headers)
    .filter(([, value]) => value !== '')
    .map(([key, value]) => `${key}: ${value}`)
    .join('\r\n');
  return `${headerBlock}\r\n\r\n${body}`;
}

async function postInbound(env: TestEnv, raw: string) {
  const res = await inboundApp().fetch(
    new Request('http://localhost/inbound', { method: 'POST', body: raw }),
    env
  );
  return { status: res.status, body: await res.json<any>() };
}

let env: TestEnv;

beforeEach(async () => {
  env = await createTestEnv();
  await env.DB._client.execute({
    sql: 'INSERT INTO inboxes (id, username, domain, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    args: ['ibx_1', 'agent', 'example.com', 'active', Date.now(), Date.now()],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Inbound email handler', () => {
  it('rejects a request with no content', async () => {
    const res = await postInbound(env, '');
    expect(res.status).toBe(400);
  });

  it('rejects an email missing From/To', async () => {
    const res = await postInbound(env, rawEmail({ To: '', From: '' }));
    expect(res.status).toBe(400);
  });

  it('returns 404 for an unknown inbox', async () => {
    const res = await postInbound(env, rawEmail({ To: 'nobody@example.com' }));
    expect(res.status).toBe(404);
  });

  it('provisions an inbox on demand for a verified domain', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO domains (id, name, status, created_at, updated_at) VALUES (?, ?, 'verified', ?, ?)`,
      args: ['dom_t', 'newdomain.com', Date.now(), Date.now()],
    });

    const res = await postInbound(env, rawEmail({ To: 'fresh@newdomain.com' }));
    expect(res.status).toBe(200);

    const inbox = await env.DB._client.execute({
      sql: 'SELECT id FROM inboxes WHERE username = ? AND domain = ?',
      args: ['fresh', 'newdomain.com'],
    });
    expect(inbox.rows).toHaveLength(1);
  });

  it('gives a provisioned inbox the organization that owns its domain', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO domains (id, name, status, organization_id, created_at, updated_at)
            VALUES (?, ?, 'verified', ?, ?, ?)`,
      args: ['dom_org', 'tenant.com', 'org_tenant', Date.now(), Date.now()],
    });

    const res = await postInbound(env, rawEmail({ To: 'hello@tenant.com' }));
    expect(res.status).toBe(200);

    const inbox = await env.DB._client.execute({
      sql: 'SELECT organization_id FROM inboxes WHERE username = ? AND domain = ?',
      args: ['hello', 'tenant.com'],
    });
    expect(inbox.rows).toHaveLength(1);
    expect(inbox.rows[0].organization_id).toBe('org_tenant');
  });

  it('stores a received message and saves the raw body', async () => {
    const res = await postInbound(env, rawEmail());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const row = await env.DB._client.execute('SELECT subject, direction, labels FROM messages');
    expect(row.rows).toHaveLength(1);
    expect(row.rows[0].subject).toBe('Inbound test');
    expect(row.rows[0].direction).toBe('inbound');
    expect(env.STORAGE.objects.size).toBe(1);
  });

  it('threads a reply into the parent conversation', async () => {
    const parentId = '<parent@example.org>';
    const first = await postInbound(env, rawEmail({ 'Message-ID': parentId }));
    expect(first.status).toBe(200);

    const reply = await postInbound(
      env,
      rawEmail(
        { 'Message-ID': '<reply@example.org>', 'In-Reply-To': parentId, Subject: 'Re: Inbound test' },
        'My answer\n\n> quoted line\n> Hello from the sender'
      )
    );
    expect(reply.status).toBe(200);

    const threads = await env.DB._client.execute('SELECT id FROM threads');
    expect(threads.rows).toHaveLength(1);

    const replyRow = await env.DB._client.execute({
      sql: 'SELECT extracted_text FROM messages WHERE message_id = ?',
      args: ['<reply@example.org>'],
    });
    // The new reply content comes first; the parent is kept as quoted context
    const extracted = String(replyRow.rows[0].extracted_text);
    expect(extracted.startsWith('My answer')).toBe(true);
    expect(extracted).toContain('> Hello from the sender');
  });

  it('stores inbound attachment bodies in the bucket with their metadata', async () => {
    const pdf = Buffer.from('%PDF-1.4\n').toString('base64');
    const raw = [
      'From: Sender <sender@example.org>',
      'To: agent@example.com',
      'Subject: With attachment',
      'Message-ID: <att@example.org>',
      'Content-Type: multipart/mixed; boundary="mix"',
      '',
      '--mix',
      'Content-Type: text/plain',
      '',
      'See attached',
      '--mix',
      'Content-Type: application/pdf; name="doc.pdf"',
      'Content-Disposition: attachment; filename="doc.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      pdf,
      '--mix--',
      '',
    ].join('\r\n');

    const res = await postInbound(env, raw);
    expect(res.status).toBe(200);

    const row = await env.DB._client.execute('SELECT id, attachments FROM messages');
    const messageId = String(row.rows[0].id);
    const attachments = JSON.parse(String(row.rows[0].attachments));
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({
      filename: 'doc.pdf',
      contentType: 'application/pdf',
      size: 9,
    });

    const stored = env.STORAGE.objects.get(
      `attachments/${messageId}/${attachments[0].id}/doc.pdf`
    );
    expect(stored?.contentType).toBe('application/pdf');
    expect(stored?.body).toBe('%PDF-1.4\n');
  });

  it('dispatches a webhook for a received message', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO webhooks (id, url, event_types, secret, status, consecutive_failures, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'connected', 0, ?, ?)`,
      args: ['whk_1', 'https://hook.example.org', JSON.stringify(['message.received']), 'secret', Date.now(), Date.now()],
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    const res = await postInbound(env, rawEmail());
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://hook.example.org');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Mgent-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]+$/);
    // The timestamp header must be the one covered by the signature.
    expect(headers['Mgent-Signature']).toContain(`t=${headers['Mgent-Timestamp']}`);
    expect(await verifySignature(String(init?.body), headers['Mgent-Signature'], 'secret')).toBe(true);

    const deliveries = await env.DB._client.execute(
      'SELECT success, response_status FROM webhook_deliveries WHERE webhook_id = ?',
      ['whk_1']
    );
    expect(deliveries.rows).toHaveLength(1);
    expect(Number(deliveries.rows[0].success)).toBe(1);
    expect(Number(deliveries.rows[0].response_status)).toBe(200);
  });

  it('records a failure when the webhook is unreachable', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO webhooks (id, url, event_types, secret, status, consecutive_failures, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'connected', 0, ?, ?)`,
      args: ['whk_2', 'https://down.example.org', JSON.stringify(['message.received']), 'secret', Date.now(), Date.now()],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await postInbound(env, rawEmail());
    expect(res.status).toBe(200);

    const row = await env.DB._client.execute('SELECT consecutive_failures FROM webhooks WHERE id = ?', ['whk_2']);
    expect(Number(row.rows[0].consecutive_failures)).toBe(1);

    const deliveries = await env.DB._client.execute(
      'SELECT success, response_status, error FROM webhook_deliveries WHERE webhook_id = ?',
      ['whk_2']
    );
    expect(deliveries.rows).toHaveLength(1);
    expect(Number(deliveries.rows[0].success)).toBe(0);
    expect(Number(deliveries.rows[0].response_status)).toBe(500);
    expect(String(deliveries.rows[0].error)).toContain('500');
  });

  it('disconnects a webhook after the failure threshold', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO webhooks (id, url, event_types, secret, status, consecutive_failures, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'connected', 4, ?, ?)`,
      args: ['whk_3', 'https://down.example.org', JSON.stringify(['message.received']), 'secret', Date.now(), Date.now()],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 502 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await postInbound(env, rawEmail());

    const row = await env.DB._client.execute(
      'SELECT status, consecutive_failures FROM webhooks WHERE id = ?',
      ['whk_3']
    );
    expect(row.rows[0].status).toBe('disconnected');
    expect(Number(row.rows[0].consecutive_failures)).toBe(5);
  });
});

describe('Inbound request authentication', () => {
  function signedEnv(secret = 'inbound-secret'): TestEnv {
    return { ...env, INBOUND_SIGNING_SECRET: secret } as TestEnv;
  }

  async function postSigned(target: TestEnv, raw: string, secret?: string) {
    const headers: Record<string, string> = {};
    if (secret !== undefined) {
      headers['Mgent-Signature'] = await signPayload(raw, secret);
    }
    const res = await inboundApp().fetch(
      new Request('http://localhost/inbound', { method: 'POST', body: raw, headers }),
      target
    );
    return { status: res.status, body: await res.json<any>() };
  }

  it('accepts an unsigned request when no secret is configured', async () => {
    const res = await postInbound(env, rawEmail());
    expect(res.status).toBe(200);
  });

  it('rejects an unsigned request when a secret is configured', async () => {
    const res = await postSigned(signedEnv(), rawEmail(), undefined);
    expect(res.status).toBe(401);

    const rows = await env.DB._client.execute('SELECT id FROM messages');
    expect(rows.rows).toHaveLength(0);
  });

  it('rejects a request signed with the wrong secret', async () => {
    const res = await postSigned(signedEnv(), rawEmail(), 'not-the-secret');
    expect(res.status).toBe(401);
  });

  it('rejects a signature made over different content (tampered body)', async () => {
    const original = rawEmail();
    const signature = await signPayload(original, 'inbound-secret');
    const res = await inboundApp().fetch(
      new Request('http://localhost/inbound', {
        method: 'POST',
        body: rawEmail({ Subject: 'Tampered' }),
        headers: { 'Mgent-Signature': signature },
      }),
      signedEnv()
    );
    expect(res.status).toBe(401);
  });

  it('rejects an expired signature', async () => {
    const raw = rawEmail();
    const stale = Math.floor(Date.now() / 1000) - 3600;
    const res = await inboundApp().fetch(
      new Request('http://localhost/inbound', {
        method: 'POST',
        body: raw,
        headers: { 'Mgent-Signature': await signPayload(raw, 'inbound-secret', stale) },
      }),
      signedEnv()
    );
    expect(res.status).toBe(401);
  });

  it('accepts a correctly signed request', async () => {
    const res = await postSigned(signedEnv(), rawEmail(), 'inbound-secret');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const rows = await env.DB._client.execute('SELECT id FROM messages');
    expect(rows.rows).toHaveLength(1);
  });
});

describe('Email Routing email() handler', () => {
  function fakeMessage(raw: string, to = 'agent@example.com') {
    return {
      from: 'sender@example.org',
      to,
      raw: new Blob([raw]).stream(),
      headers: new Headers(),
      rawSize: raw.length,
      setReject: vi.fn(),
      forward: vi.fn(),
      reply: vi.fn(),
    } as unknown as ForwardableEmailMessage;
  }

  it('stores an inbound message and does not reject it', async () => {
    const message = fakeMessage(rawEmail());
    await (worker as { email: (m: ForwardableEmailMessage, e: TestEnv) => Promise<void> }).email(
      message,
      env
    );

    expect(message.setReject).not.toHaveBeenCalled();
    const row = await env.DB._client.execute('SELECT subject FROM messages');
    expect(row.rows).toHaveLength(1);
  });

  it('rejects mail for an unknown inbox', async () => {
    const message = fakeMessage(rawEmail({ To: 'nobody@example.com' }), 'nobody@example.com');
    await (worker as { email: (m: ForwardableEmailMessage, e: TestEnv) => Promise<void> }).email(
      message,
      env
    );

    expect(message.setReject).toHaveBeenCalledWith('Inbox not found');
  });
});

describe('Webhook queue consumer', () => {
  async function seedWebhook(status = 'connected') {
    await env.DB._client.execute({
      sql: `INSERT INTO webhooks (id, url, event_types, secret, status, consecutive_failures, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      args: ['whk_q', 'https://hook.example.org', JSON.stringify(['message.received']), 'secret', status, Date.now(), Date.now()],
    });
  }

  const message = (webhookId = 'whk_q') =>
    new TextEncoder().encode(
      JSON.stringify({ webhookId, payload: { type: 'event', eventType: 'message.received' } })
    ).buffer;

  it('delivers the webhook and resets failures', async () => {
    await seedWebhook();
    await env.DB._client.execute('UPDATE webhooks SET consecutive_failures = 3');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    await processQueueMessage(message(), env);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const row = await env.DB._client.execute('SELECT consecutive_failures FROM webhooks WHERE id = ?', ['whk_q']);
    expect(Number(row.rows[0].consecutive_failures)).toBe(0);
  });

  it('increments failures when delivery fails', async () => {
    await seedWebhook();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 502 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await processQueueMessage(message(), env);

    const row = await env.DB._client.execute('SELECT consecutive_failures FROM webhooks WHERE id = ?', ['whk_q']);
    expect(Number(row.rows[0].consecutive_failures)).toBe(1);
  });

  it('disconnects a webhook after repeated failures', async () => {
    await seedWebhook();
    await env.DB._client.execute('UPDATE webhooks SET consecutive_failures = 4');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 502 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await processQueueMessage(message(), env);

    const row = await env.DB._client.execute('SELECT status FROM webhooks WHERE id = ?', ['whk_q']);
    expect(row.rows[0].status).toBe('disconnected');
  });

  it('skips unknown and disconnected webhooks', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const unknown = await processQueueMessage(message('whk_missing'), env);
    expect(unknown.skipped).toBe(true);

    await seedWebhook('disconnected');
    const disconnected = await processQueueMessage(message(), env);
    expect(disconnected.skipped).toBe(true);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('logs every delivery attempt', async () => {
    await seedWebhook();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await processQueueMessage(message(), env);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 503 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await processQueueMessage(message(), env);

    const rows = await env.DB._client.execute(
      'SELECT success, response_status, error FROM webhook_deliveries ORDER BY created_at'
    );
    expect(rows.rows).toHaveLength(2);
    expect(Number(rows.rows[0].success)).toBe(1);
    expect(Number(rows.rows[0].response_status)).toBe(200);
    expect(Number(rows.rows[1].success)).toBe(0);
    expect(String(rows.rows[1].error)).toContain('503');
  });
});

describe('Webhook processing endpoint', () => {
  async function seedWebhook(id = 'whk_h', status = 'connected', failures = 0) {
    await env.DB._client.execute({
      sql: `INSERT INTO webhooks (id, url, event_types, secret, status, consecutive_failures, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [id, 'https://hook.example.org', JSON.stringify(['message.received']), 'secret', status, failures, Date.now(), Date.now()],
    });
  }

  const payload = { type: 'event', eventType: 'message.received', eventId: 'evt_1' };

  async function postProcess(events: unknown[]) {
    const res = await worker.fetch(
      new Request('http://localhost/process-webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events }),
      }),
      env as never
    );
    return { status: res.status, body: await res.json<any>() };
  }

  it('delivers events and records the success in the delivery log', async () => {
    await seedWebhook();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    const res = await postProcess([{ webhookId: 'whk_h', payload }]);

    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({ webhookId: 'whk_h', success: true });

    const rows = await env.DB._client.execute(
      'SELECT success, response_status FROM webhook_deliveries WHERE webhook_id = ?',
      ['whk_h']
    );
    expect(rows.rows).toHaveLength(1);
    expect(Number(rows.rows[0].success)).toBe(1);
    expect(Number(rows.rows[0].response_status)).toBe(200);
  });

  it('records failures and disconnects at the threshold', async () => {
    await seedWebhook('whk_h', 'connected', 4);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const res = await postProcess([{ webhookId: 'whk_h', payload }]);

    expect(res.body.results[0].success).toBe(false);

    const webhook = await env.DB._client.execute(
      'SELECT status, consecutive_failures FROM webhooks WHERE id = ?',
      ['whk_h']
    );
    expect(webhook.rows[0].status).toBe('disconnected');
    expect(Number(webhook.rows[0].consecutive_failures)).toBe(5);

    const deliveries = await env.DB._client.execute(
      'SELECT success, response_status FROM webhook_deliveries WHERE webhook_id = ?',
      ['whk_h']
    );
    expect(Number(deliveries.rows[0].success)).toBe(0);
    expect(Number(deliveries.rows[0].response_status)).toBe(500);
  });

  it('reports an unknown webhook without sending', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const res = await postProcess([{ webhookId: 'whk_missing', payload }]);

    expect(res.body.results[0]).toMatchObject({ success: false, error: 'Webhook not found' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Queue consumer with ack/retry', () => {
  function fakeBatch(attempts = 0) {
    const ack = vi.fn();
    const retry = vi.fn();
    const message = {
      body: new TextEncoder().encode(
        JSON.stringify({ webhookId: 'whk_q', payload: { type: 'event', eventType: 'message.received' } })
      ).buffer,
      attempts,
      ack,
      retry,
    };
    return { batch: { messages: [message], queue: 'mailgent-webhooks', retryAll: vi.fn(), ackAll: vi.fn() }, ack, retry };
  }

  beforeEach(async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO webhooks (id, url, event_types, secret, status, consecutive_failures, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'connected', 0, ?, ?)`,
      args: ['whk_q', 'https://hook.example.org', JSON.stringify(['message.received']), 'secret', Date.now(), Date.now()],
    });
  });

  it('acks a delivered message', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    const { batch, ack, retry } = fakeBatch();

    await (worker as { queue: (b: unknown, e: TestEnv) => Promise<void> }).queue(batch, env);

    expect(ack).toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it('retries with exponential backoff on failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 500 }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { batch, ack, retry } = fakeBatch(2);

    await (worker as { queue: (b: unknown, e: TestEnv) => Promise<void> }).queue(batch, env);

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 120 });
  });
});
