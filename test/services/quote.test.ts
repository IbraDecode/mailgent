// Tests for the forward formatting: header block, quoting and HTML escaping.
import { describe, it, expect } from 'vitest';
import { buildForwardedText, buildForwardedHtml } from '../../src/services/quote';
import type { Message } from '../../src/types';

const original: Message = {
  id: 'msg_1',
  threadId: 'thr_1',
  inboxId: 'ibx_1',
  messageId: '<one@example.org>',
  from: 'Alice <alice@example.org>',
  to: ['agent@example.com', 'bob@example.net'],
  cc: ['carol@example.net'],
  subject: 'Budget',
  bodyR2Key: 'messages/msg_1',
  extractedText: 'Numbers attached',
  extractedHtml: '<p>Numbers attached</p>',
  labels: ['received'],
  direction: 'inbound',
  createdAt: Date.parse('2030-01-02T03:04:05Z'),
  updatedAt: Date.parse('2030-01-02T03:04:05Z'),
};

describe('forward formatting', () => {
  it('puts the note first, then the header block and the quoted body', () => {
    const text = buildForwardedText(original, 'take a look');

    expect(text.startsWith('take a look')).toBe(true);
    expect(text).toContain('---------- Forwarded message ----------');
    expect(text).toContain('From: Alice <alice@example.org>');
    expect(text).toContain(`Date: ${new Date(original.createdAt).toUTCString()}`);
    expect(text).toContain('Subject: Budget');
    expect(text).toContain('To: agent@example.com, bob@example.net');
    expect(text).toContain('Cc: carol@example.net');
    expect(text).toContain('> Numbers attached');
  });

  it('works without a note and without a body', () => {
    const text = buildForwardedText({ ...original, extractedText: undefined });
    expect(text.startsWith('---------- Forwarded message ----------')).toBe(true);
    expect(text).not.toContain('\n\n\n');
  });

  it('quotes the original html when a note is given', () => {
    const html = buildForwardedHtml(original, '<p>note</p>');

    expect(html.startsWith('<p>note</p>')).toBe(true);
    expect(html).toContain('Subject: Budget');
    expect(html).toContain('Cc: carol@example.net');
    expect(html).toContain('<blockquote');
    expect(html).toContain('<p>Numbers attached</p>');
  });

  it('escapes the original text when only plain text is available', () => {
    const html = buildForwardedHtml(
      { ...original, extractedHtml: undefined, extractedText: '<b>hi</b>' },
      '<p>note</p>'
    );

    expect(html).toContain('&lt;b&gt;hi&lt;/b&gt;');
    expect(html).not.toContain('<b>hi</b>');
  });
});
