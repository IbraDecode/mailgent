// ============================================================================
// Storage Service - R2 Operations
// ============================================================================

import type { R2Bucket } from '@cloudflare/workers-types';

export class StorageService {
  constructor(private bucket: R2Bucket) {}

  // =============================================================================
  // Message Bodies
  // =============================================================================

  async putMessageBody(messageId: string, rawEmail: string): Promise<string> {
    const key = `messages/${messageId}`;
    await this.bucket.put(key, rawEmail, {
      httpMetadata: {
        contentType: 'message/rfc822',
      },
    });
    return key;
  }

  async getMessageBody(key: string): Promise<string | null> {
    const object = await this.bucket.get(key);
    if (!object) return null;
    
    const text = await object.text();
    return text;
  }

  async deleteMessageBody(key: string): Promise<void> {
    await this.bucket.delete(key);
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
    const key = `attachments/${messageId}/${attachmentId}/${filename}`;
    await this.bucket.put(key, data, {
      httpMetadata: {
        contentType,
      },
    });
    return key;
  }

  async getAttachment(key: string): Promise<R2Object | null> {
    return this.bucket.get(key);
  }

  async deleteAttachment(key: string): Promise<void> {
    await this.bucket.delete(key);
  }

  // =============================================================================
  // Generate Signed URL (for attachment downloads)
  // =============================================================================

  async generateSignedUrl(key: string, _expiresIn = 3600): Promise<string> {
    // Note: R2 doesn't have built-in signed URLs in Workers
    // For production, you'd use a different approach
    // This is a placeholder - implement based on your needs
    return key;
  }

  // =============================================================================
  // Batch Operations
  // =============================================================================

  async listAttachments(messageId: string): Promise<string[]> {
    const prefix = `attachments/${messageId}/`;
    const objects = await this.bucket.list({ prefix });
    return objects.objects.map(o => o.key);
  }

  async deleteMessageAttachments(messageId: string): Promise<void> {
    const prefix = `attachments/${messageId}/`;
    const objects = await this.bucket.list({ prefix });
    
    // Delete in batches of 100
    const keys = objects.objects.map(o => o.key);
    if (keys.length > 0) {
      await this.bucket.delete(keys);
    }
  }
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
