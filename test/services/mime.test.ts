// Unit tests for the MIME parser: headers, multipart bodies, transfer
// encodings and attachment extraction.
import { describe, it, expect } from 'vitest';
import { parseRawEmail, parseStructuredHeader, splitMultipart } from '../../src/services/mime';

function email(headers: string[], body: string): string {
  return `${headers.join('\r\n')}\r\n\r\n${body}`;
}

function multipart(boundary: string, parts: string[], subtype = 'mixed'): string {
  return [
    ...parts.flatMap((part) => [`--${boundary}`, part]),
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

describe('parseStructuredHeader', () => {
  it('parses the value and quoted parameters', () => {
    expect(
      parseStructuredHeader('multipart/mixed; boundary="abc;123"; charset=UTF-8')
    ).toEqual({
      value: 'multipart/mixed',
      params: { boundary: 'abc;123', charset: 'UTF-8' },
    });
  });

  it('decodes RFC 2231 extended parameters', () => {
    expect(
      parseStructuredHeader("attachment; filename*=UTF-8''na%C3%AFve.txt").params.filename
    ).toBe('naïve.txt');
  });

  it('keeps the raw value for invalid percent-encoding', () => {
    const parsed = parseStructuredHeader("attachment; filename*=UTF-8''bad%ZZ");
    expect(parsed.params.filename).toBeUndefined();
    expect(parsed.params['filename*']).toBe("UTF-8''bad%ZZ");
  });
});

describe('splitMultipart', () => {
  it('splits parts and stops at the closing delimiter', () => {
    const body = [
      'preamble',
      '--b1',
      'first',
      '--b1',
      'second',
      '--b1--',
      'epilogue',
    ].join('\r\n');
    expect(splitMultipart(body, 'b1')).toEqual(['first', 'second']);
  });

  it('ignores boundary-like text that is not on its own line', () => {
    const body = ['--b1', 'text --b1 inside', '--b1--'].join('\r\n');
    expect(splitMultipart(body, 'b1')).toEqual(['text --b1 inside']);
  });
});

describe('parseRawEmail', () => {
  it('parses a simple text email', () => {
    const parsed = parseRawEmail(
      email(
        [
          'From: Sender <sender@example.org>',
          'To: agent@example.com',
          'Subject: Hello',
          'Content-Type: text/plain; charset="UTF-8"',
        ],
        'Hello world'
      )
    );

    expect(parsed.headers.from).toBe('Sender <sender@example.org>');
    expect(parsed.headers.subject).toBe('Hello');
    expect(parsed.text).toBe('Hello world');
    expect(parsed.html).toBeUndefined();
    expect(parsed.attachments).toEqual([]);
  });

  it('unfolds folded headers', () => {
    const parsed = parseRawEmail(
      email(
        ['Subject: a long', '  folded subject', 'Content-Type: text/plain'],
        'body'
      )
    );
    expect(parsed.headers.subject).toBe('a long folded subject');
  });

  it('keeps both text and html from multipart/alternative', () => {
    const body = multipart(
      'alt',
      [
        'Content-Type: text/plain\r\n\r\nplain version',
        'Content-Type: text/html\r\n\r\n<p>html version</p>',
      ],
      'alternative'
    );

    const parsed = parseRawEmail(
      email(['Content-Type: multipart/alternative; boundary="alt"'], body)
    );

    expect(parsed.text).toBe('plain version');
    expect(parsed.html).toBe('<p>html version</p>');
  });

  it('decodes a base64 attachment', () => {
    const body = multipart('mix', [
      'Content-Type: text/plain\r\n\r\nhello',
      [
        'Content-Type: application/pdf; name="doc.pdf"',
        'Content-Disposition: attachment; filename="doc.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.4\n').toString('base64'),
      ].join('\r\n'),
    ]);

    const parsed = parseRawEmail(
      email(['Content-Type: multipart/mixed; boundary="mix"'], body)
    );

    expect(parsed.text).toBe('hello');
    expect(parsed.attachments).toHaveLength(1);
    const [attachment] = parsed.attachments;
    expect(attachment.filename).toBe('doc.pdf');
    expect(attachment.contentType).toBe('application/pdf');
    expect(attachment.inline).toBe(false);
    expect(attachment.id).toMatch(/^att_/);
    expect(new TextDecoder().decode(attachment.data)).toBe('%PDF-1.4\n');
  });

  it('decodes quoted-printable text', () => {
    const parsed = parseRawEmail(
      email(
        [
          'Content-Type: text/plain; charset="UTF-8"',
          'Content-Transfer-Encoding: quoted-printable',
        ],
        'H=C3=A9llo=\r\n world'
      )
    );
    expect(parsed.text).toBe('Héllo world');
  });

  it('marks inline parts and keeps their Content-ID', () => {
    const body = multipart(
      'rel',
      [
        'Content-Type: text/html\r\n\r\n<img src="cid:img1">',
        [
          'Content-Type: image/png; name="pixel.png"',
          'Content-Disposition: inline; filename="pixel.png"',
          'Content-ID: <img1>',
          'Content-Transfer-Encoding: base64',
          '',
          Buffer.from('PNG').toString('base64'),
        ].join('\r\n'),
      ],
      'related'
    );

    const parsed = parseRawEmail(
      email(['Content-Type: multipart/related; boundary="rel"'], body)
    );

    expect(parsed.html).toBe('<img src="cid:img1">');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].inline).toBe(true);
    expect(parsed.attachments[0].contentId).toBe('img1');
  });

  it('decodes an RFC 2231 filename', () => {
    const body = multipart('mix', [
      [
        "Content-Type: application/octet-stream",
        "Content-Disposition: attachment; filename*=UTF-8''na%C3%AFve.txt",
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('data').toString('base64'),
      ].join('\r\n'),
    ]);

    const parsed = parseRawEmail(
      email(['Content-Type: multipart/mixed; boundary="mix"'], body)
    );

    expect(parsed.attachments[0].filename).toBe('naïve.txt');
  });

  it('sanitizes path separators in filenames', () => {
    const body = multipart('mix', [
      [
        'Content-Type: application/octet-stream',
        'Content-Disposition: attachment; filename="../../etc/passwd"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('x').toString('base64'),
      ].join('\r\n'),
    ]);

    const parsed = parseRawEmail(
      email(['Content-Type: multipart/mixed; boundary="mix"'], body)
    );

    const { filename } = parsed.attachments[0];
    expect(filename).not.toContain('/');
    expect(filename).not.toContain('..');
  });

  it('keeps a binary part without a filename as an attachment', () => {
    const body = multipart('mix', [
      'Content-Type: application/octet-stream\r\n\r\nbinary',
    ]);

    const parsed = parseRawEmail(
      email(['Content-Type: multipart/mixed; boundary="mix"'], body)
    );

    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].filename).toBe('part-1.bin');
  });

  it('does not recurse past the multipart depth limit', () => {
    let part = 'Content-Type: text/plain\r\n\r\ndeep';
    for (let i = 0; i < 12; i++) {
      part = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${part}\r\n--b${i}--`;
    }
    const parsed = parseRawEmail(
      email(['Content-Type: multipart/mixed; boundary="top"'], `--top\r\n${part}\r\n--top--`)
    );
    expect(parsed.text).toBeUndefined();
  });
});
