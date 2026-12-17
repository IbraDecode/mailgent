// End-to-end tests against a real `wrangler dev` (miniflare) server.
//
// Unlike the unit tests, nothing here is stubbed: the worker runs in workerd
// with a local D1 database (migrations applied to a throwaway directory) and
// the HTTP API is exercised over the network.
//
// Run with: npm run test:e2e
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const projectRoot = process.cwd();
const DB_NAME = 'mailgent-db';

let persistDir: string;
let devServer: ChildProcess | undefined;
let serverLogs = '';
let baseUrl = '';
let apiKey = '';

// Ask the OS for a free port so parallel runs (and local dev servers) never clash.
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(timeoutMs = 90_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (devServer?.exitCode !== null && devServer?.exitCode !== undefined) {
      throw new Error(`wrangler dev exited early (${devServer.exitCode})\n${serverLogs}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // Server not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`wrangler dev did not become ready in ${timeoutMs}ms\n${serverLogs}`);
}

async function stopDevServer(): Promise<void> {
  const child = devServer;
  if (!child || child.exitCode !== null) return;
  devServer = undefined;

  await new Promise<void>((resolve) => {
    const force = setTimeout(() => {
      child.kill('SIGKILL');
    }, 10_000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

interface ApiResponse {
  status: number;
  body: any;
}

// Authenticated request helper; the API key is attached once it exists.
async function api(path: string, init: RequestInit = {}): Promise<ApiResponse> {
  const headers = new Headers(init.headers);
  if (apiKey) headers.set('Authorization', `Bearer ${apiKey}`);
  if (init.body) headers.set('Content-Type', 'application/json');

  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body };
}

const post = (path: string, body: unknown) =>
  api(path, { method: 'POST', body: JSON.stringify(body) });

beforeAll(async () => {
  persistDir = mkdtempSync(join(tmpdir(), 'mailgent-e2e-'));
  const wranglerEnv = { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' };

  // Build the local D1 database from the real migrations
  execFileSync(
    'npx',
    ['wrangler', 'd1', 'migrations', 'apply', DB_NAME, '--local', '--persist-to', persistDir],
    { cwd: projectRoot, env: wranglerEnv, stdio: 'pipe' }
  );

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;

  devServer = spawn(
    'npx',
    ['wrangler', 'dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', persistDir],
    { cwd: projectRoot, env: wranglerEnv, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  devServer.stdout?.on('data', (chunk) => (serverLogs += chunk));
  devServer.stderr?.on('data', (chunk) => (serverLogs += chunk));

  await waitForHealth();

  // Bootstrap the first API key (the only unauthenticated auth route)
  const bootstrap = await fetch(`${baseUrl}/v0/auth/api-keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'e2e' }),
  });
  if (bootstrap.status !== 201) {
    throw new Error(`API key bootstrap failed (${bootstrap.status}): ${await bootstrap.text()}`);
  }
  apiKey = ((await bootstrap.json()) as { key: string }).key;
}, 180_000);

afterAll(async () => {
  await stopDevServer();
  if (persistDir) rmSync(persistDir, { recursive: true, force: true });
});

describe('Mailgent E2E (wrangler dev)', () => {
  it('serves the health check', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', version: '0.1.0' });
  });

  it('requires authentication for the API', async () => {
    const res = await fetch(`${baseUrl}/v0/inboxes`);
    expect(res.status).toBe(401);
  });

  it('identifies the organization behind the API key', async () => {
    const me = await api('/v0/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.organization_id).toBe('default');
    expect(me.body.api_key_id).toBeTruthy();
  });

  it('creates an inbox and a draft over HTTP', async () => {
    const inbox = await post('/v0/inboxes', { username: 'e2e' });
    expect(inbox.status).toBe(201);
    expect(inbox.body.email).toBe('e2e@mailgent.local');

    const list = await api('/v0/inboxes');
    expect(list.body.data.some((i: any) => i.id === inbox.body.id)).toBe(true);

    const draft = await post(`/v0/inboxes/${inbox.body.id}/drafts`, {
      to: ['user@example.org'],
      subject: 'E2E draft',
      text: 'hello from the E2E suite',
    });
    expect(draft.status).toBe(201);

    const drafts = await api(`/v0/inboxes/${inbox.body.id}/drafts`);
    expect(drafts.body.count).toBe(1);
    expect(drafts.body.data[0].subject).toBe('E2E draft');
  });

  it('returns the DNS records of a domain and deletes it', async () => {
    const created = await post('/v0/domains', { name: 'e2e.example.com' });
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('pending');

    const dns = await api(`/v0/domains/${created.body.id}/dns`);
    expect(dns.status).toBe(200);
    const txt = dns.body.records.find((r: any) => r.name.startsWith('_mailgent.'));
    expect(txt.content).toMatch(/^mailgent-verify=[0-9a-f]{32}$/);

    const del = await api(`/v0/domains/${created.body.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
  });

  it('creates, lists and deletes a webhook', async () => {
    const created = await post('/v0/webhooks', {
      url: 'https://example.org/e2e-hook',
      eventTypes: ['message.received'],
    });
    expect(created.status).toBe(201);
    expect(created.body.secret).toMatch(/^[0-9a-f]{64}$/);

    const list = await api('/v0/webhooks');
    expect(list.body.data.some((w: any) => w.id === created.body.id)).toBe(true);

    const del = await api(`/v0/webhooks/${created.body.id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
  });

  it('returns 404 for unknown routes', async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(404);
  });
});
