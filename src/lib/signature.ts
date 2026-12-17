// ============================================================================
// Webhook Signature Utilities
// ============================================================================

/**
 * Generate webhook signature for verification
 * Compatible with Svix-style signatures
 */
export async function signPayload(
  payload: string,
  secret: string,
  timestamp?: number
): Promise<string> {
  const ts = timestamp || Math.floor(Date.now() / 1000);
  const signatureInput = `${ts}.${payload}`;
  
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const messageData = encoder.encode(signatureInput);
  
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, messageData);
  const signatureArray = Array.from(new Uint8Array(sig));
  const signatureHex = signatureArray.map(b => b.toString(16).padStart(2, '0')).join('');
  
  return `t=${ts},v1=${signatureHex}`;
}

/**
 * Verify webhook signature
 */
export async function verifySignature(
  payload: string,
  sig: string,
  secret: string,
  tolerance = 300 // 5 minutes
): Promise<boolean> {
  // Parse signature
  const parts = sig.split(',');
  const timestampPart = parts.find(p => p.startsWith('t='));
  const signaturePart = parts.find(p => p.startsWith('v1='));
  
  if (!timestampPart || !signaturePart) {
    return false;
  }
  
  const timestamp = parseInt(timestampPart.slice(2), 10);
  const expectedSig = signaturePart.slice(3);

  if (!Number.isFinite(timestamp) || !expectedSig) {
    return false;
  }

  // Check timestamp tolerance
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) {
    return false;
  }

  // Verify signature over the exact string the signer produced
  const signatureInput = `${timestamp}.${payload}`;
  
  const encoder = new TextEncoder();
  const keyData = encoder.encode(secret);
  const messageData = encoder.encode(signatureInput);
  
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, messageData);
  const signatureArray = Array.from(new Uint8Array(signature));
  const signatureHex = signatureArray.map(b => b.toString(16).padStart(2, '0')).join('');
  
  // Constant-time comparison
  if (signatureHex.length !== expectedSig.length) {
    return false;
  }
  
  let result = 0;
  for (let i = 0; i < signatureHex.length; i++) {
    result |= signatureHex.charCodeAt(i) ^ expectedSig.charCodeAt(i);
  }
  
  return result === 0;
}

// Generate webhook secret
export function generateWebhookSecret(): string {
  const array = new Uint8Array(32);
  crypto.getRandomValues(array);
  return Array.from(array).map(b => b.toString(16).padStart(2, '0')).join('');
}
