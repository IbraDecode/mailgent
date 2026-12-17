// Unit tests for the webhook/inbound signature helpers.
import { describe, it, expect } from 'vitest';
import {
  signPayload,
  verifySignature,
  generateWebhookSecret,
} from '../../src/lib/signature';

const SECRET = 'whsec_test';
const now = () => Math.floor(Date.now() / 1000);

describe('signPayload', () => {
  it('produces a Svix-style t=<ts>,v1=<hex> signature', async () => {
    const sig = await signPayload('{"a":1}', SECRET, 1700000000);
    expect(sig).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/);
  });

  it('is deterministic for the same input and timestamp', async () => {
    const a = await signPayload('payload', SECRET, 1700000000);
    const b = await signPayload('payload', SECRET, 1700000000);
    expect(a).toBe(b);
  });

  it('changes with the payload, the secret and the timestamp', async () => {
    const base = await signPayload('payload', SECRET, 1700000000);
    expect(await signPayload('other', SECRET, 1700000000)).not.toBe(base);
    expect(await signPayload('payload', 'other-secret', 1700000000)).not.toBe(base);
    expect(await signPayload('payload', SECRET, 1700000001)).not.toBe(base);
  });

  it('defaults the timestamp to now', async () => {
    const before = now();
    const sig = await signPayload('payload', SECRET);
    const after = now();
    const ts = parseInt(sig.slice(2, sig.indexOf(',')), 10);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });
});

describe('verifySignature', () => {
  it('accepts a signature produced by signPayload', async () => {
    const payload = '{"event":"message.received"}';
    const sig = await signPayload(payload, SECRET);
    expect(await verifySignature(payload, sig, SECRET)).toBe(true);
  });

  it('rejects a payload that was modified after signing', async () => {
    const sig = await signPayload('original', SECRET);
    expect(await verifySignature('tampered', sig, SECRET)).toBe(false);
  });

  it('rejects a signature from another secret', async () => {
    const sig = await signPayload('payload', SECRET);
    expect(await verifySignature('payload', sig, 'different-secret')).toBe(false);
  });

  it('rejects a signature outside the tolerance window', async () => {
    const stale = now() - 600;
    const sig = await signPayload('payload', SECRET, stale);
    expect(await verifySignature('payload', sig, SECRET)).toBe(false);
    // A wider tolerance accepts it again
    expect(await verifySignature('payload', sig, SECRET, 3600)).toBe(true);
  });

  it('rejects malformed signatures', async () => {
    expect(await verifySignature('payload', '', SECRET)).toBe(false);
    expect(await verifySignature('payload', 'v1=abc', SECRET)).toBe(false);
    expect(await verifySignature('payload', 't=1700000000', SECRET)).toBe(false);
    expect(await verifySignature('payload', 't=notanumber,v1=abc', SECRET)).toBe(false);
    expect(await verifySignature('payload', 't=1700000000,v1=', SECRET)).toBe(false);
  });

  it('rejects a signature of the wrong length', async () => {
    const ts = now();
    expect(await verifySignature('payload', `t=${ts},v1=abcd`, SECRET)).toBe(false);
  });

  it('ignores extra scheme parts', async () => {
    const payload = 'payload';
    const sig = await signPayload(payload, SECRET);
    expect(await verifySignature(payload, `${sig},v2=deadbeef`, SECRET)).toBe(true);
  });
});

describe('generateWebhookSecret', () => {
  it('returns a 64-character hex string', () => {
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is random', () => {
    expect(generateWebhookSecret()).not.toBe(generateWebhookSecret());
  });
});
