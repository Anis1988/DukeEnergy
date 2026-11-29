import { db } from './store.js';

/**
 * 📊 What homes in your state pay per kWh on average: U.S. Energy Information Administration (EIA), monthly retail
 * sales, residential sector (revenue ÷ kWh sold, so delivery and riders are in it, like your all-in price).
 * Optional: EIA_API_KEY (free, eia.gov/opendata). Without it, or when EIA doesn't answer, nothing is shown.
 * Cached 7 days (EIA publishes once a month, about two months late).
 */
export interface StateRate {
  state: string;
  /** "2026-09" */
  period: string;
  /** ¢ per kWh. */
  cents: number;
  /** Same month a year before, when EIA has it. */
  yearAgo?: number;
}

export async function stateRate(state: string): Promise<StateRate | null> {
  const key = process.env.EIA_API_KEY;
  if (!key || !/^[A-Z]{2}$/.test(state)) return null;
  const ck = `de:eia:${state}`;
  const cached = await db()?.get<StateRate>(ck);
  if (cached) return cached;
  const u = new URL('https://api.eia.gov/v2/electricity/retail-sales/data/');
  u.searchParams.set('api_key', key);
  u.searchParams.set('frequency', 'monthly');
  u.searchParams.append('data[0]', 'price');
  u.searchParams.append('facets[stateid][]', state);
  u.searchParams.append('facets[sectorid][]', 'RES');
  u.searchParams.append('sort[0][column]', 'period');
  u.searchParams.append('sort[0][direction]', 'desc');
  u.searchParams.set('length', '13');
  try {
    const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const rows = (((await r.json()) as any)?.response?.data ?? []) as { period: string; price: string | number | null }[];
    const good = rows.filter((x) => /^\d{4}-\d{2}$/.test(x.period) && Number(x.price) > 0);
    if (!good.length) return null;
    const last = good[0];
    const ago = good.find((x) => x.period === `${Number(last.period.slice(0, 4)) - 1}${last.period.slice(4)}`);
    const out: StateRate = { state, period: last.period, cents: Number(last.price), yearAgo: ago ? Number(ago.price) : undefined };
    await db()?.set(ck, out, { ex: 7 * 86400 });
    return out;
  } catch {
    return null;
  }
}
