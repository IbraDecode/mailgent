// ============================================================================
// Storage Service - S3-compatible object storage
// ============================================================================

import { AwsClient } from 'aws4fetch';

export interface S3StorageConfig {
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  bucket: string;
}

// Minimal shape of an S3 ListObjectsV2 response. S3 answers with XML; only the
// fields the storage service needs are extracted.
interface S3ListResponse {
  keys: string[];
  isTruncated: boolean;
  nextContinuationToken?: string;
}

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseListResponse(xml: string): S3ListResponse {
  const keys = Array.from(xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g), m => decodeXmlEntities(m[1]));
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
  const token = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
  return {
    keys,
    isTruncated: truncated,
    nextContinuationToken: token ? decodeXmlEntities(token[1]) : undefined,
  };
}

export class StorageService {
  private client: AwsClient;
  private endpoint: string;
  private bucket: string;

  constructor(config: S3StorageConfig) {
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      region: config.region,
      service: 's3',
    });
    this.endpoint = config.endpoint.replace(/\/+$/, '');
    this.bucket = config.bucket;
  }

  private objectUrl(key: string): string {
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return `${this.endpoint}/${this.bucket}/${encoded}`;
  }

  private async put(rawKey: string, body: string | ArrayBuffer, contentType: string): Promise<string> {
    const res = await this.client.fetch(this.objectUrl(rawKey), {
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      body,
    });
    if (!res.ok) {
      throw new Error(`Storage PUT failed (${res.status}): ${await res.text()}`);
    }
    return rawKey;
  }

  private async get(key: string): Promise<Response | null> {
    const res = await this.client.fetch(this.objectUrl(key));
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Storage GET failed (${res.status}): ${await res.text()}`);
    }
    return res;
  }

  private async remove(key: string): Promise<void> {
    const res = await this.client.fetch(this.objectUrl(key), { method: 'DELETE' });
    if (!res.ok && res.status !== 404) {
      throw new Error(`Storage DELETE failed (${res.status}): ${await res.text()}`);
    }
  }

  private async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const params = new URLSearchParams({ 'list-type': '2', prefix });
      if (token) params.set('continuation-token', token);
      const res = await this.client.fetch(
        `${this.endpoint}/${this.bucket}?${params.toString()}`
      );
      if (!res.ok) {
        throw new Error(`Storage LIST failed (${res.status}): ${await res.text()}`);
      }
      const data = parseListResponse(await res.text());
      keys.push(...data.keys);
      token = data.isTruncated ? data.nextContinuationToken : undefined;
    } while (token);
    return keys;
  }

  // =============================================================================
  // Message Bodies
  // =============================================================================

  async putMessageBody(messageId: string, rawEmail: string): Promise<string> {
    return this.put(`messages/${messageId}`, rawEmail, 'message/rfc822');
  }

  async getMessageBody(key: string): Promise<string | null> {
    const res = await this.get(key);
    return res ? res.text() : null;
  }

  async deleteMessageBody(key: string): Promise<void> {
    await this.remove(key);
  }

  // =============================================================================
  // Attachments
  // =============================================================================

  async putAttachment(
    messageId: string,
    attachmentId: string,
    filename: string,
    data: ArrayBuffer,
    contentType: string
  ): Promise<string> {
    return this.put(
      `attachments/${messageId}/${attachmentId}/${filename}`,
      data,
      contentType
    );
  }

  // Returns the attachment body and content type, or null when missing
  async getAttachment(key: string): Promise<{ body: ArrayBuffer; contentType: string } | null> {
    const res = await this.get(key);
    if (!res) return null;
    return {
      body: await res.arrayBuffer(),
      contentType: res.headers.get('content-type') || 'application/octet-stream',
    };
  }

  async deleteAttachment(key: string): Promise<void> {
    await this.remove(key);
  }

  // =============================================================================
  // Generate Signed URL (for attachment downloads)
  // =============================================================================

  async generateSignedUrl(key: string, expiresIn = 3600): Promise<string> {
    const url = new URL(this.objectUrl(key));
    url.searchParams.set('X-Amz-Expires', String(expiresIn));
    const signed = await this.client.sign(url.toString(), {
      method: 'GET',
      aws: { signQuery: true },
    });
    return signed.url;
  }

  // =============================================================================
  // Batch Operations
  // =============================================================================

  async listAttachments(messageId: string): Promise<string[]> {
    return this.list(`attachments/${messageId}/`);
  }

  async deleteMessageAttachments(messageId: string): Promise<void> {
    const keys = await this.list(`attachments/${messageId}/`);
    for (const key of keys) {
      await this.remove(key);
    }
  }
}

// Build a StorageService from the worker's environment bindings.
// A StorageService instance may be supplied directly (used by tests).
export function createStorage(env: {
  S3_ENDPOINT: string;
  S3_BUCKET: string;
  S3_REGION: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
}): StorageService {
  const injected = (env as { STORAGE?: StorageService }).STORAGE;
  if (injected) return injected as StorageService;
  return new StorageService({
    endpoint: env.S3_ENDPOINT,
    bucket: env.S3_BUCKET,
    region: env.S3_REGION,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  });
}

// Helper to get attachment info from key
export function parseAttachmentKey(key: string): {
  messageId: string;
  attachmentId: string;
  filename: string;
} | null {
  const parts = key.split('/');
  if (parts.length !== 4 || parts[0] !== 'attachments') {
    return null;
  }
  return {
    messageId: parts[1],
    attachmentId: parts[2],
    filename: parts[3],
  };
}
