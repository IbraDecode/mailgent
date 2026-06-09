// ============================================================================
// Utility Functions
// ============================================================================

import { nanoid } from 'nanoid';

// Generate unique ID with prefix
export function generateId(prefix: string): string {
  return `${prefix}_${nanoid(16)}`;
}

// Parse pagination params
export function parsePagination(c: { req: { query: (key: string) => string | undefined } }): {
  limit: number;
  pageToken?: string;
  ascending: boolean;
} {
  const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100) || 20;
  const pageToken = c.req.query('page_token');
  const ascending = c.req.query('ascending') === 'true';

  return { limit, pageToken, ascending };
}

// Parse boolean query param
export function parseBoolean(value: string | undefined, defaultValue = false): boolean {
  if (value === undefined) return defaultValue;
  return value === 'true' || value === '1';
}

// Parse array query param (repeatable)
export function parseArray(value: string | string[] | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return [value];
}

// Parse ISO date string to timestamp
export function parseDate(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  return isNaN(date.getTime()) ? undefined : date.getTime();
}

// Format timestamp to ISO string
export function formatDate(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

// Parse labels from query
export function parseLabels(value: string | string[] | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return [value];
}

// Validate required fields
export function validateRequired(
  data: Record<string, unknown>,
  fields: string[]
): { valid: boolean; errors: { field: string; message: string }[] } {
  const errors: { field: string; message: string }[] = [];

  for (const field of fields) {
    const value = data[field];
    if (value === undefined || value === null || value === '') {
      errors.push({ field, message: `${field} is required` });
    }
  }

  return { valid: errors.length === 0, errors };
}

// Generate page token (simple base64 encode)
export function encodePageToken(data: string): string {
  return btoa(data);
}

export function decodePageToken(token: string): string | null {
  try {
    return atob(token);
  } catch {
    return null;
  }
}

// Validate email format
export function isValidEmail(email: string): boolean {
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return emailRegex.test(email);
}

// Validate array of emails
export function validateEmails(emails: string | string[]): { valid: boolean; errors: string[] } {
  const list = Array.isArray(emails) ? emails : [emails];
  const errors: string[] = [];

  for (const email of list) {
    if (!isValidEmail(email)) {
      errors.push(`Invalid email address: ${email}`);
    }
  }

  return { valid: errors.length === 0, errors };
}

// Sanitize filename for attachments
export function sanitizeFilename(filename: string): string {
  // Remove path traversal attempts and invalid characters
  return filename
    .replace(/\.\./g, '')
    .replace(/[<>:"|?*]/g, '_')
    .slice(0, 255);
}

// Parse content disposition
export function parseContentDisposition(value: string | undefined): 'inline' | 'attachment' {
  return value === 'inline' ? 'inline' : 'attachment';
}
