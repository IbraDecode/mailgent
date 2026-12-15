// Integration tests for the HTTP API routes, running the real Hono app
// against a SQLite-backed D1 stub and an in-memory storage stub.
import { describe, it, expect, beforeEach, vi } from 'vitest';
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

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

let env: TestEnv;
let key: string;
let headers: Record<string, string>;

beforeEach(async () => {
  env = await createTestEnv();
  ({ key } = await seedApiKey(env));
  headers = authHeader(key);
});

async function createInbox(username = 'agent') {
  // example.com must be a verified domain before an inbox can use it
  const domain = await request(env, '/v0/domains', {
    ...json({ name: 'example.com' }),
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
  await request(env, `/v0/domains/${domain.body.id}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'verified' }),
  });
  const res = await request(env, '/v0/inboxes', {
    ...json({ username, domain: 'example.com' }),
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
  return res.body;
}

describe('Auth API', () => {
  it('rejects requests without an API key', async () => {
    const res = await request(env, '/v0/auth/me');
    expect(res.status).toBe(401);
  });

  it('returns the current identity', async () => {
    const res = await request(env, '/v0/auth/me', { headers });
    expect(res.status).toBe(200);
    expect(res.body.api_key_id).toBeTruthy();
  });

  it('creates, lists and deletes API keys', async () => {
    const created = await request(env, '/v0/auth/api-keys', {
      ...json({ name: 'second' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(created.status).toBe(201);
    expect(created.body.key).toMatch(/^mg_/);

    const list = await request(env, '/v0/auth/api-keys', { headers });
    expect(list.body.count).toBeGreaterThanOrEqual(2);

    const del = await request(env, `/v0/auth/api-keys/${created.body.id}`, {
      method: 'DELETE',
      headers,
    });
    expect(del.status).toBe(200);
  });

  it('validates the key name', async () => {
    const res = await request(env, '/v0/auth/api-keys', {
      ...json({}),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(400);
  });

  it('creates read-only keys that cannot write', async () => {
    const created = await request(env, '/v0/auth/api-keys', {
      ...json({ name: 'ro', scopes: ['read'] }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(created.status).toBe(201);
    expect(created.body.scopes).toEqual(['read']);

    const ro = authHeader(created.body.key);
    expect((await request(env, '/v0/inboxes', { headers: ro })).status).toBe(200);

    const write = await request(env, '/v0/inboxes', {
      ...json({ username: 'x', domain: 'mailgent.local' }),
      headers: { ...ro, 'Content-Type': 'application/json' },
    });
    expect(write.status).toBe(403);
  });

  it('rejects invalid scopes and expiry', async () => {
    const badScope = await request(env, '/v0/auth/api-keys', {
      ...json({ name: 'bad', scopes: ['admin'] }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(badScope.status).toBe(400);

    const badExpiry = await request(env, '/v0/auth/api-keys', {
      ...json({ name: 'bad', expiresAt: 'not-a-date' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(badExpiry.status).toBe(400);
  });

  it('rejects an invalid key', async () => {
    const res = await request(env, '/v0/auth/me', { headers: authHeader('nope') });
    expect(res.status).toBe(401);
  });
});

describe('Inboxes API', () => {
  it('creates, reads, updates, lists and deletes an inbox', async () => {
    const inbox = await createInbox();
    expect(inbox.email).toBe('agent@example.com');

    const got = await request(env, `/v0/inboxes/${inbox.id}`, { headers });
    expect(got.body.username).toBe('agent');

    const patched = await request(env, `/v0/inboxes/${inbox.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ display_name: 'Agent One' }),
    });
    expect(patched.status).toBe(200);

    const list = await request(env, '/v0/inboxes', { headers });
    expect(list.body.count).toBe(1);

    const del = await request(env, `/v0/inboxes/${inbox.id}`, { method: 'DELETE', headers });
    expect(del.status).toBe(200);

    const missing = await request(env, `/v0/inboxes/${inbox.id}`, { headers });
    expect(missing.status).toBe(404);
  });

  it('returns 404 for an unknown inbox', async () => {
    const res = await request(env, '/v0/inboxes/ibx_nope', { headers });
    expect(res.status).toBe(404);
  });
});

