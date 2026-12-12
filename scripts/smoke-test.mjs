// Smoke test against a running Mailgent deployment.
//
// Usage:
//   MAILGENT_API_KEY=... node scripts/smoke-test.mjs [https://mailgent.example.workers.dev]
//
// Verifies: health, identity, inbox creation, message send and mailbox export.

const base = (process.argv[2] || 'https://mailgent.ibraramdan376.workers.dev').replace(/\/+$/, '');
const key = process.env.MAILGENT_API_KEY;

const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
let failures = 0;

function check(label, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures++;
}

async function main() {
  const health = await fetch(`${base}/health`);
  check('health', health.ok, `${health.status}`);

  if (!key) {
    console.log('MAILGENT_API_KEY not set: skipping the authenticated checks');
    process.exit(failures ? 1 : 0);
  }

  const me = await fetch(`${base}/v0/auth/me`, { headers });
  check('identity', me.ok, `${me.status}`);

  const username = `smoke-${Date.now().toString(36)}`;
  const created = await fetch(`${base}/v0/inboxes`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username }),
  });
  check('create inbox', created.status === 201, `${created.status}`);
  const inbox = await created.json();

  if (inbox.id) {
    const sent = await fetch(`${base}/v0/inboxes/${inbox.id}/messages/send`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: ['smoke@example.org'], subject: 'smoke', text: 'ping' }),
    });
    check('send message', sent.status === 201, `${sent.status}`);

    const exported = await fetch(`${base}/v0/inboxes/${inbox.id}/messages/export`, { headers });
    const lines = (await exported.text()).trim().split('\n').filter(Boolean);
    check('export mailbox', exported.ok && lines.length === 1, `${lines.length} message(s)`);

    await fetch(`${base}/v0/inboxes/${inbox.id}`, { method: 'DELETE', headers });
  }

  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
