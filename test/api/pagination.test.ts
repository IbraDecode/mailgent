// Pagination of the list endpoints: every page is reachable through
// `next_page_token` / `page_token`, pages never overlap or skip rows (even
// when several rows share a timestamp), and a malformed token is a 400.
import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/index';
import { createTestEnv, seedApiKey, authHeader } from '../helpers/env';

type TestEnv = Awaited<ReturnType<typeof createTestEnv>>;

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

beforeEach(async () => {
  env = await createTestEnv();
  const { key } = await seedApiKey(env);
  headers = authHeader(key);
});

// Verified domain + inbox, one domain per inbox (domains are globally unique).
async function createInbox(username: string, domainName: string) {
  const domain = await request(env, '/v0/domains', {
    ...json({ name: domainName }),
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
  await request(env, `/v0/domains/${domain.body.id}`, {
    method: 'PATCH',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'verified' }),
  });
  const res = await request(env, '/v0/inboxes', {
    ...json({ username, domain: domainName }),
    headers: { ...headers, 'Content-Type': 'application/json' },
  });
  return res.body as { id: string };
}

const BASE_TS = 1_700_000_000_000;

// One thread + one message per row, with a controlled timestamp so the
// expected page order is deterministic (or deliberately colliding).
async function seedMessages(
  env: TestEnv,
  inboxId: string,
  count: number,
  opts: { prefix?: string; sameTimestamp?: boolean } = {}
) {
  const prefix = opts.prefix ?? 'p';
  for (let i = 1; i <= count; i++) {
    const ts = opts.sameTimestamp ? BASE_TS : BASE_TS + i * 1000;
    const id = `msg_${prefix}_${i}`;
    const threadId = `thr_${prefix}_${i}`;
    await env.DB._client.execute({
      sql: 'INSERT INTO threads (id, inbox_id, subject, last_message_at, created_at) VALUES (?, ?, ?, ?, ?)',
      args: [threadId, inboxId, `Subject ${i}`, ts, ts],
    });
    await env.DB._client.execute({
      sql: `INSERT INTO messages (id, thread_id, inbox_id, message_id, from_, to_, cc, subject, body_r2_key,
              attachments, extracted_text, labels, direction, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        threadId,
        inboxId,
        `<${id}@page.test>`,
        'alice@example.org',
        JSON.stringify([`agent@example.org`]),
        null,
        `Subject ${i}`,
        `messages/${id}`,
        null,
        `body ${i}`,
        '["received"]',
        'inbound',
        ts,
        ts,
      ],
    });
  }
}

// Follow next_page_token until it stops, returning each page's ids.
async function pageThrough(
  env: TestEnv,
  path: string,
  limit: number
): Promise<{ pages: string[][]; tokens: (string | null | undefined)[] }> {
  const pages: string[][] = [];
  const tokens: (string | null | undefined)[] = [];
  let token: string | undefined;
  for (let guard = 0; guard < 25; guard++) {
    const query = `limit=${limit}${token ? `&page_token=${encodeURIComponent(token)}` : ''}`;
    const res = await request(env, `${path}${path.includes('?') ? '&' : '?'}${query}`, { headers });
    expect(res.status).toBe(200);
    pages.push(res.body.data.map((row: { id: string }) => row.id));
    tokens.push(res.body.next_page_token);
    token = res.body.next_page_token ?? undefined;
    if (!token) return { pages, tokens };
  }
  throw new Error('pagination did not terminate');
}

describe('Message list pagination', () => {
  it('walks every message exactly once, newest first', async () => {
    const inbox = await createInbox('pager', 'page.test');
    await seedMessages(env, inbox.id, 5);

    const { pages, tokens } = await pageThrough(env, `/v0/inboxes/${inbox.id}/messages`, 2);

    expect(pages).toEqual([
      ['msg_p_5', 'msg_p_4'],
      ['msg_p_3', 'msg_p_2'],
      ['msg_p_1'],
    ]);
    expect(tokens).toHaveLength(3);
    expect(tokens[2]).toBeFalsy();
    expect(pages.flat()).toHaveLength(5);
  });

  it('keeps pages stable when every message shares a timestamp', async () => {
    const inbox = await createInbox('ties', 'ties.test');
    await seedMessages(env, inbox.id, 4, { prefix: 'tie', sameTimestamp: true });

    const { pages } = await pageThrough(env, `/v0/inboxes/${inbox.id}/messages`, 2);
    const seen = pages.flat();

    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
    // Ties are broken by id, so the order is still deterministic.
    expect(seen).toEqual(['msg_tie_4', 'msg_tie_3', 'msg_tie_2', 'msg_tie_1']);
  });

  it('pages in ascending order too', async () => {
    const inbox = await createInbox('ascending', 'asc.test');
    await seedMessages(env, inbox.id, 5);

    const { pages } = await pageThrough(env, `/v0/inboxes/${inbox.id}/messages`, 2);
    expect(pages.flat()).toEqual(['msg_p_5', 'msg_p_4', 'msg_p_3', 'msg_p_2', 'msg_p_1']);

    const first = await request(env, `/v0/inboxes/${inbox.id}/messages?limit=2&ascending=true`, { headers });
    const second = await request(env, `/v0/inboxes/${inbox.id}/messages?limit=2&ascending=true&page_token=${encodeURIComponent(first.body.next_page_token)}`, { headers });
    expect(first.body.data.map((m: { id: string }) => m.id)).toEqual(['msg_p_1', 'msg_p_2']);
    expect(second.body.data.map((m: { id: string }) => m.id)).toEqual(['msg_p_3', 'msg_p_4']);
  });

  it('returns no token when everything fits on one page', async () => {
    const inbox = await createInbox('single', 'single.test');
    await seedMessages(env, inbox.id, 3);

    const res = await request(env, `/v0/inboxes/${inbox.id}/messages?limit=100`, { headers });
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(3);
    expect(res.body.next_page_token).toBeFalsy();
  });

  it('rejects a malformed page token with 400 instead of restarting', async () => {
    const inbox = await createInbox('badtoken', 'bad.test');
    await seedMessages(env, inbox.id, 2);

    const garbage = await request(env, `/v0/inboxes/${inbox.id}/messages?page_token=%%%not-base64%%%`, { headers });
    expect(garbage.status).toBe(400);
    expect(garbage.body.name).toBe('ValidationError');
    expect(garbage.body.errors[0].field).toBe('page_token');

    // Valid base64, wrong shape: still a client error, not a silent page one.
    const wrongShape = btoa(JSON.stringify({ key: 'not-a-number', id: 1 }));
    const res = await request(env, `/v0/inboxes/${inbox.id}/messages?page_token=${encodeURIComponent(wrongShape)}`, { headers });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].field).toBe('page_token');
  });
});

describe('Thread list pagination', () => {
  it('walks every thread exactly once, most recent first', async () => {
    const inbox = await createInbox('threadpager', 'threads.test');
    await seedMessages(env, inbox.id, 5);

    const { pages, tokens } = await pageThrough(env, `/v0/inboxes/${inbox.id}/threads`, 2);

    expect(pages).toEqual([
      ['thr_p_5', 'thr_p_4'],
      ['thr_p_3', 'thr_p_2'],
      ['thr_p_1'],
    ]);
    expect(tokens[2]).toBeFalsy();
  });

  it('rejects a malformed page token with 400', async () => {
    const inbox = await createInbox('threadbad', 'threadbad.test');
    await seedMessages(env, inbox.id, 1);

    const res = await request(env, `/v0/inboxes/${inbox.id}/threads?page_token=zzz`, { headers });
    expect(res.status).toBe(400);
    expect(res.body.errors[0].field).toBe('page_token');
  });
});

describe('Inbox list pagination', () => {
  it('returns a token and finishes on the next page', async () => {
    const a = await createInbox('one', 'one.test');
    const b = await createInbox('two', 'two.test');
    const c = await createInbox('three', 'three.test');

    const first = await request(env, '/v0/inboxes?limit=2', { headers });
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(2);
    expect(first.body.next_page_token).toBeTruthy();

    const second = await request(
      env,
      `/v0/inboxes?limit=2&page_token=${encodeURIComponent(first.body.next_page_token)}`,
      { headers }
    );
    expect(second.status).toBe(200);
    expect(second.body.data).toHaveLength(1);
    expect(second.body.next_page_token).toBeFalsy();

    const seen = [...first.body.data, ...second.body.data].map((i: { id: string }) => i.id);
    expect(new Set(seen).size).toBe(3);
    expect(seen.sort()).toEqual([a.id, b.id, c.id].sort());
  });
});

describe('Saved search run pagination', () => {
  it('honours page_token on the saved-search results', async () => {
    const inbox = await createInbox('saved', 'saved.test');
    await seedMessages(env, inbox.id, 4);

    const created = await request(env, `/v0/inboxes/${inbox.id}/searches`, {
      ...json({ name: 'all', params: {} }),
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    expect(created.status).toBe(201);

    const { pages } = await pageThrough(
      env,
      `/v0/inboxes/${inbox.id}/searches/${created.body.id}/messages`,
      3
    );

    expect(pages).toEqual([
      ['msg_p_4', 'msg_p_3', 'msg_p_2'],
      ['msg_p_1'],
    ]);
  });
});