describe('Messages API', () => {
  it('sends a message, stores the body, lists it and reads it back', async () => {
    const inbox = await createInbox();

    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Hi', text: 'hello' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.message_id).toBeTruthy();

    // The raw body was written to storage
    expect(env.STORAGE.objects.size).toBe(1);

    const list = await request(env, `/v0/inboxes/${inbox.id}/messages`, { headers });
    expect(list.body.count).toBe(1);

    const raw = await request(env, `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/raw`, { headers });
    expect(raw.body.raw).toContain('hello');
  });

  it('delivers through the send_email binding when configured', async () => {
    const inbox = await createInbox();
    const send = vi.fn().mockResolvedValue({ messageId: 'cf-1' });
    (env as Record<string, unknown>).SEND_EMAIL = { send };

    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });

    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(true);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        from: 'agent@example.com',
        to: ['user@example.org'],
        subject: 'Out',
        text: 'hi',
      })
    );
  });

  it('reports delivered=false when no send_email binding exists', async () => {
    const inbox = await createInbox();
    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Out', text: 'hi' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(false);
  });

  it('downloads an attachment from storage', async () => {
    const inbox = await createInbox();
    const now = Date.now();
    await env.DB._client.execute({
      sql: 'INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at) VALUES (?, ?, ?, ?, ?)',
      args: ['thr_att', inbox.id, 'Att', now, now],
    });
    await env.DB._client.execute({
      sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, subject, body_r2_key,
              attachments, labels, direction, created_at, updated_at)
            VALUES ('msg_att', 'thr_att', ?, '<att@example.com>', 'agent@example.com', '["user@example.org"]',
              'Att', 'messages/att', ?, '["sent"]', 'outbound', ?, ?)`,
      args: [
        inbox.id,
        JSON.stringify([{ id: 'att_1', filename: 'notes.txt', contentType: 'text/plain', size: 9, inline: false }]),
        now,
        now,
      ],
    });
    await env.STORAGE.putAttachment('msg_att', 'att_1', 'notes.txt', new TextEncoder().encode('file body').buffer, 'text/plain');

    const res = await app.fetch(
      new Request(`http://localhost/v0/inboxes/${inbox.id}/messages/msg_att/attachments/att_1`, { headers }),
      env as never
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain');
    expect(res.headers.get('Content-Disposition')).toContain('attachment');
    expect(await res.text()).toBe('file body');
  });

  it('stores sent attachments and returns a signed download URL', async () => {
    const inbox = await createInbox();
    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({
        to: ['user@example.org'],
        subject: 'With file',
        text: 'attached',
        attachments: [
          {
            filename: 'notes.txt',
            contentType: 'text/plain',
            content: Buffer.from('file body').toString('base64'),
          },
        ],
      }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(sent.status).toBe(201);
    // The raw body and the attachment are both in storage
    expect(env.STORAGE.objects.size).toBe(2);

    const got = await request(env, `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}`, { headers });
    expect(got.body.attachments).toHaveLength(1);
    const attachment = got.body.attachments[0];
    expect(attachment).toMatchObject({ filename: 'notes.txt', contentType: 'text/plain', size: 9 });

    const signed = await request(
      env,
      `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/attachments/${attachment.id}/url`,
      { headers }
    );
    expect(signed.status).toBe(200);
    expect(signed.body.url).toBe(
      `https://signed.test/attachments/${sent.body.message_id}/${attachment.id}/notes.txt?X-Amz-Expires=3600`
    );
    expect(signed.body.expires_in).toBe(3600);

    const clamped = await request(
      env,
      `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/attachments/${attachment.id}/url?expires_in=999999`,
      { headers }
    );
    expect(clamped.body.expires_in).toBe(86400);

    const direct = await request(
      env,
      `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/attachments/${attachment.id}`,
      { headers }
    );
    expect(direct.status).toBe(200);
    expect(direct.body).toBe('file body');
  });

  it('returns 404 for a signed URL of an unknown attachment', async () => {
    const inbox = await createInbox();
    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'No file', text: 'x' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });

    const res = await request(
      env,
      `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/attachments/att_missing/url`,
      { headers }
    );
    expect(res.status).toBe(404);
  });

  it('exports the mailbox as JSONL', async () => {
    const inbox = await createInbox();
    for (const subject of ['first', 'second']) {
      await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
        ...json({ to: ['user@example.org'], subject, text: 'body' }),
        headers: { ...headers, 'Content-Type': 'application/json' },
      });
    }

    const res = await app.fetch(
      new Request(`http://localhost/v0/inboxes/${inbox.id}/messages/export`, { headers }),
      env as never
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/x-ndjson');
    expect(res.headers.get('Content-Disposition')).toContain('attachment');

    const lines = (await res.text()).trim().split('\n').map(l => JSON.parse(l));
    expect(lines.map(l => l.subject)).toEqual(['first', 'second']);
  });

  it('imports an exported mailbox, re-linking threads and attachments', async () => {
    const source = await createInbox('source');
    const first = await request(env, `/v0/inboxes/${source.id}/messages/send`, {
      ...json({
        to: ['user@example.org'],
        subject: 'First',
        text: 'hello import',
        attachments: [
          {
            filename: 'notes.txt',
            contentType: 'text/plain',
            content: Buffer.from('file body').toString('base64'),
          },
        ],
      }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(first.status).toBe(201);
    const reply = await request(env, `/v0/inboxes/${source.id}/messages/${first.body.message_id}/reply`, {
      ...json({ text: 'a reply' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(reply.status).toBe(201);

    const exported = await app.fetch(
      new Request(`http://localhost/v0/inboxes/${source.id}/messages/export`, { headers }),
      env as never
    );
    const jsonl = await exported.text();
    const exportedLines = jsonl.trim().split('\n').map(l => JSON.parse(l));
    expect(exportedLines).toHaveLength(2);
    const exportedParent = exportedLines.find((l: any) => !l.inReplyTo);

    const target = await createInbox('target');
    const importMailbox = () =>
      request(env, `/v0/inboxes/${target.id}/messages/import`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/x-ndjson' },
        body: jsonl,
      });

    const imported = await importMailbox();
    expect(imported.status).toBe(200);
    expect(imported.body).toMatchObject({ imported: 2, skipped: 0, failed: 0 });

    const list = await request(env, `/v0/inboxes/${target.id}/messages`, { headers });
    expect(list.body.count).toBe(2);
    const importedParent = list.body.data.find((m: any) => !m.inReplyTo);
    const importedReply = list.body.data.find((m: any) => m.inReplyTo);

    // The ids were re-generated (they already exist in the source inbox) but
    // the reply still points at the imported copy of its parent.
    expect(importedParent.messageId).not.toBe(exportedParent.messageId);
    expect(importedReply.inReplyTo).toBe(importedParent.messageId);
    expect(importedParent.threadId).toBe(importedReply.threadId);
    expect(importedParent.createdAt).toBe(exportedParent.createdAt);

    const raw = await request(env, `/v0/inboxes/${target.id}/messages/${importedParent.id}/raw`, { headers });
    expect(raw.body.raw).toContain('hello import');

    const parentDetail = await request(env, `/v0/inboxes/${target.id}/messages/${importedParent.id}`, { headers });
    const attachment = parentDetail.body.attachments[0];
    const file = await request(
      env,
      `/v0/inboxes/${target.id}/messages/${importedParent.id}/attachments/${attachment.id}`,
      { headers }
    );
    expect(file.body).toBe('file body');

    // Importing the same mailbox again is idempotent
    const again = await importMailbox();
    expect(again.body).toMatchObject({ imported: 0, skipped: 2, failed: 0 });
  });

  it('reports invalid lines when importing a mailbox', async () => {
    const inbox = await createInbox();
    const res = await request(env, `/v0/inboxes/${inbox.id}/messages/import`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-ndjson' },
      body: [
        'not json',
        JSON.stringify({ from: 'only-from@example.com', subject: 'no recipients' }),
        JSON.stringify({ from: 'a@example.com', to: ['b@example.com'], subject: 'ok', messageId: '<ok@test>' }),
      ].join('\n'),
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 1, skipped: 0, failed: 2 });
    expect(res.body.errors).toEqual([
      { line: 1, message: 'Invalid JSON object' },
      { line: 2, message: 'from and to are required' },
    ]);

    const empty = await request(env, `/v0/inboxes/${inbox.id}/messages/import`, {
      method: 'POST',
      headers,
      body: '',
    });
    expect(empty.status).toBe(400);

    const missing = await request(env, '/v0/inboxes/ibx_missing/messages/import', {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(missing.status).toBe(404);
  });

  it('validates the recipient and the body', async () => {
    const inbox = await createInbox();
    const badTo = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['not-an-email'], subject: 'Hi', text: 'x' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(badTo.status).toBe(400);

    const noBody = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Hi' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(noBody.status).toBe(400);
  });

  it('accepts body as an alias for text', async () => {
    const inbox = await createInbox();
    const res = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Hi', body: 'hello via alias' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(res.status).toBe(201);

    const message = await request(env, `/v0/inboxes/${inbox.id}/messages/${res.body.message_id}`, {
      headers,
    });
    expect(message.body.extractedText).toBe('hello via alias');
  });

  it('rejects a reply whose attachments are not an array', async () => {
    const inbox = await createInbox();
    const sent = await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Hi', text: 'hello' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(sent.status).toBe(201);

    const bad = await request(env, `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/reply`, {
      ...json({ text: 'thanks', attachments: 'not-an-array' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({
      name: 'ValidationError',
      errors: [{ field: 'attachments', message: 'attachments must be an array' }],
    });

    // A real array (even empty) is still accepted
    const ok = await request(env, `/v0/inboxes/${inbox.id}/messages/${sent.body.message_id}/reply`, {
      ...json({ text: 'thanks', attachments: [] }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(ok.status).toBe(201);
  });
});

describe('Threads and drafts', () => {
  it('lists threads after sending a message', async () => {
    const inbox = await createInbox();
    await request(env, `/v0/inboxes/${inbox.id}/messages/send`, {
      ...json({ to: ['user@example.org'], subject: 'Thread', text: 'x' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    const threads = await request(env, `/v0/inboxes/${inbox.id}/threads`, { headers });
    expect(threads.body.count).toBe(1);
  });

  it('creates and lists drafts', async () => {
    const inbox = await createInbox();
    const created = await request(env, `/v0/inboxes/${inbox.id}/drafts`, {
      ...json({ to: ['user@example.org'], subject: 'Draft', text: 'body' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(created.status).toBe(201);

    const list = await request(env, `/v0/inboxes/${inbox.id}/drafts`, { headers });
    expect(list.body.count).toBe(1);
  });
});

describe('Webhooks API', () => {
  it('creates, lists and deletes a webhook', async () => {
    const created = await request(env, '/v0/webhooks', {
      ...json({ url: 'https://example.org/hook', eventTypes: ['message.received'] }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(created.status).toBe(201);

    const list = await request(env, '/v0/webhooks', { headers });
    expect(list.body.count).toBe(1);

    const del = await request(env, `/v0/webhooks/${created.body.id}`, { method: 'DELETE', headers });
    expect(del.status).toBe(200);
  });

  it('lists the delivery log of a webhook', async () => {
    const created = await request(env, '/v0/webhooks', {
      ...json({ url: 'https://example.org/hook', eventTypes: ['message.received'] }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    const id = created.body.id;

    await env.DB._client.execute({
      sql: `INSERT INTO webhook_deliveries (id, webhook_id, event_type, success, response_status, created_at)
            VALUES ('dlv_1', ?, 'message.received', 1, 200, ?)`,
      args: [id, Date.now()],
    });

    const log = await request(env, `/v0/webhooks/${id}/deliveries`, { headers });
    expect(log.status).toBe(200);
    expect(log.body.count).toBe(1);
    expect(log.body.data[0].responseStatus).toBe(200);
  });
});

describe('Error handling', () => {
  it('reports a malformed JSON body as 400, not 500', async () => {
    const res = await request(env, '/v0/inboxes', {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: '{not json',
    });

    expect(res.status).toBe(400);
    expect(res.body.name).toBe('ValidationError');
    expect(res.body.errors[0].field).toBe('body');
  });
});
