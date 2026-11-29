import { storeReady } from './store.js';
import type { KeyState } from '../src/lib/types.js';

/**
 * 🗝️ Every key the server can use, for Settings → Keys on the server. Only "set or not" leaves the
 * server, never a value.
 */
const has = (k: string) => Boolean(process.env[k]?.trim());

export function keyStatus(): KeyState[] {
  return [
    { name: 'Upstash Redis (storage)', env: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'], for: 'Keeps your Duke login, settings and cached usage (required)', url: 'https://vercel.com/marketplace/upstash', set: storeReady() },
    { name: 'Anthropic (Claude)', env: ['ANTHROPIC_API_KEY'], for: '🤖 Ask AI about a supplier offer (only when you tap it)', url: 'https://console.anthropic.com/settings/keys', set: has('ANTHROPIC_API_KEY') },
    { name: 'U.S. EIA', env: ['EIA_API_KEY'], for: '📊 Average price per kWh in your state, under Your price (free)', url: 'https://www.eia.gov/opendata/register.php', set: has('EIA_API_KEY') },
    { name: 'Cron secret', env: ['CRON_SECRET'], for: '🔐 Only Vercel’s scheduler can start the morning check (make one under Alerts)', url: 'https://vercel.com/docs/cron-jobs/manage-cron-jobs#securing-cron-jobs', set: has('CRON_SECRET') },
  ];
}
