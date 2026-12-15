// Tests for the attachment helpers: base64 conversion and safe filenames.
import { describe, it, expect } from 'vitest';
import { base64ToBytes, bytesToBase64, sanitizeAttachmentFilename } from '../../src/lib/attachments';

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
});
