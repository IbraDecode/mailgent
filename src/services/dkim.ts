// ============================================================================
// DKIM Signing - RFC 6376 (relaxed/relaxed, rsa-sha256)
// ============================================================================
//
// Outbound mail is normally signed by Cloudflare Email Routing. Deployments
// that configure their own key (DKIM_PRIVATE_KEY + DKIM_SELECTOR) sign the raw
// MIME message instead and send it through the send_email binding's raw
// EmailMessage form; the matching public key is published as a TXT record at
// <selector>._domainkey.<domain>.

export interface DkimSignOptions {
  /** Signing domain (the part after @ in the From address). */
  domain: string;
  /** DNS selector: the public key lives at <selector>._domainkey.<domain>. */
  selector: string;
  /** PKCS#8 PEM private key. */
  privateKey: string;
  /** Header names to sign, in h= order. Defaults to the common outbound set. */
  headers?: string[];
  /** Unix timestamp (seconds) used for t=; defaults to now. */
  timestamp?: number;
}

export const DEFAULT_DKIM_HEADERS = [
  'from',
  'to',
  'cc',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'content-type',
  'reply-to',
  'in-reply-to',
  'references',
];

interface HeaderField {
  name: string;
  value: string;
}

// Relaxed body canonicalization (RFC 6376 section 3.4.4): normalize line
// endings, collapse WSP runs to one space, drop trailing WSP and trailing
// empty lines, and end a non-empty body with CRLF.
export function canonicalizeBodyRelaxed(body: string): string {
  const lines = body
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').replace(/ $/, ''));

  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return '';
  return `${lines.join('\r\n')}\r\n`;
}

// Relaxed header canonicalization (RFC 6376 section 3.4.2): lower-case the
// name, unfold the value, collapse WSP runs and trim both ends.
export function canonicalizeHeaderRelaxed(name: string, value: string): string {
  const normalized = value
    .replace(/\r?\n/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return `${name.trim().toLowerCase()}:${normalized}\r\n`;
}

function splitMessage(raw: string): { headers: HeaderField[]; body: string } {
  const separator = raw.match(/\r?\n\r?\n/);
  const headerBlock = separator ? raw.slice(0, separator.index) : raw;
  const body = separator ? raw.slice((separator.index ?? 0) + separator[0].length) : '';

  const headers: HeaderField[] = [];
  for (const line of headerBlock.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && headers.length > 0) {
      headers[headers.length - 1].value += `\r\n${line}`;
      continue;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1) });
    }
  }
  return { headers, body };
}

function toBase64(data: ArrayBuffer | Uint8Array): string {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

// Fold at token boundaries only: unfolding (relaxed canonicalization) restores
// exactly the original value, so the signature stays valid.
function foldHeader(value: string, maxLength = 75): string {
  const lines: string[] = [];
  let current = '';
  for (const token of value.split(' ')) {
    if (current && current.length + token.length + 1 > maxLength) {
      lines.push(current);
      current = token;
    } else {
      current = current ? `${current} ${token}` : token;
    }
  }
  if (current) lines.push(current);
  return lines.join('\r\n ');
}

export async function importDkimPrivateKey(pem: string): Promise<CryptoKey> {
  const match = pem.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/);
  if (!match) {
    throw new Error(
      'DKIM private key must be a PKCS#8 PEM ("BEGIN PRIVATE KEY"); convert it with: openssl pkcs8 -topk8 -nocrypt -in key.pem'
    );
  }

  const binary = atob(match[1].replace(/\s+/g, ''));
  const der = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) der[i] = binary.charCodeAt(i);

  return crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
}

// Signs a raw RFC 5322 message and returns it with a DKIM-Signature header
// prepended. Throws when the message cannot be signed (no From header, bad key).
export async function signDkim(rawMessage: string, options: DkimSignOptions): Promise<string> {
  const key = await importDkimPrivateKey(options.privateKey);
  const { headers, body } = splitMessage(rawMessage);

  // Keep every occurrence, in message order, so repeated headers are signed
  // bottom-up as the RFC requires.
  const occurrences = new Map<string, HeaderField[]>();
  for (const header of headers) {
    const name = header.name.trim().toLowerCase();
    const list = occurrences.get(name) ?? [];
    list.push(header);
    occurrences.set(name, list);
  }

  if (!occurrences.get('from')?.length) {
    throw new Error('Cannot DKIM-sign a message without a From header');
  }

  const requested = (options.headers ?? DEFAULT_DKIM_HEADERS).map((h) => h.toLowerCase());
  if (!requested.includes('from')) requested.unshift('from');

  const signedHeaders: HeaderField[] = [];
  const headerNames: string[] = [];
  for (const name of requested) {
    const field = occurrences.get(name)?.pop();
    if (!field) continue;
    signedHeaders.push(field);
    headerNames.push(name);
  }

  const bodyHash = toBase64(
    await crypto.subtle.digest('SHA-256', encode(canonicalizeBodyRelaxed(body)))
  );
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);

  const valueWithoutSignature =
    `v=1; a=rsa-sha256; c=relaxed/relaxed; d=${options.domain}; s=${options.selector}; ` +
    `t=${timestamp}; h=${headerNames.join(':')}; bh=${bodyHash}; b=`;

  const signingInput =
    signedHeaders.map((h) => canonicalizeHeaderRelaxed(h.name, h.value)).join('') +
    canonicalizeHeaderRelaxed('DKIM-Signature', valueWithoutSignature).replace(/\r\n$/, '');

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    encode(signingInput)
  );

  return `DKIM-Signature: ${foldHeader(`${valueWithoutSignature}${toBase64(signature)}`)}\r\n${rawMessage}`;
}
