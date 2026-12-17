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

  it('downloads a draft attachment by its id', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({
        to: ['user@example.org'],
        subject: 'With file',
        text: 'see attached',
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
    expect(draft.status).toBe(201);

    const attachment = draft.body.attachments[0];
    expect(attachment.id).toMatch(/^att_/);

    const res = await app.fetch(
      new Request(`http://localhost/v0/inboxes/${inboxId}/drafts/${draft.body.id}/attachments/${attachment.id}`, {
        headers,
      }),
      env as never
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="notes.txt"');
    expect(res.headers.get('Content-Length')).toBe('9');
    expect(await res.text()).toBe('file body');
  });

  it('honours the inline disposition of a draft attachment', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({
        to: ['user@example.org'],
        subject: 'Inline',
        text: 'logo attached',
        attachments: [
          {
            filename: 'logo.png',
            contentType: 'image/png',
            contentDisposition: 'inline',
            content: Buffer.from('png').toString('base64'),
          },
        ],
      }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(draft.status).toBe(201);

    const res = await app.fetch(
      new Request(
        `http://localhost/v0/inboxes/${inboxId}/drafts/${draft.body.id}/attachments/${draft.body.attachments[0].id}`,
        { headers }
      ),
      env as never
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Disposition')).toBe('inline; filename="logo.png"');
  });

  it('falls back to the filename for drafts stored without attachment ids', async () => {
    // A draft written before attachments carried ids
    const now = Date.now();
    await env.DB._client.execute({
      sql: `INSERT INTO drafts (id, inbox_id, to_, subject, text, attachments, labels, created_at, updated_at)
            VALUES ('dft_legacy', ?, '["user@example.org"]', 'Legacy', 'hi', ?, '["draft"]', ?, ?)`,
      args: [
        inboxId,
        JSON.stringify([
          { filename: 'my notes.txt', contentType: 'text/plain', content: Buffer.from('legacy').toString('base64') },
        ]),
        now,
        now,
      ],
    });

    const res = await app.fetch(
      new Request(
        `http://localhost/v0/inboxes/${inboxId}/drafts/dft_legacy/attachments/${encodeURIComponent('my notes.txt')}`,
        { headers }
      ),
      env as never
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/plain');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="my notes.txt"');
    expect(await res.text()).toBe('legacy');
  });

  it('returns 404 for an unknown attachment or another inbox\'s draft', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({
        to: ['user@example.org'],
        subject: 'One file',
        text: 'x',
        attachments: [
          { filename: 'notes.txt', contentType: 'text/plain', content: Buffer.from('x').toString('base64') },
        ],
      }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(draft.status).toBe(201);
    const attachmentId = draft.body.attachments[0].id;

    const unknown = await request(
      env,
      `/v0/inboxes/${inboxId}/drafts/${draft.body.id}/attachments/att_missing`,
      { headers }
    );
    expect(unknown.status).toBe(404);

    const otherInbox = await request(env, '/v0/inboxes', {
      ...json({ username: 'other' }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    const wrongInbox = await request(
      env,
      `/v0/inboxes/${otherInbox.body.id}/drafts/${draft.body.id}/attachments/${attachmentId}`,
      { headers }
    );
    expect(wrongInbox.status).toBe(404);
  });

  it('keeps attachment ids across a PATCH that echoes them back', async () => {
    const draft = await request(env, `/v0/inboxes/${inboxId}/drafts`, {
      ...json({
        to: ['user@example.org'],
        subject: 'Editable',
        text: 'v1',
        attachments: [
          { filename: 'notes.txt', contentType: 'text/plain', content: Buffer.from('v1').toString('base64') },
        ],
      }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(draft.status).toBe(201);
    const originalId = draft.body.attachments[0].id;

    const patched = await request(env, `/v0/inboxes/${inboxId}/drafts/${draft.body.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'v2',
        attachments: draft.body.attachments,
      }),
    });
    expect(patched.status).toBe(200);
    expect(patched.body.attachments[0].id).toBe(originalId);

    const res = await app.fetch(
      new Request(`http://localhost/v0/inboxes/${inboxId}/drafts/${draft.body.id}/attachments/${originalId}`, {
        headers,
      }),
      env as never
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('v1');
  });

});
