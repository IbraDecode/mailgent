// Unit tests for the storage service: attachment key parsing and the
// S3-compatible path (requests are signed by aws4fetch and sent with the
// global fetch, which is stubbed here).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { StorageService, createStorage, parseAttachmentKey } from '../../src/services/storage';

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

// =============================================================================
// S3-compatible path
// =============================================================================

type Handler = (request: Request) => Response | Promise<Response>;

// aws4fetch calls the global fetch with a signed Request; capture each one.
function stubFetch(handler: Handler) {
  const requests: Request[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    requests.push(request);
    return handler(request);
  }) as typeof fetch);
  return requests;
}

function xml(body: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${body}</ListBucketResult>`;
}

const config = {
  endpoint: 'https://s3.test',
  accessKeyId: 'AKID',
  secretAccessKey: 'secret',
  region: 'us-east-1',
  bucket: 'mailgent',
};

function store() {
  return new StorageService(config);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('StorageService (S3 path)', () => {
  it('puts a message body under messages/<id> with the RFC 822 content type', async () => {
    const requests = stubFetch(() => new Response('', { status: 200 }));

    const key = await store().putMessageBody('msg_1', 'Subject: hi\r\n\r\nbody');

    expect(key).toBe('messages/msg_1');
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request.url).toBe('https://s3.test/mailgent/messages/msg_1');
    expect(request.method).toBe('PUT');
    expect(request.headers.get('content-type')).toBe('message/rfc822');
    expect(await request.text()).toBe('Subject: hi\r\n\r\nbody');
    // The request is SigV4-signed by aws4fetch
    expect(request.headers.get('authorization')).toContain('AWS4-HMAC-SHA256');
  });

  it('reads a message body back', async () => {
    stubFetch(() => new Response('raw email', { status: 200 }));
    expect(await store().getMessageBody('messages/msg_1')).toBe('raw email');
  });

  it('returns null when a message body is missing', async () => {
    stubFetch(() => new Response('not found', { status: 404 }));
    expect(await store().getMessageBody('messages/nope')).toBeNull();
  });

  it('throws with the status when a GET fails', async () => {
    stubFetch(() => new Response('denied', { status: 403 }));
    await expect(store().getMessageBody('messages/msg_1')).rejects.toThrow(
      'Storage GET failed (403): denied'
    );
  });

  it('throws when a PUT fails', async () => {
    stubFetch(() => new Response('denied', { status: 403 }));
    await expect(store().putMessageBody('msg_1', 'x')).rejects.toThrow(
      'Storage PUT failed (403): denied'
    );
  });

  it('deletes a message body and tolerates a missing object', async () => {
    const requests = stubFetch(() => new Response(null, { status: 204 }));
    await store().deleteMessageBody('messages/msg_1');
    expect(requests.map(r => r.method)).toEqual(['DELETE']);

    stubFetch(() => new Response('gone', { status: 404 }));
    await expect(store().deleteMessageBody('messages/msg_2')).resolves.toBeUndefined();
  });

  it('throws when a DELETE fails for another reason', async () => {
    stubFetch(() => new Response('nope', { status: 403 }));
    await expect(store().deleteAttachment('attachments/m/a/f.txt')).rejects.toThrow(
      'Storage DELETE failed (403): nope'
    );
  });

  it('stores an attachment with its content type and reads it back', async () => {
    const data = new TextEncoder().encode('file body').buffer;
    const requests = stubFetch((request) => {
      if (request.method === 'PUT') return new Response('', { status: 200 });
      return new Response('file body', { status: 200, headers: { 'content-type': 'text/plain' } });
    });

    const storage = store();
    const key = await storage.putAttachment('msg_1', 'att_1', 'notes.txt', data, 'text/plain');
    expect(key).toBe('attachments/msg_1/att_1/notes.txt');
    expect(requests[0].url).toBe('https://s3.test/mailgent/attachments/msg_1/att_1/notes.txt');
    expect(requests[0].headers.get('content-type')).toBe('text/plain');

    const object = await storage.getAttachment(key);
    expect(object?.contentType).toBe('text/plain');
    expect(new TextDecoder().decode(object?.body)).toBe('file body');
  });

  it('defaults the attachment content type and returns null when missing', async () => {
    stubFetch((request) =>
      request.method === 'GET' ? new Response('', { status: 404 }) : new Response('', { status: 200 })
    );
    const storage = store();
    expect(await storage.getAttachment('attachments/m/a/f.bin')).toBeNull();

    // No content-type header on the response: fall back to octet-stream
    stubFetch(() => new Response(new TextEncoder().encode('bytes'), { status: 200 }));
    const object = await storage.getAttachment('attachments/m/a/f.bin');
    expect(object?.contentType).toBe('application/octet-stream');
  });

  it('escapes key segments in the object URL', async () => {
    const requests = stubFetch(() => new Response('', { status: 200 }));
    await store().putMessageBody('msg/with space', 'x');
    expect(requests[0].url).toBe('https://s3.test/mailgent/messages/msg/with%20space');
  });

  it('strips trailing slashes from the endpoint', async () => {
    const requests = stubFetch(() => new Response('', { status: 200 }));
    const storage = new StorageService({ ...config, endpoint: 'https://s3.test//' });
    await storage.putMessageBody('m1', 'x');
    expect(requests[0].url).toBe('https://s3.test/mailgent/messages/m1');
  });

  it('lists attachments across pages of a truncated LIST response', async () => {
    let page = 0;
    const requests = stubFetch(() => {
      page++;
      const body =
        page === 1
          ? xml(
              '<Contents><Key>attachments/msg_1/a/f1.txt</Key></Contents>' +
                '<IsTruncated>true</IsTruncated>' +
                '<NextContinuationToken>tok&amp;1</NextContinuationToken>'
            )
          : xml('<Contents><Key>attachments/msg_1/b/f2.txt</Key></Contents><IsTruncated>false</IsTruncated>');
      return new Response(body, { status: 200 });
    });

    const keys = await store().listAttachments('msg_1');

    expect(keys).toEqual(['attachments/msg_1/a/f1.txt', 'attachments/msg_1/b/f2.txt']);
    expect(requests[0].url).toContain('list-type=2');
    expect(requests[0].url).toContain('prefix=attachments%2Fmsg_1%2F');
    // The continuation token is decoded before it is sent back
    expect(requests[1].url).toContain('continuation-token=tok%261');
  });

  it('throws when LIST fails', async () => {
    stubFetch(() => new Response('boom', { status: 403 }));
    await expect(store().listAttachments('msg_1')).rejects.toThrow('Storage LIST failed (403): boom');
  });

  it('deletes every attachment of a message', async () => {
    const requests = stubFetch((request) => {
      if (request.method === 'DELETE') return new Response(null, { status: 204 });
      return new Response(
        xml('<Contents><Key>attachments/m1/a/one.txt</Key></Contents><Contents><Key>attachments/m1/b/two.txt</Key></Contents>'),
        { status: 200 }
      );
    });

    await store().deleteMessageAttachments('m1');

    const deleted = requests.filter(r => r.method === 'DELETE').map(r => r.url);
    expect(deleted).toHaveLength(2);
    expect(deleted[0]).toBe('https://s3.test/mailgent/attachments/m1/a/one.txt');
    expect(deleted[1]).toBe('https://s3.test/mailgent/attachments/m1/b/two.txt');
  });

  it('generates a pre-signed download URL', async () => {
    const url = await store().generateSignedUrl('attachments/m/a/f.txt', 120);
    const parsed = new URL(url);

    expect(parsed.origin + parsed.pathname).toBe('https://s3.test/mailgent/attachments/m/a/f.txt');
    expect(parsed.searchParams.get('X-Amz-Expires')).toBe('120');
    expect(parsed.searchParams.get('X-Amz-Signature')).toBeTruthy();
    expect(parsed.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
  });
});

describe('createStorage', () => {
  const bindings = {
    S3_ENDPOINT: config.endpoint,
    S3_BUCKET: config.bucket,
    S3_REGION: config.region,
    S3_ACCESS_KEY_ID: config.accessKeyId,
    S3_SECRET_ACCESS_KEY: config.secretAccessKey,
  };

  it('builds a StorageService from the environment bindings', () => {
    expect(createStorage(bindings)).toBeInstanceOf(StorageService);
  });

  it('prefers an injected StorageService', () => {
    const injected = store();
    expect(createStorage({ ...bindings, STORAGE: injected } as never)).toBe(injected);
  });
});
