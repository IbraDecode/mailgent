// Sets up Cloudflare Email Routing for every zone in the account except the
// excluded ones, and points it at the Mailgent worker.
//
// Usage:
//   CLOUDFLARE_API_TOKEN=... node scripts/setup-email-routing.mjs [workerName] [--exclude=ibracode.dev,...] [--dry-run]
//
// The token needs: Zone:Read, DNS:Edit and Email Routing:Edit for the zones.

const API = 'https://api.cloudflare.com/client/v4';
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) {
  console.error('CLOUDFLARE_API_TOKEN is required');
  process.exit(1);
}

const args = process.argv.slice(2);
const worker = args.find((a) => !a.startsWith('--')) || 'mailgent';
const exclude = (args.find((a) => a.startsWith('--exclude='))?.split('=')[1] || 'ibracode.dev')
  .split(',')
  .map((d) => d.trim())
  .filter(Boolean);
const dryRun = args.includes('--dry-run');

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...init.headers },
  });
  const data = await res.json();
  if (!data.success) {
    throw new Error(`${init.method || 'GET'} ${path}: ${JSON.stringify(data.errors)}`);
  }
  return data.result;
}

const zones = await api('/zones?per_page=50');
console.log(`Zones: ${zones.map((z) => z.name).join(', ')}`);
console.log(`Excluded: ${exclude.join(', ') || '(none)'} - worker: ${worker}${dryRun ? ' (dry run)' : ''}`);

for (const zone of zones) {
  if (exclude.includes(zone.name)) {
    console.log(`- ${zone.name}: skipped`);
    continue;
  }

  try {
    const routing = await api(`/zones/${zone.id}/email/routing`);
    console.log(`- ${zone.name}: email routing enabled=${routing.enabled} status=${routing.status}`);

    if (!routing.enabled && !dryRun) {
      await api(`/zones/${zone.id}/email/routing/enable`, { method: 'POST' });
      console.log(`  enabled email routing`);
    }

    const catchAll = await api(`/zones/${zone.id}/email/routing/rules/catch_all`);
    const action = catchAll.actions?.[0];
    console.log(`  catch-all currently: ${action ? `${action.type} ${JSON.stringify(action.value ?? '')}` : 'none'}`);

    if (action?.type === 'forward') {
      console.log(`  catch-all left untouched (forwards to ${JSON.stringify(action.value)})`);
    } else if (!dryRun) {
      await api(`/zones/${zone.id}/email/routing/rules/catch_all`, {
        method: 'PUT',
        body: JSON.stringify({
          name: 'Mailgent',
          enabled: true,
          matchers: [{ type: 'all' }],
          actions: [{ type: 'worker', value: [worker] }],
        }),
      });
      console.log(`  catch-all -> worker ${worker}`);
    }

    // DMARC (report-only) if it does not exist yet
    const dmarc = await api(`/zones/${zone.id}/dns_records?type=TXT&name=_dmarc.${zone.name}`);
    if (dmarc.length === 0 && !dryRun) {
      await api(`/zones/${zone.id}/dns_records`, {
        method: 'POST',
        body: JSON.stringify({
          type: 'TXT',
          name: `_dmarc.${zone.name}`,
          content: `v=DMARC1; p=none; rua=mailto:dmarc@${zone.name}`,
          ttl: 3600,
        }),
      });
      console.log(`  added DMARC record`);
    }
  } catch (error) {
    console.error(`- ${zone.name}: ERROR ${error.message}`);
  }
}
