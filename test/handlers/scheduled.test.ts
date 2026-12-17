// Tests for scheduled delivery (cron handler) and the draft send flow.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { processScheduled, nextRetryDelay } from '../../src/handlers/scheduled';
import { createTestEnv, seedApiKey, authHeader, type TestEnv } from '../helpers/env';
import app from '../../src/index';

let env: TestEnv;
let headers: Record<string, string>;
let inboxId: string;

beforeEach(async () => {
  env = await createTestEnv();
  const { key } = await seedApiKey(env);
  headers = { ...authHeader(key), 'Content-Type': 'application/json' };
  await env.DB._client.execute({
    sql: 'INSERT INTO inboxes (id, username, domain, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    args: ['ibx_s', 'agent', 'example.com', 'active', Date.now(), Date.now()],
  });
  inboxId = 'ibx_s';
});

afterEach(() => {
  vi.restoreAllMocks();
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

async function insertScheduledMessage(scheduledFor: number) {
  await env.DB._client.execute({
    sql: `INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at) VALUES ('thr_s', ?, 'S', ?, ?)`,
    args: [inboxId, Date.now(), Date.now()],
  });
  await env.DB._client.execute({
    sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, subject, body_r2_key,
            labels, direction, scheduled_for, created_at, updated_at)
          VALUES ('msg_s', 'thr_s', ?, '<m1@example.com>', 'agent@example.com', '["user@example.org"]',
            'Scheduled', 'messages/m1', '["scheduled"]', 'outbound', ?, ?, ?)`,
    args: [inboxId, scheduledFor, Date.now(), Date.now()],
  });
}

describe('Scheduled delivery', () => {
  it('sends a due scheduled message and marks it sent', async () => {
    await insertScheduledMessage(Date.now() - 1000);
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    (env as Record<string, unknown>).SEND_EMAIL = { send };

    const result = await processScheduled(env);

    expect(result.messages).toBe(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ from: 'agent@example.com', to: ['user@example.org'] })
    );
    const row = await env.DB._client.execute('SELECT scheduled_for, labels FROM messages WHERE id = ?', ['msg_s']);
    expect(row.rows[0].scheduled_for).toBeNull();
    expect(JSON.parse(String(row.rows[0].labels))).toContain('sent');
  });

  it('delivers a scheduled message with its cc and bcc recipients', async () => {
    const now = Date.now();
    await env.DB._client.execute({
      sql: `INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at)
            VALUES ('thr_sc', ?, 'SC', ?, ?)`,
      args: [inboxId, now, now],
    });
    await env.DB._client.execute({
      sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, cc, bcc, subject,
              body_r2_key, labels, direction, scheduled_for, created_at, updated_at)
            VALUES ('msg_sc', 'thr_sc', ?, '<m2@example.com>', 'agent@example.com', '["user@example.org"]',
              '["carol@example.net"]', '["dave@example.net"]', 'Copied', 'messages/m2',
              '["scheduled"]', 'outbound', ?, ?, ?)`,
      args: [inboxId, now - 1000, now, now],
    });
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    (env as Record<string, unknown>).SEND_EMAIL = { send };

    const result = await processScheduled(env);

    expect(result.messages).toBe(1);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ['user@example.org'],
        cc: ['carol@example.net'],
        bcc: ['dave@example.net'],
      })
    );
  });

  it('leaves a future scheduled message untouched', async () => {
    await insertScheduledMessage(Date.now() + 60 * 60 * 1000);

    const result = await processScheduled(env);

    expect(result.messages).toBe(0);
    const row = await env.DB._client.execute('SELECT scheduled_for FROM messages WHERE id = ?', ['msg_s']);
    expect(row.rows[0].scheduled_for).not.toBeNull();
  });

  it('sends a due draft and deletes it', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO drafts (id, inbox_id, to_, subject, text, send_at, labels, created_at, updated_at)
            VALUES ('dft_s', ?, '["user@example.org"]', 'Due draft', 'body', ?, '["draft"]', ?, ?)`,
      args: [inboxId, Date.now() - 1000, Date.now(), Date.now()],
    });

    const result = await processScheduled(env);

    expect(result.drafts).toBe(1);
    const drafts = await env.DB._client.execute('SELECT COUNT(*) AS n FROM drafts');
    expect(Number(drafts.rows[0].n)).toBe(0);
    const messages = await env.DB._client.execute("SELECT COUNT(*) AS n FROM messages WHERE direction = 'outbound'");
    expect(Number(messages.rows[0].n)).toBe(1);
  });

  it('counts a failing item, records it and retries with backoff', async () => {
    await insertScheduledMessage(Date.now() - 1000);
    const send = vi.fn().mockRejectedValue(new Error('upstream down'));
    (env as Record<string, unknown>).SEND_EMAIL = { send };

    const first = await processScheduled(env);
    expect(first.failed).toBe(1);
    expect(first.messages).toBe(0);

    const failure = await env.DB._client.execute(
      'SELECT item_id, item_type, attempts, error, next_attempt_at FROM scheduled_failures'
    );
    expect(failure.rows).toHaveLength(1);
    expect(failure.rows[0].item_id).toBe('msg_s');
    expect(failure.rows[0].item_type).toBe('message');
    expect(Number(failure.rows[0].attempts)).toBe(1);
    expect(String(failure.rows[0].error)).toBe('upstream down');
    expect(Number(failure.rows[0].next_attempt_at)).toBeGreaterThan(Date.now());

    // The scheduled message is untouched and not retried before the backoff ends
    const row = await env.DB._client.execute('SELECT scheduled_for FROM messages WHERE id = ?', ['msg_s']);
    expect(row.rows[0].scheduled_for).not.toBeNull();
    const second = await processScheduled(env);
    expect(second.failed).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retries once the backoff has elapsed and clears the failure on success', async () => {
    await insertScheduledMessage(Date.now() - 1000);
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('temporary'))
      .mockResolvedValueOnce({ messageId: 'cf' });
    (env as Record<string, unknown>).SEND_EMAIL = { send };

    expect((await processScheduled(env)).failed).toBe(1);

    // Pretend the backoff has passed
    await env.DB._client.execute('UPDATE scheduled_failures SET next_attempt_at = ?', [Date.now() - 1]);

    const retry = await processScheduled(env);
    expect(retry.messages).toBe(1);
    expect(retry.failed).toBe(0);
    const failures = await env.DB._client.execute('SELECT COUNT(*) AS n FROM scheduled_failures');
    expect(Number(failures.rows[0].n)).toBe(0);
    const row = await env.DB._client.execute('SELECT scheduled_for FROM messages WHERE id = ?', ['msg_s']);
    expect(row.rows[0].scheduled_for).toBeNull();
  });

  it('stops retrying an item after the maximum attempts', async () => {
    await insertScheduledMessage(Date.now() - 1000);
    (env as Record<string, unknown>).SEND_EMAIL = { send: vi.fn().mockRejectedValue(new Error('permanent')) };

    await processScheduled(env);
    await env.DB._client.execute(
      'UPDATE scheduled_failures SET attempts = 8, next_attempt_at = NULL'
    );

    // No next_attempt_at means the item is neither retried nor lost
    const result = await processScheduled(env);
    expect(result.failed).toBe(0);
    const failure = await env.DB._client.execute('SELECT attempts FROM scheduled_failures');
    expect(Number(failure.rows[0].attempts)).toBe(8);
  });

  it('records failures for drafts too and keeps the draft', async () => {
    await env.DB._client.execute({
      sql: `INSERT INTO drafts (id, inbox_id, to_, subject, text, send_at, labels, created_at, updated_at)
            VALUES ('dft_f', ?, '["user@example.org"]', 'Due draft', 'body', ?, '["draft"]', ?, ?)`,
      args: [inboxId, Date.now() - 1000, Date.now(), Date.now()],
    });
    // Draft sending writes to storage before delivery; make that step fail
    const storage = (env as Record<string, unknown>).STORAGE as { putMessageBody: () => Promise<string> };
    vi.spyOn(storage, 'putMessageBody').mockRejectedValueOnce(new Error('bucket unavailable'));

    const result = await processScheduled(env);

    expect(result.failed).toBe(1);
    expect(result.drafts).toBe(0);
    const drafts = await env.DB._client.execute('SELECT COUNT(*) AS n FROM drafts');
    expect(Number(drafts.rows[0].n)).toBe(1);
    const failure = await env.DB._client.execute("SELECT item_type, error FROM scheduled_failures WHERE item_id = 'dft_f'");
    expect(failure.rows[0].item_type).toBe('draft');
    expect(String(failure.rows[0].error)).toBe('bucket unavailable');
  });
});

describe('Retry backoff', () => {
  it('backs off exponentially and gives up after the max attempts', () => {
    expect(nextRetryDelay(1)).toBe(60_000);
    expect(nextRetryDelay(2)).toBe(120_000);
    expect(nextRetryDelay(4)).toBe(8 * 60_000);
    // Capped at one hour
    expect(nextRetryDelay(7)).toBe(60 * 60_000);
    expect(nextRetryDelay(8)).toBeUndefined();
    expect(nextRetryDelay(20)).toBeUndefined();
  });
});

describe('Scheduling through the API', () => {
  it('runs the scheduled work from the manual endpoint', async () => {
    await insertScheduledMessage(Date.now() - 1000);

    const res = await request('/scheduled', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, messages: 1, drafts: 0, failed: 0 });
    const row = await env.DB._client.execute('SELECT scheduled_for FROM messages WHERE id = ?', ['msg_s']);
    expect(row.rows[0].scheduled_for).toBeNull();
  });

  it('accepts scheduledFor and does not deliver immediately', async () => {
    const res = await request(`/v0/inboxes/${inboxId}/messages/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        to: ['user@example.org'],
        subject: 'Later',
        text: 'hi',
        scheduledFor: Date.now() + 3600_000,
      }),
    });

    expect(res.status).toBe(201);
    expect(res.body.scheduled).toBe(true);
    const row = await env.DB._client.execute('SELECT scheduled_for, labels FROM messages');
    expect(row.rows[0].scheduled_for).not.toBeNull();
    expect(JSON.parse(String(row.rows[0].labels))).toContain('scheduled');
  });

  it('rejects an invalid scheduledFor', async () => {
    const res = await request(`/v0/inboxes/${inboxId}/messages/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: ['user@example.org'], subject: 'Bad', text: 'x', scheduledFor: 'not-a-date' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('Draft send', () => {
  it('sends a draft through the API', async () => {
    const created = await request(`/v0/inboxes/${inboxId}/drafts`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: ['user@example.org'], subject: 'D', text: 'x' }),
    });
    const draftId = created.body.id;

    const sent = await request(`/v0/inboxes/${inboxId}/drafts/${draftId}/send`, {
      method: 'POST',
      headers,
      body: '{}',
    });

    expect(sent.status).toBe(201);
    expect(sent.body.message_id).toBeTruthy();
    const drafts = await env.DB._client.execute('SELECT COUNT(*) AS n FROM drafts');
    expect(Number(drafts.rows[0].n)).toBe(0);
  });
});
