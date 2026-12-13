// Generates an RSA key pair for Mailgent's own DKIM signing.
//
// Usage:
//   node scripts/generate-dkim-key.mjs [selector] [domain]
//
// It only prints values - it writes nothing and creates no DNS record:
//   - the PKCS#8 private key, to store as the DKIM_PRIVATE_KEY secret
//   - the public key, to PATCH onto the domain (dkimPublicKey)
//   - the TXT record to publish at <selector>._domainkey.<domain>
import { generateKeyPairSync } from 'node:crypto';

const selector = process.argv[2] || 'mailgent';
const domain = process.argv[3] || '<your-domain>';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicBase64 = Buffer.from(publicKey.export({ type: 'spki', format: 'der' })).toString(
  'base64'
);

console.log('Private key - store it as a secret, never commit it:');
console.log(privatePem);
console.log('  wrangler secret put DKIM_PRIVATE_KEY');
console.log(`  # [vars] DKIM_SELECTOR = "${selector}" (or omit it, the default is "mailgent")`);
console.log('');
console.log('Public key - PATCH /v0/domains/<id> with:');
console.log(JSON.stringify({ dkimPublicKey: publicBase64 }));
console.log('');
console.log(`DNS TXT record at ${selector}._domainkey.${domain}:`);
console.log(`  v=DKIM1; k=rsa; p=${publicBase64}`);
