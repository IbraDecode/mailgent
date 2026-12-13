// Tests for the DKIM signer: canonicalization edge cases and a full
// RSA-SHA256 verification of the generated signature against the public key.
import { beforeAll, describe, expect, it } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import {
  canonicalizeBodyRelaxed,
  canonicalizeHeaderRelaxed,
  signDkim,
} from '../../src/services/dkim';

let privateKeyPem: string;
let publicKey: CryptoKey;

beforeAll(async () => {
  const { privateKey, publicKey: exported } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  publicKey = await crypto.subtle.importKey(
    'spki',
    exported.export({ type: 'spki', format: 'der' }),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
});

const message = [
  'Message-ID: <abc@example.com>',
  'From: agent@example.com',
  'To: user@example.org',
  'Subject: Hello   world',
  'Date: Tue, 01 Jan 2030 00:00:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset="UTF-8"',
  '',
  'First line',
  'Second line with trailing spaces   ',
  '',
  '',
].join('\r\n');

interface HeaderField {
  name: string;
  value: string;
}

function parse(raw: string): { headers: HeaderField[]; body: string } {
  const separator = raw.match(/\r?\n\r?\n/)!;
  const headerBlock = raw.slice(0, separator.index);
  const body = raw.slice((separator.index ?? 0) + separator[0].length);

  const headers: HeaderField[] = [];
  for (const line of headerBlock.split('\r\n')) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1].value += `\r\n${line}`;
    } else {
      const colon = line.indexOf(':');
      headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
    }
  }
  return { headers, body };
}

function tag(dkim: string, name: string): string {
  const match = dkim.match(new RegExp(`(?:^|;)\\s*${name}=([^;]*)`));
  return match ? match[1].trim() : '';
}

// Independent verifier: rebuilds the signing input from the received message.
async function verify(signed: string) {
  const { headers, body } = parse(signed);
  const dkim = headers.find((h) => h.name.toLowerCase() === 'dkim-signature')!.value;
  const hList = tag(dkim, 'h').split(':');

  const available = new Map<string, HeaderField[]>();
  for (const header of headers) {
    const name = header.name.toLowerCase();
    if (name === 'dkim-signature') continue;
    available.set(name, [...(available.get(name) ?? []), header]);
  }

  let input = '';
  for (const name of hList) {
    const header = available.get(name)?.pop();
    if (!header) return { headerValid: false, bodyValid: false, dkim, hList };
    input += canonicalizeHeaderRelaxed(header.name, header.value);
  }
  input += canonicalizeHeaderRelaxed('DKIM-Signature', dkim.replace(/\bb=[^;]*$/, 'b=')).replace(
    /\r\n$/,
    ''
  );

  const headerValid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    publicKey,
    Buffer.from(tag(dkim, 'b'), 'base64'),
    new TextEncoder().encode(input)
  );

  const expectedBodyHash = Buffer.from(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalizeBodyRelaxed(body)))
  ).toString('base64');

  return { headerValid, bodyValid: tag(dkim, 'bh') === expectedBodyHash, dkim, hList };
}

describe('Canonicalization', () => {
  it('normalizes the body in relaxed mode', () => {
    expect(canonicalizeBodyRelaxed('a  b\tc \r\n\r\n\r\n')).toBe('a b c\r\n');
    expect(canonicalizeBodyRelaxed('line1\nline2\n')).toBe('line1\r\nline2\r\n');
    expect(canonicalizeBodyRelaxed('')).toBe('');
    expect(canonicalizeBodyRelaxed('\r\n\r\n')).toBe('');
  });

  it('unfolds and collapses headers in relaxed mode', () => {
    expect(canonicalizeHeaderRelaxed('SUBJECT', '  Hello   world\t')).toBe(
      'subject:Hello world\r\n'
    );
    expect(canonicalizeHeaderRelaxed('To', 'a@example.com,\r\n b@example.com')).toBe(
      'to:a@example.com, b@example.com\r\n'
    );
  });
});

describe('DKIM signing', () => {
  it('produces a signature that verifies against the public key', async () => {
    const signed = await signDkim(message, {
      domain: 'example.com',
      selector: 'mailgent',
      privateKey: privateKeyPem,
      timestamp: 1_700_000_000,
    });

    const { headerValid, bodyValid, dkim, hList } = await verify(signed);
    expect(headerValid).toBe(true);
    expect(bodyValid).toBe(true);
    expect(hList).toEqual(expect.arrayContaining(['from', 'to', 'subject', 'date']));
    expect(tag(dkim, 'v')).toBe('1');
    expect(tag(dkim, 'a')).toBe('rsa-sha256');
    expect(tag(dkim, 'c')).toBe('relaxed/relaxed');
    expect(tag(dkim, 'd')).toBe('example.com');
    expect(tag(dkim, 's')).toBe('mailgent');
    expect(tag(dkim, 't')).toBe('1700000000');
    // The original message is preserved after the new header
    expect(signed.endsWith(message)).toBe(true);
  });

  it('detects a modified body', async () => {
    const signed = await signDkim(message, {
      domain: 'example.com',
      selector: 'mailgent',
      privateKey: privateKeyPem,
      timestamp: 1_700_000_000,
    });
    const tampered = signed.replace('First line', 'First 1ine');
    expect((await verify(tampered)).bodyValid).toBe(false);
  });

  it('signs repeated headers bottom-up', async () => {
    const withRepeats = [
      'From: agent@example.com',
      'X-Test: first',
      'X-Test: second',
      'Subject: Repeats',
      '',
      'body',
    ].join('\r\n');

    const signed = await signDkim(withRepeats, {
      domain: 'example.com',
      selector: 's1',
      privateKey: privateKeyPem,
      headers: ['from', 'x-test', 'x-test'],
    });

    const { headerValid, hList } = await verify(signed);
    expect(headerValid).toBe(true);
    expect(hList).toEqual(['from', 'x-test', 'x-test']);
  });

  it('rejects a message without a From header', async () => {
    await expect(
      signDkim('Subject: no sender\r\n\r\nbody', {
        domain: 'example.com',
        selector: 'mailgent',
        privateKey: privateKeyPem,
      })
    ).rejects.toThrow(/From/);
  });

  it('rejects a key that is not a PKCS#8 PEM', async () => {
    await expect(
      signDkim(message, {
        domain: 'example.com',
        selector: 'mailgent',
        privateKey: 'not-a-key',
      })
    ).rejects.toThrow(/PKCS#8/);
  });
});
