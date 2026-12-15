// ============================================================================
// Attachment helpers - base64 decoding and safe object-storage filenames
// ============================================================================

// Decode a base64 payload. Line breaks and other whitespace (as produced by
// MIME encoders) are ignored.
export function base64ToBytes(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, '');
  if (!cleaned) return new Uint8Array(0);

  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// Keep a filename usable as a single object-storage key segment and as a
// Content-Disposition value: no path separators, quotes or line breaks.
export function sanitizeAttachmentFilename(filename: string): string {
  const cleaned = filename
    .replace(/[\\/\r\n"]/g, '_')
    .replace(/\.\./g, '_')
    .trim();
  return cleaned || 'attachment.bin';
}

// Encode bytes as base64 for a MIME part. Converted in chunks so a large
// attachment does not blow the argument list of String.fromCharCode.
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
