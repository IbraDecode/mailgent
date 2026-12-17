// Tests for the attachment helpers: base64 conversion, safe filenames and the
// id assignment drafts use to address one attachment.
import { describe, it, expect } from 'vitest';
import {
  base64ToBytes,
  bytesToBase64,
  sanitizeAttachmentFilename,
  assignAttachmentIds,
} from '../../src/lib/attachments';
import type { SendAttachment } from '../../src/types';

describe('attachment helpers', () => {
  it('round-trips bytes through base64', () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 255]);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
  });

  it('encodes payloads larger than one chunk', () => {
    const bytes = new Uint8Array(200_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;

    const decoded = base64ToBytes(bytesToBase64(bytes));

    expect(decoded).toHaveLength(200_000);
    expect(decoded[199_999]).toBe(bytes[199_999]);
    expect(decoded[12345]).toBe(bytes[12345]);
  });

  it('keeps filenames usable as an object-storage key segment', () => {
    expect(sanitizeAttachmentFilename('../etc/passwd')).toBe('__etc_passwd');
    expect(sanitizeAttachmentFilename('report "final".txt')).toBe('report _final_.txt');
    expect(sanitizeAttachmentFilename('   ')).toBe('attachment.bin');
  });

  it('assigns a distinct id to every draft attachment that lacks one', () => {
    const input: SendAttachment[] = [
      { filename: 'a.txt', contentType: 'text/plain', content: 'aGk=' },
      { filename: 'b.txt', contentType: 'text/plain', content: 'aGk=' },
    ];

    const [first, second] = assignAttachmentIds(input);

    expect(first.id).toMatch(/^att_/);
    expect(second.id).toMatch(/^att_/);
    expect(first.id).not.toBe(second.id);
    // The caller's objects are left untouched
    expect(input[0].id).toBeUndefined();
  });

  it('keeps ids that are already present', () => {
    const [kept] = assignAttachmentIds([
      { id: 'att_kept', filename: 'a.txt', contentType: 'text/plain', content: 'aGk=' },
    ]);

    expect(kept.id).toBe('att_kept');
  });
});
