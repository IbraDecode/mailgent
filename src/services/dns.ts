// ============================================================================
// DNS Service - domain verification and required records
// Uses DNS-over-HTTPS (Cloudflare 1.1.1.1) so it works inside Workers.
// ============================================================================

import type { Domain } from '../types';

const DOH_URL = 'https://cloudflare-dns.com/dns-query';

// Returns the answer records (data strings) for a name/type pair
export async function lookupDns(name: string, type: 'TXT' | 'MX'): Promise<string[]> {
  const url = `${DOH_URL}?name=${encodeURIComponent(name)}&type=${type}`;
  const res = await fetch(url, { headers: { Accept: 'application/dns-json' } });
  if (!res.ok) return [];

  const data = (await res.json()) as { Answer?: Array<{ data: string }> };
  return (data.Answer ?? []).map((a) => a.data);
}

export interface DnsRecord {
  type: 'TXT' | 'MX';
  name: string;
  content: string;
  purpose: string;
}

// Records an operator needs for a domain: ownership verification, SPF,
// DMARC, and - when the deployment has its own DKIM key - the DKIM public key.
// The MX records are managed by Cloudflare Email Routing itself.
export function domainDnsRecords(domain: Domain, dkimSelector = 'mailgent'): DnsRecord[] {
  const records: DnsRecord[] = [
    {
      type: 'TXT',
      name: `_mailgent.${domain.name}`,
      content: `mailgent-verify=${domain.verificationToken ?? ''}`,
      purpose: 'Domain ownership verification',
    },
    {
      type: 'TXT',
      name: domain.name,
      content: 'v=spf1 include:_spf.mx.cloudflare.net ~all',
      purpose: 'SPF (outbound mail through Cloudflare Email Routing)',
    },
    {
      type: 'TXT',
      name: `_dmarc.${domain.name}`,
      content: `v=DMARC1; p=none; rua=mailto:dmarc@${domain.name}`,
      purpose: 'DMARC (report-only)',
    },
  ];

  if (domain.dkimPublicKey) {
    records.push({
      type: 'TXT',
      name: `${dkimSelector}._domainkey.${domain.name}`,
      content: `v=DKIM1; k=rsa; p=${domain.dkimPublicKey}`,
      purpose: 'DKIM (own outbound signing key)',
    });
  }

  return records;
}

// A domain is verified when either the ownership TXT record is published, or
// the domain already uses Cloudflare Email Routing (MX) - which also proves
// control over the domain.
export async function checkDomainDns(
  domain: Domain
): Promise<
  | { verified: true; reason: string; method: 'txt' | 'mx' }
  | { verified: false; reason: string }
> {
  const token = domain.verificationToken ?? '';

  const txt = await lookupDns(`_mailgent.${domain.name}`, 'TXT');
  if (token && txt.some((t) => t.includes(`mailgent-verify=${token}`))) {
    return { verified: true, reason: 'ownership TXT record found', method: 'txt' };
  }

  const mx = await lookupDns(domain.name, 'MX');
  if (mx.some((m) => m.includes('mx.cloudflare.net'))) {
    return { verified: true, reason: 'Cloudflare Email Routing MX found', method: 'mx' };
  }

  return {
    verified: false,
    reason: `publish TXT _mailgent.${domain.name} = mailgent-verify=${token} (or enable Cloudflare Email Routing)`,
  };
}
