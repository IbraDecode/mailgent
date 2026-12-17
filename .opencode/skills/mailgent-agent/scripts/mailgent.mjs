#!/usr/bin/env node
// mailgent.mjs - a dependency-free CLI for a running Mailgent deployment.
//
// Give an agent a mailbox in one command:
//   node mailgent.mjs inbox create --username signup-abc --domain example.com
//   node mailgent.mjs wait --inbox ibx_... --timeout 180
//
// Connection (first match wins):
//   --url / --key flags, MAILGENT_URL / MAILGENT_API_KEY, MAILGENT_KEY_FILE,
//   ~/.config/mailgent/config.json ({ "url": "...", "key": "..." } or
//   { "keyFile": "..." }).
//
// Output is JSON on stdout; errors are JSON on stderr with a non-zero exit.

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';

const DEFAULT_URL = 'https://mailgent.ibraramdan376.workers.dev';
const USER_AGENT = 'mailgent-agent-cli/1.0';

function usage() {
  console.log(`mailgent.mjs - talk to a running Mailgent deployment

Connection:
  --base-url <url>     base URL (default $MAILGENT_URL or ${DEFAULT_URL})
  --key <key>          API key (default $MAILGENT_API_KEY)
  --key-file <path>    read the key from a file (default $MAILGENT_KEY_FILE)
  Config file: ~/.config/mailgent/config.json

Commands:
  whoami                         current organization and key
  health                         worker health

  domains                        list domains
  domain add <name>              register a domain (pending)
  domain get <id>                domain details
  domain dns <id>                DNS records to publish
  domain verify <id>             verify via DNS-over-HTTPS
  domain rm <id>                 delete a domain (fails while inboxes use it)

  inboxes                        list inboxes
  inbox create --username U [--domain D] [--display-name N]
  inbox get <id>
  inbox rm <id>

  messages --inbox <id> [--limit N] [--q Q] [--label L] [--from F] [--to T]
           [--subject S] [--after MS|ISO] [--before MS|ISO] [--thread-id T]
           [--ascending]
  message <messageId> --inbox <id>
  send --inbox <id> --to A[,B] --subject S [--text T] [--html H]
       [--cc C] [--bcc C] [--reply-to R] [--attach FILE]...
       [--scheduled-for ISO]
  reply <messageId> --inbox <id> --text T [--html H]
  wait --inbox <id> [--timeout 120] [--interval 3] [--q Q] [--after MS]
  export --inbox <id> [--out FILE]
  import --inbox <id> --file FILE
  raw <messageId> --inbox <id> [--out FILE]
  attachment <attachmentId> --inbox <id> --message <messageId> [--out FILE]
  attachment-url <attachmentId> --inbox <id> --message <messageId> [--expires 3600]

  drafts --inbox <id>
  threads --inbox <id>
  searches --inbox <id>

  webhooks                       list webhooks
  webhook create --url U --events message.received,message.sent [--inbox ID]...
  webhook deliveries <id>
  webhook rm <id>

  request <METHOD> <PATH> [--data JSON|@file] [--content-type TYPE]
                                 call any endpoint, e.g. POST /v0/inboxes

Examples:
  node mailgent.mjs inbox create --username signup-7f3a --domain example.com
  node mailgent.mjs wait --inbox ibx_123 --timeout 180
  node mailgent.mjs send --inbox ibx_123 --to user@example.org \\
    --subject "Hello" --text "Hi"
  node mailgent.mjs request GET /v0/inboxes
  node mailgent.mjs request POST /v0/inboxes \\
    --data '{"username":"x","domain":"example.com"}'

Exit codes: 0 ok, 1 API/validation error, 2 wait timeout.`);
}

