// Drafts: creating with the `body` alias, sending without a request body and
// rejecting a draft that has nothing to send.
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
let headers: Record<string, string>;
let inboxId: string;

beforeEach(async () => {
  env = await createTestEnv();
  const { key } = await seedApiKey(env);
  headers = authHeader(key);

  const inbox = await request(env, '/v0/inboxes', {
    ...json({ username: 'drafts' }),
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
  expect(inbox.status).toBe(201);
  inboxId = inbox.body.id;
});

describe('Drafts', () => {
  it('accepts body as an alias for text', async () => {
    const res = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({ to: ['user@example.org'], subject: 'Hi', body: 'hello there' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });

    expect(res.status).toBe(201);
    expect(res.body.text).toBe('hello there');
    expect(res.body.html).toBeNull();
  });

  it('sends a draft with no request body', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({ to: ['user@example.org'], subject: 'Hello', text: 'Hi' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(draft.status).toBe(201);

    const sent = await request(env, `/v0/inboxes/${inboxId}/drafts/${draft.body.id}/send`, {
      method: 'POST',
      headers,
    });

    expect(sent.status).toBe(201);
    expect(sent.body.message_id).toBeTruthy();
    expect(sent.body.delivered).toBe(false);

    // the draft is gone and the message is in the inbox
    const drafts = await request(env, `/v0/inboxes/${inboxId}/drafts`, { headers });
    expect(drafts.body.count).toBe(0);

    const messages = await request(env, `/v0/inboxes/${inboxId}/messages`, { headers });
    expect(messages.body.count).toBe(1);
    expect(messages.body.data[0].subject).toBe('Hello');
  });

  it('delivers a draft cc and bcc to the send_email binding', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({
        to: ['user@example.org'],
        cc: ['carol@example.net'],
        bcc: 'dave@example.net',
        subject: 'Copies',
        text: 'hello',
      }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(draft.status).toBe(201);

    const send = vi.fn().mockResolvedValue({ messageId: 'cf-1' });
    (env as Record<string, unknown>).SEND_EMAIL = { send };

    const sent = await request(env, `/v0/inboxes/${inboxId}/drafts/${draft.body.id}/send`, {
      method: 'POST',
      headers,
    });

    expect(sent.status).toBe(201);
    expect(sent.body.delivered).toBe(true);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['user@example.org'],
        cc: ['carol@example.net'],
        bcc: ['dave@example.net'],
      })
    );
  });

  it('refuses to send a draft with no content', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({ to: ['user@example.org'], subject: 'Empty' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(draft.status).toBe(201);
    expect(draft.body.text).toBeNull();

    const sent = await request(env, `/v0/inboxes/${inboxId}/drafts/${draft.body.id}/send`, {
      method: 'POST',
      headers,
    });

    expect(sent.status).toBe(400);
    expect(sent.body.name).toBe('ValidationError');

    // still a draft, nothing was sent
    const drafts = await request(env, `/v0/inboxes/${inboxId}/drafts`, { headers });
    expect(drafts.body.count).toBe(1);
    const messages = await request(env, `/v0/inboxes/${inboxId}/messages`, { headers });
    expect(messages.body.count).toBe(0);
  });

});
