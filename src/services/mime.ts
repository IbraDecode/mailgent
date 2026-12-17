// ============================================================================
// MIME Service - parse RFC 822 messages into text, HTML and attachments
// ============================================================================

import { base64ToBytes, sanitizeAttachmentFilename } from '../lib/attachments';
import { generateId } from '../lib/idempotency';

export interface ParsedAttachment {
  id: string;
  filename: string;
  contentType: string;
  contentId?: string;
  inline: boolean;
  data: Uint8Array;
}

export interface ParsedEmail {
  headers: Record<string, string>;
  text?: string;
  html?: string;
  attachments: ParsedAttachment[];
}

interface StructuredHeader {
  value: string;
  params: Record<string, string>;
}

// Guard against pathological or malicious nesting
const MAX_MULTIPART_DEPTH = 10;

// =============================================================================
// Headers
// =============================================================================

// Unfold headers up to the first blank line (lower-cased names, last wins).
export function parseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);

  let currentKey = '';
  let currentValue = '';

  for (const line of lines) {
    if (line.trim() === '') break;

    if (/^[ \t]/.test(line)) {
      currentValue += ' ' + line.trim();
      continue;
    }

    if (currentKey) {
      headers[currentKey.toLowerCase()] = currentValue.trim();
    }

    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      currentKey = line.slice(0, colonIndex).trim();
      currentValue = line.slice(colonIndex + 1).trim();
    }
  }

  if (currentKey) {
    headers[currentKey.toLowerCase()] = currentValue.trim();
  }

  return headers;
}

export function splitHeadersAndBody(raw: string): { headerBlock: string; body: string } {
  const match = raw.match(/\r?\n\r?\n/);
  if (!match || match.index === undefined) {
    return { headerBlock: raw, body: '' };
  }
  return {
    headerBlock: raw.slice(0, match.index),
    body: raw.slice(match.index + match[0].length),
  };
}

// Split a structured header value on ';' while respecting quoted strings.
function splitParams(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;

  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '"' && value[i - 1] !== '\\') quoted = !quoted;
    if (char === ';' && !quoted) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }

  parts.push(current);
  return parts;
}

