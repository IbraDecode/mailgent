// Outbound `message.sent` events: every send path queues the event for the
// webhooks that subscribed to it, and the queue consumer delivers it.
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
    message?: { id: string; to: string[]; cc?: string[]; bcc?: string[] };
    send?: {
      inboxId: string;
      threadId: string;
      messageId: string;
      timestamp: string;
      recipients: string[];
    };
  };
}

let env: TestEnv;
let headers: Record<string, string>;
// What the queue binding was asked to deliver, in order.
let queued: QueuedEvent[];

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
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createInbox(username = 'agent') {
  const domain = await request(env, '/v0/domains', {
    ...json({ name: 'example.com' }),
    headers,
  });
  await request(env, `/v0/domains/${domain.body.id}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ status: 'verified' }),
  });
  const res = await request(env, '/v0/inboxes', {
    ...json({ username, domain: 'example.com' }),
    headers,
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function registerWebhook(eventTypes: string[], inboxIds?: string[]) {
  const created = await request(env, '/v0/webhooks', {
    ...json({ url: 'https://hook.example.org/sent', eventTypes, inboxIds }),
    headers,
  });
  expect(created.status).toBe(201);
  return created.body;
}

// Seed an inbound message the way the email() handler stores it, so the reply
// routes have a real original to work from.
let seedCounter = 0;
async function seedInboundMessage(inbox: { id: string }) {
  const now = Date.now();
  seedCounter += 1;
  const id = `msg_in_${seedCounter}`;
  const threadId = `thr_in_${seedCounter}`;
  const messageId = `<${id}@example.org>`;

  await env.DB._client.execute({
    sql: 'INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [threadId, inbox.id, 'Team update', now, now],
  });
  await env.DB._client.execute({
    sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, cc, subject, body_r2_key,
            extracted_text, labels, direction, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      threadId,
      inbox.id,
      messageId,
      'alice@example.org',
      JSON.stringify(['agent@example.com']),
      JSON.stringify(['bob@example.net']),
      'Team update',
      `messages/${id}`,
      'original body',
      '["received"]',
      'inbound',
      now,
      now,
    ],
  });

  return { id, threadId };
}

function deliverSuccessfully() {
  const send = vi.fn().mockResolvedValue({ messageId: 'cf-1' });
  (env as Record<string, unknown>).SEND_EMAIL = { send };
  return send;
}

describe('message.sent webhooks', () => {
  it('queues the event for a subscribed webhook after a successful send', async () => {
    const inbox = await createInbox();
    const webhook = await registerWebhook(['message.sent']);
    deliverSuccessfully();

    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({
        to: ['user@example.org'],
        cc: 'carol@example.net',
        bcc: ['dave@example.net'],
        subject: 'Out',
        text: 'hi',
      }),
      headers,
    });
    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(true);

    expect(queued).toHaveLength(1);
    expect(queued[0].webhookId).toBe(webhook.id);

    const { payload } = queued[0];
    expect(payload.type).toBe('event');
    expect(payload.eventType).toBe('message.sent');
    expect(payload.eventId).toBeTruthy();
    expect(payload.message?.id).toBe(sent.body.message_id);
    expect(payload.send).toMatchObject({
      inboxId: inbox.id,
      threadId: sent.body.thread_id,
      messageId: sent.body.message_id,
      // Everyone the envelope addressed, bcc included.
      recipients: ['user@example.org', 'carol@example.net', 'dave@example.net'],
    });
    expect(Number.isNaN(Date.parse(payload.send!.timestamp))).toBe(false);
  });

  it('skips webhooks that subscribed to other events', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.received']);
    deliverSuccessfully();

    await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });

    expect(queued).toHaveLength(0);
  });

  it('skips webhooks scoped to a different inbox', async () => {
    const inbox = await createInbox();
    // Registration only accepts real inboxes of the caller's organization, so
    // the "different inbox" is a second one rather than a made-up id.
    const other = await createInbox('bystander');
    await registerWebhook(['message.sent'], [other.id]);
    deliverSuccessfully();

    await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });

    expect(queued).toHaveLength(0);
  });

  it('stays quiet when the message is only stored', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    // No send_email binding: the message is stored, not sent.

    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });

    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(false);
    expect(queued).toHaveLength(0);
  });

  it('stays quiet when the send fails', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    const send = vi.fn().mockRejectedValue(new Error('mailbox unavailable'));
    (env as Record<string, unknown>).SEND_EMAIL = { send };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });

    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(false);
    expect(queued).toHaveLength(0);
  });

  it('queues one event per subscribed webhook', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    const second = await request(env, '/v0/webhooks', {
      ...json({ url: 'https://hook.example.org/other', eventTypes: ['message.sent'] }),
      headers,
    });
    deliverSuccessfully();

    await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });

    expect(queued.map((event) => event.webhookId).sort()).toEqual(
      expect.arrayContaining([second.body.id])
    );
    expect(queued).toHaveLength(2);
  });

  it('queues events for reply, reply-all and forward', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    const original = await seedInboundMessage(inbox);
    deliverSuccessfully();

    await request(env, `/v0/inboxes/${inbox.id}/messages/${original.id}/reply`, {
      ...json({ text: 'replying' }),
      headers,
    });
    await request(env, `/v0/inboxes/${inbox.id}/messages/${original.id}/reply-all`, {
      ...json({ text: 'replying to all', cc: 'carol@example.net' }),
      headers,
    });
    await request(env, `/v0/inboxes/${inbox.id}/messages/${original.id}/forward`, {
      ...json({ to: ['dana@example.org'], text: 'fwd' }),
      headers,
    });

    expect(queued).toHaveLength(3);
    for (const event of queued) {
      expect(event.payload.eventType).toBe('message.sent');
      expect(event.payload.send?.messageId).toBe(event.payload.message?.id);
    }
    // Reply-all reaches the original sender, the original cc and the extra cc.
    expect(queued[1].payload.send?.recipients).toEqual([
      'alice@example.org',
      'bob@example.net',
      'carol@example.net',
    ]);
    expect(queued[2].payload.send?.recipients).toEqual(['dana@example.org']);
  });

  it('queues an event when a draft is sent', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    const draft = await request(env, `/v0/inboxes/${inbox.id}/drafts`, {
      ...json({ to: ['user@example.org'], subject: 'Draft', text: 'hello' }),
      headers,
    });
    expect(draft.status).toBe(201);
    deliverSuccessfully();

    const sent = await request(env, `/v0/inboxes/${inbox.id}/drafts/${draft.body.id}/send`, {
      method: 'POST',
      headers,
    });

    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(true);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.send?.messageId).toBe(sent.body.message_id);
    expect(queued[0].payload.send?.recipients).toEqual(['user@example.org']);
  });

  it('queues an event when the cron delivers a scheduled message', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    await env.DB._client.execute({
      sql: `INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at)
            VALUES ('thr_sched', ?, 'S', ?, ?)`,
      args: [inbox.id, Date.now(), Date.now()],
    });
    await env.DB._client.execute({
      sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, subject, body_r2_key,
              labels, direction, scheduled_for, created_at, updated_at)
            VALUES ('msg_sched', 'thr_sched', ?, '<sched@example.com>', 'agent@example.com',
              '["user@example.org"]', 'Scheduled', 'messages/m1', '["scheduled"]', 'outbound', ?, ?, ?)`,
      args: [inbox.id, Date.now() - 1000, Date.now(), Date.now()],
    });
    deliverSuccessfully();

    // Creating it queued nothing: a scheduled message has not been sent yet.
    expect(queued).toHaveLength(0);

    const res = await request(env, '/scheduled', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(res.body.messages).toBe(1);
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.eventType).toBe('message.sent');
    expect(queued[0].payload.send?.messageId).toBe('msg_sched');
  });

  it('keeps the send successful when the queue rejects the event', async () => {
    const inbox = await createInbox();
    await registerWebhook(['message.sent']);
    deliverSuccessfully();
    (env as Record<string, unknown>).WEBHOOK_QUEUE = {
      send: async () => {
        throw new Error('queue unavailable');
      },
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });

    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(true);
  });

  it('delivers the queued event through the queue consumer', async () => {
    const inbox = await createInbox();
    const webhook = await registerWebhook(['message.sent']);
    deliverSuccessfully();

    await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers,
    });
    expect(queued).toHaveLength(1);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));

    const bytes = new TextEncoder().encode(JSON.stringify(queued[0]));
    const outcome = await processQueueMessage(bytes.buffer as ArrayBuffer, env);

    expect(outcome).toEqual({ delivered: true });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://hook.example.org/sent');
    const headersSent = init?.headers as Record<string, string>;
    expect(headersSent['Mgent-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]+$/);
    const body = JSON.parse(String(init?.body));
    expect(body.eventType).toBe('message.sent');
    expect(await verifySignature(String(init?.body), headersSent['Mgent-Signature'], webhook.secret)).toBe(true);

    const deliveries = await env.DB._client.execute(
      'SELECT event_type, success, response_status FROM webhook_deliveries WHERE webhook_id = ?',
      [webhook.id]
    );
    expect(deliveries.rows).toHaveLength(1);
    expect(String(deliveries.rows[0].event_type)).toBe('message.sent');
    expect(Number(deliveries.rows[0].success)).toBe(1);
    expect(Number(deliveries.rows[0].response_status)).toBe(200);
  });
});
