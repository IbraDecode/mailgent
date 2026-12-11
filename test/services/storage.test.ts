// Unit tests for attachment key parsing in the storage service.
import { describe, it, expect } from 'vitest';
import { parseAttachmentKey } from '../../src/services/storage';

describe('parseAttachmentKey', () => {
  it('parses a well-formed attachment key', () => {
    expect(parseAttachmentKey('attachments/msg_123/att_456/report.pdf')).toEqual({
      messageId: 'msg_123',
      attachmentId: 'att_456',
      filename: 'report.pdf',
    });
  });

  it('keeps dots and spaces in the filename', () => {
    expect(parseAttachmentKey('attachments/m1/a1/my report (final).tar.gz')).toEqual({
      messageId: 'm1',
      attachmentId: 'a1',
      filename: 'my report (final).tar.gz',
    });
  });

  it('returns null for a key without the attachments prefix', () => {
    expect(parseAttachmentKey('messages/msg_123/att_456/report.pdf')).toBeNull();
  });

  it('returns null for a singular "attachment" prefix', () => {
    expect(parseAttachmentKey('attachment/msg_123/att_456/report.pdf')).toBeNull();
  });

  it('returns null when there are too few segments', () => {
    expect(parseAttachmentKey('attachments/msg_123/report.pdf')).toBeNull();
    expect(parseAttachmentKey('attachments/msg_123')).toBeNull();
  });

  it('returns null when the filename contains a slash', () => {
    expect(parseAttachmentKey('attachments/msg_123/att_456/dir/report.pdf')).toBeNull();
  });

  it('returns null for a leading slash', () => {
    expect(parseAttachmentKey('/attachments/msg_123/att_456/report.pdf')).toBeNull();
  });

  it('returns null for an empty key', () => {
    expect(parseAttachmentKey('')).toBeNull();
  });
});
