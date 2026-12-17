// Tenant isolation: a key bound to one organization must never see or touch
// another organization's inboxes, messages, saved searches, webhooks or API
// keys - neither by listing them nor by addressing a known id directly.
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { createTestEnv, seedApiKey, authHeader, type TestEnv } from '../helpers/env';

let env: TestEnv;
let headersA: Record<string, string>;
let headersB: Record<string, string>;

beforeEach(async () => {
  env = await createTestEnv();
  const a = await seedApiKey(env, 'key-a', 'org_a');
  const b = await seedApiKey(env, 'key-b', 'org_b');
  headersA = { ...authHeader(a.key), 'Content-Type': 'application/json' };
  headersB = { ...authHeader(b.key), 'Content-Type': 'application/json' };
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

const post = (path: string, body: unknown, headers: Record<string, string>) =>
  request(path, { method: 'POST', headers, body: JSON.stringify(body) });

const patch = (path: string, body: unknown, headers: Record<string, string>) =>
  request(path, { method: 'PATCH', headers, body: JSON.stringify(body) });

async function createInbox(username: string, headers: Record<string, string>) {
  // mailgent.local needs no registered domain, so a tenant can mint an inbox
  // without the domain setup getting in the way.
  const res = await post('/v0/inboxes', { username }, headers);
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

// A thread and one message, inserted directly the way the inbound handler
// stores them, so the nested message routes have a real id to address.
async function seedMessage(inboxId: string) {
  const now = Date.now();
  const threadId = `thr_${inboxId}`;
  const id = `msg_${inboxId}`;
  await env.DB._client.execute({
    sql: 'INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [threadId, inboxId, 'Isolation', now, now],
  });
  await env.DB._client.execute({
    sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, cc, subject, body_r2_key,
            extracted_text, labels, direction, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      threadId,
      inboxId,
      `<${id}@example.org>`,
      'sender@example.org',
      JSON.stringify(['agent@mailgent.local']),
      JSON.stringify([]),
      'Isolation',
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

describe('Inbox isolation', () => {
  it('lists only the caller organization inboxes', async () => {
    await createInbox('alice', headersA);

    const listA = await request('/v0/inboxes', { headers: headersA });
    expect(listA.body.count).toBe(1);

    const listB = await request('/v0/inboxes', { headers: headersB });
    expect(listB.body.count).toBe(0);
  });

  it('returns 404 to another organization for get, patch and delete', async () => {
    const inbox = await createInbox('alice', headersA);

    expect((await request(`/v0/inboxes/${inbox.id}`, { headers: headersB })).status).toBe(404);
    expect(
      (await patch(`/v0/inboxes/${inbox.id}`, { displayName: 'stolen' }, headersB)).status
    ).toBe(404);
    expect(
      (await request(`/v0/inboxes/${inbox.id}`, { method: 'DELETE', headers: headersB })).status
    ).toBe(404);

    // The owner still has full access.
    const own = await request(`/v0/inboxes/${inbox.id}`, { headers: headersA });
    expect(own.status).toBe(200);
    expect(own.body.username).toBe('alice');
  });

  it('hides one organization inbox behind every nested route', async () => {
    const inbox = await createInbox('alice', headersA);
    const { id: messageId, threadId } = await seedMessage(inbox.id);

    const nested = [
      `/v0/inboxes/${inbox.id}/messages`,
      `/v0/inboxes/${inbox.id}/messages/${messageId}`,
      `/v0/inboxes/${inbox.id}/messages/${messageId}/raw`,
      `/v0/inboxes/${inbox.id}/messages/${messageId}/attachments/att_1`,
      `/v0/inboxes/${inbox.id}/messages/${messageId}/attachments/att_1/url`,
      `/v0/inboxes/${inbox.id}/threads`,
      `/v0/inboxes/${inbox.id}/threads/${threadId}`,
      `/v0/inboxes/${inbox.id}/threads/${threadId}/attachments/att_1`,
      `/v0/inboxes/${inbox.id}/drafts`,
      `/v0/inboxes/${inbox.id}/drafts/drf_1`,
      `/v0/inboxes/${inbox.id}/drafts/drf_1/attachments/att_1`,
      `/v0/inboxes/${inbox.id}/searches`,
      `/v0/inboxes/${inbox.id}/searches/sch_1`,
      `/v0/inboxes/${inbox.id}/searches/sch_1/messages`,
    ];

    for (const path of nested) {
      // The intruder hits the inbox gate, so every nested route answers with
      // the same "Inbox not found" regardless of what the id points at.
      const denied = await request(path, { headers: headersB });
      expect(denied.status, `${path} must be hidden from another organization`).toBe(404);
      expect(denied.body.message, `${path} must not leak the inbox gate`).toBe('Inbox not found');

      // The owner gets past the gate: a 200, or a 404 that names the missing
      // resource rather than the inbox.
      const allowed = await request(path, { headers: headersA });
      const gated =
        allowed.status === 404 && allowed.body.message === 'Inbox not found';
      expect(gated, `${path} must stay reachable for its owner`).toBe(false);
    }
  });

  it('rejects writes on another organization inbox', async () => {
    const inbox = await createInbox('alice', headersA);
    const { id: messageId } = await seedMessage(inbox.id);

    expect(
      (
        await post(
          `/v0/inboxes/${inbox.id}/messages/send`,
          { to: ['x@example.org'], subject: 'hi', text: 'body' },
          headersB
        )
      ).status
    ).toBe(404);
    expect(
      (
        await patch(
          `/v0/inboxes/${inbox.id}/messages/${messageId}`,
          { addLabels: ['stolen'] },
          headersB
        )
      ).status
    ).toBe(404);
    expect(
      (
        await request(`/v0/inboxes/${inbox.id}/messages/${messageId}`, {
          method: 'DELETE',
          headers: headersB,
        })
      ).status
    ).toBe(404);
    expect(
      (
        await post(
          `/v0/inboxes/${inbox.id}/drafts`,
          { to: ['x@example.org'], subject: 'hi', text: 'body' },
          headersB
        )
      ).status
    ).toBe(404);
    expect(
      (
        await post(
          `/v0/inboxes/${inbox.id}/searches`,
          { name: 'mine', params: { q: 'x' } },
          headersB
        )
      ).status
    ).toBe(404);
  });

  it('keeps one organization inbox out of another inbox list', async () => {
    const inboxA = await createInbox('alice', headersA);
    const inboxB = await createInbox('bob', headersB);

    const forA = await request(`/v0/inboxes/${inboxA.id}/messages`, { headers: headersA });
    expect(forA.body.count).toBe(0);

    // B cannot even confirm that A's inbox exists.
    expect((await request(`/v0/inboxes/${inboxA.id}/messages`, { headers: headersB })).status).toBe(404);
    expect((await request(`/v0/inboxes/${inboxB.id}/messages`, { headers: headersA })).status).toBe(404);
  });
});

describe('Webhook isolation', () => {
  async function createWebhook(headers: Record<string, string>, url: string, inboxIds?: string[]) {
    return post('/v0/webhooks', { url, eventTypes: ['message.sent'], inboxIds }, headers);
  }

  it('lists only the caller organization webhooks', async () => {
    const created = await createWebhook(headersA, 'https://hook.a.example.org/sent');
    expect(created.status).toBe(201);

    expect((await request('/v0/webhooks', { headers: headersA })).body.count).toBe(1);
    expect((await request('/v0/webhooks', { headers: headersB })).body.count).toBe(0);
  });

  it('returns 404 to another organization for get, deliveries, patch and delete', async () => {
    const created = await createWebhook(headersA, 'https://hook.a.example.org/sent');
    const id = created.body.id;

    expect((await request(`/v0/webhooks/${id}`, { headers: headersB })).status).toBe(404);
    expect((await request(`/v0/webhooks/${id}/deliveries`, { headers: headersB })).status).toBe(404);
    expect(
      (await patch(`/v0/webhooks/${id}`, { eventTypes: ['message.received'] }, headersB)).status
    ).toBe(404);
    expect(
      (await request(`/v0/webhooks/${id}`, { method: 'DELETE', headers: headersB })).status
    ).toBe(404);

    expect((await request(`/v0/webhooks/${id}`, { headers: headersA })).status).toBe(200);
  });

  it('refuses to subscribe to another organization inbox', async () => {
    const inbox = await createInbox('alice', headersA);

    const denied = await createWebhook(
      headersB,
      'https://hook.b.example.org/sent',
      [inbox.id]
    );
    expect(denied.status).toBe(400);
    expect(denied.body.errors?.[0]?.field).toBe('inbox_ids');

    // Attaching the inbox from a PATCH is refused the same way.
    const own = await createWebhook(headersB, 'https://hook.b.example.org/sent');
    expect(own.status).toBe(201);
    const patched = await patch(
      `/v0/webhooks/${own.body.id}`,
      { addInboxIds: [inbox.id] },
      headersB
    );
    expect(patched.status).toBe(400);
  });

  it('stores the creating organization on the webhook', async () => {
    const created = await createWebhook(headersA, 'https://hook.a.example.org/sent');
    expect(created.body.organizationId).toBe('org_a');
  });
});

describe('API key isolation', () => {
  it('lists only the caller organization keys', async () => {
    await post('/v0/auth/api-keys', { name: 'a-2' }, headersA);

    const listA = await request('/v0/auth/api-keys', { headers: headersA });
    expect(listA.body.count).toBe(2);

    const listB = await request('/v0/auth/api-keys', { headers: headersB });
    expect(listB.body.count).toBe(1);
    expect(listB.body.data.every((k: { name: string }) => k.name === 'key-b')).toBe(true);
  });

  it('binds a new key to the organization that created it', async () => {
    const created = await post('/v0/auth/api-keys', { name: 'a-2' }, headersA);
    expect(created.status).toBe(201);

    const me = await request('/v0/auth/me', { headers: authHeader(created.body.key) });
    expect(me.body.organization_id).toBe('org_a');
  });

  it('refuses to delete a key owned by another organization', async () => {
    const created = await post('/v0/auth/api-keys', { name: 'a-2' }, headersA);
    const id = created.body.id;

    const denied = await request(`/v0/auth/api-keys/${id}`, {
      method: 'DELETE',
      headers: headersB,
    });
    expect(denied.status).toBe(404);

    // Still there for its owner.
    const listA = await request('/v0/auth/api-keys', { headers: headersA });
    expect(listA.body.data.some((k: { id: string }) => k.id === id)).toBe(true);

    const allowed = await request(`/v0/auth/api-keys/${id}`, {
      method: 'DELETE',
      headers: headersA,
    });
    expect(allowed.status).toBe(200);
  });
});
