// Integration tests for message filters and saved searches.
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { createTestEnv, seedApiKey, authHeader } from '../helpers/env';

type TestEnv = import('../helpers/env').TestEnv;

let env: TestEnv;
let headers: Record<string, string>;

beforeEach(async () => {
  env = await createTestEnv();
  const { key } = await seedApiKey(env);
  headers = authHeader(key);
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

async function post(path: string, body: unknown) {
  return request(path, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createInbox(username = 'agent') {
  const domain = await post('/v0/domains', { name: 'example.com' });
  await request(`/v0/domains/${domain.body.id}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'verified' }),
  });
  const res = await post('/v0/inboxes', { username, domain: 'example.com' });
  return res.body;
}

async function seedThread(id: string, inboxId: string, subject: string, createdAt: number) {
  await env.DB._client.execute({
    sql: 'INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [id, inboxId, subject, createdAt, createdAt],
  });
}

async function seedMessage(data: {
  id: string;
  threadId: string;
  inboxId: string;
  from: string;
  to: string;
  subject: string;
  text?: string;
  labels: string[];
  createdAt: number;
}) {
  await env.DB._client.execute({
    sql: `INSERT INTO messages (
            id, thread_id, inbox_id, message_id, from_, to_, subject,
            body_r2_key, extracted_text, labels, direction, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'inbound', ?, ?)`,
    args: [
      data.id,
      data.threadId,
      data.inboxId,
      `<${data.id}@example.com>`,
      data.from,
      JSON.stringify([data.to]),
      data.subject,
      `messages/${data.id}`,
      data.text ?? '',
      JSON.stringify(data.labels),
      data.createdAt,
      data.createdAt,
    ],
  });
}

const T1 = Date.parse('2026-01-10T10:00:00Z');
const T2 = Date.parse('2026-02-10T10:00:00Z');
const T3 = Date.parse('2026-03-10T10:00:00Z');

// Seeds three messages across two threads:
//   m1 (thread 1): from Alice, "Invoice March", [received, important]
//   m2 (thread 1): from Bob,   "Hello there",  [received]
//   m3 (thread 2): from the inbox, "Re: Invoice", [sent, important]
async function seedMailbox(inboxId: string) {
  await seedThread('thr_1', inboxId, 'Invoice March', T1);
  await seedThread('thr_2', inboxId, 'Re: Invoice', T3);

  await seedMessage({
    id: 'msg_1', threadId: 'thr_1', inboxId,
    from: 'Alice <alice@example.com>', to: 'agent@example.com',
    subject: 'Invoice March', text: 'Your invoice is attached', labels: ['received', 'important'], createdAt: T1,
  });
  await seedMessage({
    id: 'msg_2', threadId: 'thr_1', inboxId,
    from: 'Bob <bob@example.org>', to: 'agent@example.com',
    subject: 'Hello there', text: 'Just saying hi', labels: ['received'], createdAt: T2,
  });
  await seedMessage({
    id: 'msg_3', threadId: 'thr_2', inboxId,
    from: 'agent@example.com', to: 'alice@example.com',
    subject: 'Re: Invoice', text: 'Thanks for the invoice', labels: ['sent', 'important'], createdAt: T3,
  });
}

function ids(body: any): string[] {
  return body.data.map((m: any) => m.id).sort();
}

describe('Message filters', () => {
  it('filters by label, sender, recipient, subject, thread and date', async () => {
    const inbox = await createInbox();
    await seedMailbox(inbox.id);

    const all = await request(`/v0/inboxes/${inbox.id}/messages`, { headers });
    expect(all.body.count).toBe(3);

    // Labels use AND semantics
    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?labels=important`, { headers })).body))
      .toEqual(['msg_1', 'msg_3']);
    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?labels=important,received`, { headers })).body))
      .toEqual(['msg_1']);

    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?from=alice`, { headers })).body))
      .toEqual(['msg_1']);
    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?from=bob`, { headers })).body))
      .toEqual(['msg_2']);
    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?to=alice`, { headers })).body))
      .toEqual(['msg_3']);
    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?subject=invoice`, { headers })).body))
      .toEqual(['msg_1', 'msg_3']);
    expect(ids((await request(`/v0/inboxes/${inbox.id}/messages?thread_id=thr_1`, { headers })).body))
      .toEqual(['msg_1', 'msg_2']);

    const windowed = await request(
      `/v0/inboxes/${inbox.id}/messages?after=${T1}&before=${T3}`,
      { headers }
    );
    expect(ids(windowed.body)).toEqual(['msg_2']);

    // q combines full-text search with the other filters
    const searched = await request(`/v0/inboxes/${inbox.id}/messages?q=invoice&labels=sent`, { headers });
    expect(ids(searched.body)).toEqual(['msg_3']);
  });

  it('rejects an invalid date filter', async () => {
    const inbox = await createInbox();
    const res = await request(`/v0/inboxes/${inbox.id}/messages?before=not-a-date`, { headers });
    expect(res.status).toBe(400);
  });
});

describe('Saved searches', () => {
  it('creates, lists, runs and deletes a saved search', async () => {
    const inbox = await createInbox();
    await seedMailbox(inbox.id);

    const created = await post(`/v0/inboxes/${inbox.id}/searches`, {
      name: 'Important received',
      labels: ['important', 'received'],
      subject: 'invoice',
      after: '2026-01-01T00:00:00Z',
    });
    expect(created.status).toBe(201);
    expect(created.body.name).toBe('Important received');
    expect(created.body.params.labels).toEqual(['important', 'received']);
    expect(created.body.params.after).toBe(Date.parse('2026-01-01T00:00:00Z'));

    const list = await request(`/v0/inboxes/${inbox.id}/searches`, { headers });
    expect(list.body.count).toBe(1);

    const fetched = await request(`/v0/inboxes/${inbox.id}/searches/${created.body.id}`, { headers });
    expect(fetched.body.id).toBe(created.body.id);

    const run = await request(`/v0/inboxes/${inbox.id}/searches/${created.body.id}/messages`, { headers });
    expect(ids(run.body)).toEqual(['msg_1']);

    const deleted = await request(`/v0/inboxes/${inbox.id}/searches/${created.body.id}`, {
      method: 'DELETE',
      headers,
    });
    expect(deleted.body.success).toBe(true);
    expect((await request(`/v0/inboxes/${inbox.id}/searches/${created.body.id}`, { headers })).status).toBe(404);
  });

  it('runs a saved full-text search', async () => {
    const inbox = await createInbox();
    await seedMailbox(inbox.id);

    const created = await post(`/v0/inboxes/${inbox.id}/searches`, {
      name: 'Sent invoices',
      query: 'invoice',
      labels: ['sent'],
    });
    expect(created.status).toBe(201);

    const run = await request(`/v0/inboxes/${inbox.id}/searches/${created.body.id}/messages`, { headers });
    expect(ids(run.body)).toEqual(['msg_3']);
  });

  it('accepts comma-separated lists and epoch dates', async () => {
    const inbox = await createInbox();

    const created = await post(`/v0/inboxes/${inbox.id}/searches`, {
      name: 'Combo',
      from: 'alice@example.com,bob@example.org',
      before: T2,
    });
    expect(created.status).toBe(201);
    expect(created.body.params.from).toEqual(['alice@example.com', 'bob@example.org']);
    expect(created.body.params.before).toBe(T2);
  });

  it('validates the request', async () => {
    const inbox = await createInbox();

    expect((await post(`/v0/inboxes/${inbox.id}/searches`, {})).status).toBe(400);
    expect((await post(`/v0/inboxes/${inbox.id}/searches`, { name: '   ' })).status).toBe(400);
    expect((await post(`/v0/inboxes/${inbox.id}/searches`, { name: 'x', before: 'nope' })).status).toBe(400);
    expect((await post(`/v0/inboxes/${inbox.id}/searches`, { name: 'x', labels: 5 })).status).toBe(400);
    expect((await post('/v0/inboxes/ibx_missing/searches', { name: 'x' })).status).toBe(404);
  });

  it('does not expose a search through another inbox', async () => {
    const inbox = await createInbox();
    const other = await createInbox('other');

    const created = await post(`/v0/inboxes/${inbox.id}/searches`, { name: 'mine' });
    expect(created.status).toBe(201);

    expect((await request(`/v0/inboxes/${other.id}/searches/${created.body.id}`, { headers })).status).toBe(404);
    expect((await request(`/v0/inboxes/${other.id}/searches/${created.body.id}/messages`, { headers })).status).toBe(404);
    expect((await request(`/v0/inboxes/${other.id}/searches/${created.body.id}`, { method: 'DELETE', headers })).status).toBe(404);
  });
});