// Global flags may appear before the command; find the first bare token and
// leave every other argument for the command parser.
function splitCommand(argv) {
  const valueFlags = new Set(['base-url', 'key', 'key-file']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const name = arg.slice(2).split('=')[0];
      if (!arg.includes('=') && valueFlags.has(name)) i++;
      continue;
    }
    return { command: arg, rest: [...argv.slice(0, i), ...argv.slice(i + 1)] };
  }
  return { command: undefined, rest: argv };
}

function parse(argv) {
  const flags = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }

    const [name, inline] = arg.slice(2).split('=');
    let value = inline;
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i++;
      } else {
        value = true;
      }
    }

    if (flags[name] === undefined) flags[name] = value;
    else if (Array.isArray(flags[name])) flags[name].push(value);
    else flags[name] = [flags[name], value];
  }

  return { flags, positionals };
}

function asArray(value) {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function loadConfig() {
  const dir = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  try {
    return JSON.parse(readFileSync(join(dir, 'mailgent', 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

function resolveKey(flags, config) {
  const inline = flags.key ?? process.env.MAILGENT_API_KEY ?? config.key;
  if (inline && inline !== true) return String(inline).trim();

  const file = flags['key-file'] ?? process.env.MAILGENT_KEY_FILE ?? config.keyFile;
  if (file && file !== true) {
    return readFileSync(String(file), 'utf8').trim();
  }
  return '';
}

function mimeFor(file) {
  const types = {
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.json': 'application/json',
    '.html': 'text/html',
    '.pdf': 'application/pdf',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.zip': 'application/zip',
    '.ics': 'text/calendar',
  };
  return types[extname(file).toLowerCase()] || 'application/octet-stream';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    usage();
    return;
  }

  const { command, rest } = splitCommand(argv);
  const { flags, positionals } = parse(rest);
  const config = loadConfig();
  const baseUrl = String(
    flags['base-url'] ?? process.env.MAILGENT_URL ?? config.url ?? DEFAULT_URL
  ).replace(/\/+$/, '');
  const key = resolveKey(flags, config);

  function requireKey() {
    if (!key) {
      throw new Error(
        'No API key. Set MAILGENT_API_KEY, MAILGENT_KEY_FILE or --key (or add one to ~/.config/mailgent/config.json).'
      );
    }
  }

  async function request(path, { method = 'GET', body, contentType, timeout = 30_000 } = {}) {
    const headers = { 'User-Agent': USER_AGENT };
    if (key) headers.Authorization = `Bearer ${key}`;
    if (body !== undefined) headers['Content-Type'] = contentType || 'application/json';

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body:
        body === undefined
          ? undefined
          : typeof body === 'string'
            ? body
            : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    const text = await res.text();

    if (!res.ok) {
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      const error = new Error(
        parsed && typeof parsed === 'object' && parsed.message
          ? parsed.message
          : `HTTP ${res.status}`
      );
      error.status = res.status;
      error.body = parsed;
      throw error;
    }

    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async function requestBuffer(path, { timeout = 60_000 } = {}) {
    const headers = { 'User-Agent': USER_AGENT };
    if (key) headers.Authorization = `Bearer ${key}`;
    const res = await fetch(`${baseUrl}${path}`, { headers, signal: AbortSignal.timeout(timeout) });
    if (!res.ok) {
      const text = await res.text();
      const error = new Error(`HTTP ${res.status}`);
      error.status = res.status;
      error.body = text;
      throw error;
    }
    return Buffer.from(await res.arrayBuffer());
  }

  function print(value) {
    console.log(flags.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2));
  }

  function required(name) {
    const value = flags[name];
    if (value === undefined || value === true || String(value).trim() === '') {
      throw new Error(`--${name} is required (see --help)`);
    }
    return String(value);
  }

  async function resolveInbox(value) {
    requireKey();
    if (value.startsWith('ibx_')) return value;
    const list = await request('/v0/inboxes?limit=100');
    const found = (list.data || []).find(
      (inbox) => inbox.id === value || inbox.email === value
    );
    if (!found) throw new Error(`Inbox not found: ${value}`);
    return found.id;
  }

  function saveOrPrint(buffer, out, extra = {}) {
    if (out) {
      writeFileSync(String(out), buffer);
      print({ saved: String(out), bytes: buffer.length, ...extra });
    } else if (Buffer.isBuffer(buffer)) {
      process.stdout.write(buffer);
    } else {
      process.stdout.write(String(buffer));
    }
  }

  switch (command) {
    case 'whoami': {
      requireKey();
      print(await request('/v0/auth/me'));
      break;
    }

    case 'health': {
      print(await request('/health'));
      break;
    }

    case 'domains': {
      requireKey();
      print(await request('/v0/domains?limit=100'));
      break;
    }

    case 'domain': {
      const sub = positionals[0];
      const id = positionals[1];
      requireKey();
      if (sub === 'add') {
        if (!id) throw new Error('Usage: domain add <name>');
        print(await request('/v0/domains', { method: 'POST', body: { name: id } }));
      } else if (sub === 'get') {
        if (!id) throw new Error('Usage: domain get <id>');
        print(await request(`/v0/domains/${id}`));
      } else if (sub === 'dns') {
        if (!id) throw new Error('Usage: domain dns <id>');
        print(await request(`/v0/domains/${id}/dns`));
      } else if (sub === 'verify') {
        if (!id) throw new Error('Usage: domain verify <id>');
        print(await request(`/v0/domains/${id}/verify`, { method: 'POST' }));
      } else if (sub === 'rm') {
        if (!id) throw new Error('Usage: domain rm <id>');
        print(await request(`/v0/domains/${id}`, { method: 'DELETE' }));
      } else {
        throw new Error('Usage: domain add|get|dns|verify|rm ...');
      }
      break;
    }

    case 'inboxes': {
      requireKey();
      print(await request('/v0/inboxes?limit=100'));
      break;
    }

    case 'inbox': {
      const sub = positionals[0];
      const id = positionals[1];
      requireKey();
      if (sub === 'create') {
        const body = { username: required('username') };
        if (flags.domain) body.domain = String(flags.domain);
        if (flags['display-name']) body.displayName = String(flags['display-name']);
        print(await request('/v0/inboxes', { method: 'POST', body }));
      } else if (sub === 'get') {
        if (!id) throw new Error('Usage: inbox get <id>');
        print(await request(`/v0/inboxes/${id}`));
      } else if (sub === 'rm') {
        if (!id) throw new Error('Usage: inbox rm <id>');
        print(await request(`/v0/inboxes/${id}`, { method: 'DELETE' }));
      } else {
        throw new Error('Usage: inbox create|get|rm ...');
      }
      break;
    }

    case 'messages': {
      const inbox = await resolveInbox(required('inbox'));
      const params = new URLSearchParams();
      if (flags.limit) params.set('limit', String(flags.limit));
      if (flags.ascending) params.set('ascending', 'true');
      for (const name of ['q', 'from', 'to', 'subject', 'before', 'after']) {
        if (flags[name] !== undefined) params.set(name, String(flags[name]));
      }
      if (flags['thread-id']) params.set('thread_id', String(flags['thread-id']));
      const labels = asArray(flags.label).join(',');
      if (labels) params.set('labels', labels);
      print(await request(`/v0/inboxes/${inbox}/messages?${params}`));
      break;
    }

    case 'message': {
      const messageId = positionals[0];
      if (!messageId) throw new Error('Usage: message <messageId> --inbox <id>');
      const inbox = await resolveInbox(required('inbox'));
      print(await request(`/v0/inboxes/${inbox}/messages/${messageId}`));
      break;
    }

    case 'send': {
      const inbox = await resolveInbox(required('inbox'));
      const to = asArray(flags.to)
        .flatMap((value) => String(value).split(','))
        .map((value) => value.trim())
        .filter(Boolean);
      if (to.length === 0) throw new Error('--to is required (see --help)');

      const body = { to, subject: required('subject') };
      if (flags.text !== undefined) body.text = String(flags.text);
      if (flags.html !== undefined) body.html = String(flags.html);
      if (flags.cc) body.cc = String(flags.cc).split(',').map((v) => v.trim());
      if (flags.bcc) body.bcc = String(flags.bcc).split(',').map((v) => v.trim());
      if (flags['reply-to']) body.replyTo = String(flags['reply-to']);
      if (flags['scheduled-for']) body.scheduledFor = String(flags['scheduled-for']);
      if (flags.label) body.labels = asArray(flags.label);

      const attachments = asArray(flags.attach).map((file) => ({
        filename: basename(String(file)),
        contentType: mimeFor(String(file)),
        content: readFileSync(String(file)).toString('base64'),
      }));
      if (attachments.length > 0) body.attachments = attachments;

      print(await request(`/v0/inboxes/${inbox}/messages/send`, { method: 'POST', body }));
      break;
    }

    case 'reply': {
      const messageId = positionals[0];
      if (!messageId) throw new Error('Usage: reply <messageId> --inbox <id> --text ...');
      const inbox = await resolveInbox(required('inbox'));
      const body = {};
      if (flags.text !== undefined) body.text = String(flags.text);
      if (flags.html !== undefined) body.html = String(flags.html);
      if (!body.text && !body.html) throw new Error('--text or --html is required');
      print(
        await request(`/v0/inboxes/${inbox}/messages/${messageId}/reply`, {
          method: 'POST',
          body,
        })
      );
      break;
    }

    case 'wait': {
      const inbox = await resolveInbox(required('inbox'));
      const timeout = Number(flags.timeout ?? 120);
      const interval = Number(flags.interval ?? 3);
      if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('--timeout must be a positive number of seconds');
      if (!Number.isFinite(interval) || interval <= 0) throw new Error('--interval must be a positive number of seconds');

      let since = Date.now() - 120_000;
      if (flags.after !== undefined) {
        const value = String(flags.after);
        since = Number.isFinite(Number(value)) ? Number(value) : Date.parse(value);
        if (!Number.isFinite(since)) throw new Error('--after must be epoch milliseconds or an ISO date');
      }
      const deadline = Date.now() + timeout * 1000;
      const query = flags.q ? `&q=${encodeURIComponent(String(flags.q))}` : '';

      while (true) {
        const list = await request(
          `/v0/inboxes/${inbox}/messages?limit=20&after=${since}${query}`
        );
        const fresh = (list.data || []).filter((message) => Number(message.createdAt) > since);
        if (fresh.length > 0) {
          const full = await request(`/v0/inboxes/${inbox}/messages/${fresh[0].id}`);
          print(full);
          return;
        }
        if (Date.now() >= deadline) {
          const error = new Error(`No new message within ${timeout}s`);
          error.exitCode = 2;
          throw error;
        }
        await sleep(Math.min(interval * 1000, Math.max(0, deadline - Date.now())));
      }
    }

    case 'export': {
      const inbox = await resolveInbox(required('inbox'));
      const res = await fetch(`${baseUrl}/v0/inboxes/${inbox}/messages/export`, {
        headers: { Authorization: `Bearer ${key}`, 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        const error = new Error(`HTTP ${res.status}`);
        error.status = res.status;
        error.body = await res.text();
        throw error;
      }
      saveOrPrint(await res.text(), flags.out);
      break;
    }

    case 'import': {
      const inbox = await resolveInbox(required('inbox'));
      const file = required('file');
      print(
        await request(`/v0/inboxes/${inbox}/messages/import`, {
          method: 'POST',
          body: readFileSync(file, 'utf8'),
          contentType: 'application/x-ndjson',
          timeout: 120_000,
        })
      );
      break;
    }

    case 'raw': {
      const messageId = positionals[0];
      if (!messageId) throw new Error('Usage: raw <messageId> --inbox <id> [--out FILE]');
      const inbox = await resolveInbox(required('inbox'));
      const buffer = await requestBuffer(`/v0/inboxes/${inbox}/messages/${messageId}/raw`);
      saveOrPrint(buffer, flags.out);
      break;
    }

    case 'attachment': {
      const attachmentId = positionals[0];
      if (!attachmentId) {
        throw new Error('Usage: attachment <attachmentId> --inbox <id> --message <id>');
      }
      const inbox = await resolveInbox(required('inbox'));
      const messageId = required('message');
      const buffer = await requestBuffer(
        `/v0/inboxes/${inbox}/messages/${messageId}/attachments/${attachmentId}`
      );
      saveOrPrint(buffer, flags.out);
      break;
    }

    case 'attachment-url': {
      const attachmentId = positionals[0];
      if (!attachmentId) {
        throw new Error('Usage: attachment-url <attachmentId> --inbox <id> --message <id>');
      }
      const inbox = await resolveInbox(required('inbox'));
      const messageId = required('message');
      let expires = '';
      if (flags.expires !== undefined) {
        const seconds = Number(flags.expires);
        if (!Number.isFinite(seconds) || seconds < 60 || seconds > 86400) {
          throw new Error('--expires must be between 60 and 86400 seconds');
        }
        expires = `?expires_in=${seconds}`;
      }
      print(
        await request(
          `/v0/inboxes/${inbox}/messages/${messageId}/attachments/${attachmentId}/url${expires}`
        )
      );
      break;
    }

    case 'drafts': {
      const inbox = await resolveInbox(required('inbox'));
      print(await request(`/v0/inboxes/${inbox}/drafts`));
      break;
    }

    case 'threads': {
      const inbox = await resolveInbox(required('inbox'));
      print(await request(`/v0/inboxes/${inbox}/threads`));
      break;
    }

    case 'searches': {
      const inbox = await resolveInbox(required('inbox'));
      print(await request(`/v0/inboxes/${inbox}/searches`));
      break;
    }

    case 'webhooks': {
      requireKey();
      print(await request('/v0/webhooks'));
      break;
    }

    case 'webhook': {
      const sub = positionals[0];
      const id = positionals[1];
      requireKey();
      if (sub === 'create') {
        const events = String(required('events'))
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
        const body = { url: required('url'), eventTypes: events };
        const inboxIds = asArray(flags.inbox).map(String);
        if (inboxIds.length > 0) body.inboxIds = inboxIds;
        print(await request('/v0/webhooks', { method: 'POST', body }));
      } else if (sub === 'deliveries') {
        if (!id) throw new Error('Usage: webhook deliveries <id>');
        print(await request(`/v0/webhooks/${id}/deliveries`));
      } else if (sub === 'rm') {
        if (!id) throw new Error('Usage: webhook rm <id>');
        print(await request(`/v0/webhooks/${id}`, { method: 'DELETE' }));
      } else {
        throw new Error('Usage: webhook create|deliveries|rm ...');
      }
      break;
    }

    case 'request': {
      const method = (positionals[0] || 'GET').toUpperCase();
      let path = positionals[1] || '/health';
      if (!path.startsWith('/')) path = `/${path}`;

      let body;
      if (flags.data !== undefined) {
        const data = String(flags.data);
        body = data.startsWith('@') ? readFileSync(data.slice(1), 'utf8') : data;
      }

      print(
        await request(path, {
          method,
          body,
          contentType: flags['content-type'] ? String(flags['content-type']) : undefined,
          timeout: 60_000,
        })
      );
      break;
    }

    default:
      throw new Error(`Unknown command: ${command}. Run with --help.`);
  }
}

main().catch((error) => {
  const payload = error.status
    ? { error: { status: error.status, body: error.body } }
    : { error: { message: error.message } };
  console.error(JSON.stringify(payload, null, 2));
  process.exit(error.exitCode || 1);
});
