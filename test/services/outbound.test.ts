// Tests for outbound delivery: structured sending through Cloudflare and the
// raw, self-signed EmailMessage path when a DKIM key is configured.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { EmailMessage } from 'cloudflare:email';
import { sendOutboundEmail } from '../../src/services/outbound';

let privateKeyPem: string;

beforeAll(() => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const raw = [
  'From: agent@example.com',
  'To: user@example.org',
  'Subject: Hi',
  'Date: Tue, 01 Jan 2030 00:00:00 +0000',
  'Message-ID: <x@example.com>',
  'MIME-Version: 1.0',
  '',
  'hello',
].join('\r\n');

const email = {
  from: 'agent@example.com',
  to: ['user@example.org'],
  subject: 'Hi',
  text: 'hello',
  raw,
};

function env(overrides: Record<string, unknown> = {}) {
  return { ...overrides } as never;
}

describe('Outbound email', () => {
  it('reports when there is no send_email binding', async () => {
    const result = await sendOutboundEmail(env(), email);
    expect(result).toEqual({ delivered: false, reason: 'send_email binding not configured' });
  });

  it('sends the structured form when no DKIM key is configured', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });

    const result = await sendOutboundEmail(env({ SEND_EMAIL: { send } }), email);

    expect(result).toEqual({ delivered: true });
    expect(send).toHaveBeenCalledWith({
      from: 'agent@example.com',
      to: ['user@example.org'],
      cc: undefined,
      subject: 'Hi',
      text: 'hello',
      html: undefined,
    });
  });

  it('keeps cc recipients in the structured form', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });

    await sendOutboundEmail(env({ SEND_EMAIL: { send } }), {
      ...email,
      cc: ['carol@example.net'],
    });

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ cc: ['carol@example.net'] }));
  });

  it('keeps bcc recipients in the structured form', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });

    await sendOutboundEmail(env({ SEND_EMAIL: { send } }), {
      ...email,
      bcc: ['dave@example.net'],
    });

    expect(send).toHaveBeenCalledWith(expect.objectContaining({ bcc: ['dave@example.net'] }));
  });

  it('addresses cc and bcc in the envelope of the signed raw message', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    const envWithDkim = env({
      SEND_EMAIL: { send },
      DKIM_PRIVATE_KEY: privateKeyPem,
      DKIM_SELECTOR: 'test',
    });

    const result = await sendOutboundEmail(envWithDkim, {
      ...email,
      cc: ['carol@example.net'],
      bcc: ['dave@example.net'],
    });

    expect(result).toEqual({ delivered: true });
    const sent = send.mock.calls[0][0];
    // The envelope is what actually delivers; a Cc header in the signed body
    // does not address anyone on its own.
    expect(sent.to).toBe('user@example.org, carol@example.net, dave@example.net');
    expect(sent.raw).toMatch(/^DKIM-Signature: /);
    // Blind copies stay out of the message itself
    expect(sent.raw).not.toContain('dave@example.net');
  });

  it('deduplicates a recipient that appears in both to and cc', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    const envWithDkim = env({
      SEND_EMAIL: { send },
      DKIM_PRIVATE_KEY: privateKeyPem,
      DKIM_SELECTOR: 'test',
    });

    await sendOutboundEmail(envWithDkim, {
      ...email,
      cc: ['USER@example.org', 'carol@example.net'],
    });

    const sent = send.mock.calls[0][0];
    expect(sent.to).toBe('user@example.org, carol@example.net');
  });

  it('sends a signed raw EmailMessage when DKIM is configured', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    const envWithDkim = env({
      SEND_EMAIL: { send },
      DKIM_PRIVATE_KEY: privateKeyPem,
      DKIM_SELECTOR: 'test',
    });

    const result = await sendOutboundEmail(envWithDkim, email);

    expect(result).toEqual({ delivered: true });
    const sent = send.mock.calls[0][0];
    expect(sent).toBeInstanceOf(EmailMessage);
    expect(sent.from).toBe('agent@example.com');
    expect(sent.to).toBe('user@example.org');
    expect(sent.raw).toMatch(/^DKIM-Signature: /);
    expect(sent.raw).toContain('d=example.com;');
    expect(sent.raw).toContain('s=test;');
    expect(sent.raw.endsWith(raw)).toBe(true);
  });

  it('falls back to the structured form when signing fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    const envWithBadKey = env({ SEND_EMAIL: { send }, DKIM_PRIVATE_KEY: 'not-a-key' });

    const result = await sendOutboundEmail(envWithBadKey, email);

    expect(result).toEqual({ delivered: true });
    expect(send.mock.calls[0][0]).not.toBeInstanceOf(EmailMessage);
    expect(console.error).toHaveBeenCalled();
  });

  it('keeps the structured form when there is no raw message', async () => {
    const send = vi.fn().mockResolvedValue({ messageId: 'cf' });
    const envWithDkim = env({ SEND_EMAIL: { send }, DKIM_PRIVATE_KEY: privateKeyPem });

    await sendOutboundEmail(envWithDkim, { ...email, raw: undefined });

    expect(send.mock.calls[0][0]).not.toBeInstanceOf(EmailMessage);
  });

  it('reports a delivery error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const send = vi.fn().mockRejectedValue(new Error('upstream down'));

    const result = await sendOutboundEmail(env({ SEND_EMAIL: { send } }), email);

    expect(result).toEqual({ delivered: false, reason: 'upstream down' });
  });
});