// Parse "type/subtype; key=value; key*=UTF-8''encoded" headers such as
// Content-Type and Content-Disposition.
export function parseStructuredHeader(value: string): StructuredHeader {
  const [first, ...rest] = splitParams(value);
  const params: Record<string, string> = {};

  for (const segment of rest) {
    const eq = segment.indexOf('=');
    if (eq === -1) continue;
    const key = segment.slice(0, eq).trim().toLowerCase();
    let val = segment.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    params[key] = val;
  }

  // RFC 2231 extended parameters: filename*=UTF-8''na%C3%AFve.pdf
  for (const [key, val] of Object.entries(params)) {
    if (!key.endsWith('*')) continue;
    const match = val.match(/^[^']*'[^']*'(.*)$/);
    if (!match) continue;
    try {
      params[key.slice(0, -1)] = decodeURIComponent(match[1]);
    } catch {
      // Keep the raw value when it is not valid percent-encoding
    }
  }

  return { value: first.trim().toLowerCase(), params };
}

// =============================================================================
// Multipart bodies
// =============================================================================

function findDelimiterLine(text: string, delimiter: string, from: number): number {
  let index = text.indexOf(delimiter, from);
  while (index !== -1) {
    const atLineStart = index === 0 || text[index - 1] === '\n';
    const tail = text.slice(index + delimiter.length, index + delimiter.length + 2);
    const atLineEnd =
      tail === '' || tail.startsWith('\r\n') || tail.startsWith('\n') || tail.startsWith('--') ||
      tail.startsWith(' ') || tail.startsWith('\t');
    if (atLineStart && atLineEnd) return index;
    index = text.indexOf(delimiter, index + 1);
  }
  return -1;
}

export function splitMultipart(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`;
  const parts: string[] = [];
  let searchFrom = 0;

  while (searchFrom < body.length) {
    const start = findDelimiterLine(body, delimiter, searchFrom);
    if (start === -1) break;

    const afterDelimiter = start + delimiter.length;
    if (body.startsWith('--', afterDelimiter)) break; // closing delimiter

    const lineEnd = body.indexOf('\n', afterDelimiter);
    if (lineEnd === -1) break;

    const next = findDelimiterLine(body, delimiter, lineEnd + 1);
    const end = next === -1 ? body.length : next;
    let part = body.slice(lineEnd + 1, end);

    // The line break before the next delimiter belongs to the delimiter
    if (part.endsWith('\r\n')) part = part.slice(0, -2);
    else if (part.endsWith('\n')) part = part.slice(0, -1);

    parts.push(part);
    searchFrom = end;
  }

  return parts;
}

// =============================================================================
// Transfer encodings
// =============================================================================

export function decodeQuotedPrintable(input: string): Uint8Array {
  const withoutSoftBreaks = input.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  const encoder = new TextEncoder();

  for (let i = 0; i < withoutSoftBreaks.length; i++) {
    const char = withoutSoftBreaks[i];
    const hex = withoutSoftBreaks.slice(i + 1, i + 3);
    if (char === '=' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
      continue;
    }

    const code = withoutSoftBreaks.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else {
      const codePoint = withoutSoftBreaks.codePointAt(i) ?? code;
      const char = String.fromCodePoint(codePoint);
      bytes.push(...encoder.encode(char));
      i += char.length - 1;
    }
  }

  return new Uint8Array(bytes);
}

function decodeTransfer(body: string, encoding: string): Uint8Array {
  const normalized = encoding.trim().toLowerCase();
  if (normalized === 'base64') return base64ToBytes(body);
  if (normalized === 'quoted-printable') return decodeQuotedPrintable(body);
  return new TextEncoder().encode(body);
}

// =============================================================================
// Message parsing
// =============================================================================

export function parseRawEmail(rawEmail: string): ParsedEmail {
  const result: ParsedEmail = { headers: {}, attachments: [] };
  const { headerBlock, body } = splitHeadersAndBody(rawEmail);
  result.headers = parseHeaders(headerBlock);
  walkPart(headerBlock, body, result, 0);
  return result;
}

function walkPart(headerBlock: string, body: string, result: ParsedEmail, depth: number): void {
  if (depth > MAX_MULTIPART_DEPTH) return;

  const headers = parseHeaders(headerBlock);
  const contentType = parseStructuredHeader(headers['content-type'] || 'text/plain');
  const disposition = parseStructuredHeader(headers['content-disposition'] || '');
  const encoding = headers['content-transfer-encoding'] || '';

  if (contentType.value.startsWith('multipart/') && contentType.params.boundary) {
    for (const part of splitMultipart(body, contentType.params.boundary)) {
      const { headerBlock: partHeaders, body: partBody } = splitHeadersAndBody(part);
      walkPart(partHeaders, partBody, result, depth + 1);
    }
    return;
  }

  const filename = disposition.params.filename || contentType.params.name;
  const isAttachment = disposition.value === 'attachment' || filename !== undefined;
  const data = decodeTransfer(body, encoding);

  if (isAttachment) {
    pushAttachment(result, {
      filename: filename || `part-${result.attachments.length + 1}.bin`,
      contentType: contentType.value || 'application/octet-stream',
      contentId: headers['content-id']?.replace(/^<|>$/g, '') || undefined,
      inline: disposition.value === 'inline',
      data,
    });
    return;
  }

  if (contentType.value === 'text/plain') {
    if (result.text === undefined) result.text = new TextDecoder().decode(data);
    return;
  }

  if (contentType.value === 'text/html') {
    if (result.html === undefined) result.html = new TextDecoder().decode(data);
    return;
  }

  // A binary part without a filename is still worth keeping
  if (!contentType.value.startsWith('text/')) {
    pushAttachment(result, {
      filename: `part-${result.attachments.length + 1}.bin`,
      contentType: contentType.value || 'application/octet-stream',
      contentId: headers['content-id']?.replace(/^<|>$/g, '') || undefined,
      inline: disposition.value === 'inline',
      data,
    });
  }
}

function pushAttachment(
  result: ParsedEmail,
  attachment: Omit<ParsedAttachment, 'id'>
): void {
  result.attachments.push({
    id: generateId('att'),
    filename: sanitizeAttachmentFilename(attachment.filename),
    contentType: attachment.contentType,
    contentId: attachment.contentId,
    inline: attachment.inline,
    data: attachment.data,
  });
}
