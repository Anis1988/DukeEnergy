import { AUTH0, AUTH0_CLIENT, CLIENT_ID, REDIRECT_URI } from '../src/lib/dukeConfig.js';
import type { Meter, Point, Usage } from '../src/lib/types.js';
import { db } from './store.js';

/**
 * Duke Energy's phone-app servers, the way the open-source aiodukeenergy library talks to them
 * (github.com/hunterjm/aiodukeenergy). Not an official API: if Duke changes its app, this file is what to update.
 *
 * Login: Auth0 (login.duke-energy.com) gives an id token → Duke's /login/auth-token turns it into an API token
 * (30 min). The Auth0 refresh token keeps you logged in, so you log in only once.
 */
const API = 'https://api-v2.cma.duke-energy.app';
const DE_CLIENT_ID = 'HO2JKfv2dVuXhLHhleDr1s6fgVlPduGxVBO6GaS3dDjE7Kp8';
const DE_CLIENT_SECRET = 'g4236o8ROFMD4JuVI4tsgLY7NiIEGXQgzzCnH9RiRrvFC6IN4KFg3A6dBmGIIuW6';
const UA = 'Duke%20Energy/1374 CFNetwork/3896.100.1.2.1 Darwin/27.0.0';
/** Duke's whole service area is on Eastern time (the API wants local dates). */
const TZ = 'America/New_York';

const LOGIN = 'de:login';
const METERS = 'de:meters';
/** The last meter list that worked, kept with no expiry: usage keeps working if Duke's account lookup breaks. */
const METERS_LAST = 'de:meters:last';
const LOCK = 'de:lock';

export class DukeError extends Error {
  constructor(message: string, readonly status = 502, readonly relogin = false) {
    super(message);
  }
}

interface Login {
  access: string;
  refresh?: string;
  id: string;
  email?: string;
  userId?: string;
  /** Duke API token and when it runs out (ms). */
  de?: string;
  deExp?: number;
  since: string;
}

function claims(jwt: string | undefined): Record<string, any> {
  try {
    const part = (jwt ?? '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(part, 'base64').toString('utf8'));
  } catch {
    return {};
  }
}
const expired = (jwt: string | undefined) => {
  const exp = Number(claims(jwt).exp);
  return !exp || exp * 1000 < Date.now() + 60_000;
};

async function auth0Token(body: Record<string, string>): Promise<{ access_token: string; refresh_token?: string; id_token: string }> {
  const r = await fetch(`${AUTH0}/oauth/token`, {
    method: 'POST',
    headers: { 'accept-language': 'en_US', 'auth0-client': AUTH0_CLIENT, 'Content-Type': 'application/json; charset=utf-8', 'User-Agent': UA },
    body: JSON.stringify({ client_id: CLIENT_ID, ...body }),
  });
  const text = await r.text();
  if (!r.ok) {
    let why = '';
    try { why = JSON.parse(text).error_description ?? ''; } catch { /* not JSON */ }
    throw new DukeError(`Duke's login said no (${r.status}${why ? `: ${why}` : ''}).`, r.status >= 500 ? 502 : 401, r.status < 500);
  }
  return JSON.parse(text);
}

export const loadLogin = async () => (await db()?.get<Login>(LOGIN)) ?? null;
const saveLogin = async (l: Login) => void (await db()?.set(LOGIN, l));
export async function disconnect(): Promise<void> {
  await db()?.del(LOGIN);
  await db()?.del(METERS);
  await db()?.del(METERS_LAST);
}

/** Step 2 of connecting: the code from the address Duke landed on (+ the secret made on the device in step 1). */
export async function connect(code: string, verifier: string): Promise<Login> {
  const t = await auth0Token({ grant_type: 'authorization_code', code_verifier: verifier, code, redirect_uri: REDIRECT_URI });
  const c = claims(t.id_token);
  const login: Login = { access: t.access_token, refresh: t.refresh_token, id: t.id_token, email: c.email, userId: c.internal_identifier, since: new Date().toISOString() };
  await dukeToken(login);
  await db()?.del(METERS);
  return login;
}

async function dukeToken(l: Login): Promise<string> {
  const r = await fetch(`${API}/login/auth-token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${DE_CLIENT_ID}:${DE_CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'application/json',
      platform: 'iOS',
      'User-Agent': UA,
    },
    body: JSON.stringify({ idToken: l.id }),
  });
  if (!r.ok) throw new DukeError(`Duke's server refused the login (${r.status}). Connect again in Settings.`, r.status >= 500 ? 502 : 401, r.status < 500);
  const j = await r.json();
  l.de = j.access_token;
  l.deExp = Date.now() + (Number(j.expires_in) || 1800) * 1000;
  if (j.internalUserID) l.userId = j.internalUserID;
  await saveLogin(l);
  return l.de!;
}

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/**
 * A valid Duke API token. Several requests may arrive at once: one refreshes (a short lock in Redis), the others wait
 * and use its result (Auth0 replaces the refresh token each time, so two refreshes at once would log you out).
 */
async function apiToken(force = false): Promise<{ token: string; login: Login }> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const l = await loadLogin();
    if (!l) throw new DukeError('Not connected to Duke Energy yet.', 409, true);
    if (!force && l.de && (l.deExp ?? 0) > Date.now() + 60_000) return { token: l.de, login: l };
    const got = await db()?.set(LOCK, '1', { nx: true, ex: 25 });
    if (got === null) {
      await sleep(1000);
      force = false;
      continue;
    }
    try {
      if (expired(l.access) || expired(l.id)) {
        if (!l.refresh) throw new DukeError('Your Duke login ran out. Connect again in Settings.', 401, true);
        const t = await auth0Token({ grant_type: 'refresh_token', refresh_token: l.refresh });
        l.access = t.access_token;
        l.id = t.id_token;
        l.refresh = t.refresh_token ?? l.refresh;
      }
      return { token: await dukeToken(l), login: l };
    } finally {
      await db()?.del(LOCK);
    }
  }
  throw new DukeError('Duke is busy, try again in a moment.', 503);
}

async function call<T>(method: 'GET' | 'POST', path: string, data: Record<string, string>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const { token } = await apiToken(attempt > 0);
    const url = new URL(API + path);
    if (method === 'GET') for (const [k, v] of Object.entries(data)) url.searchParams.set(k, v);
    const r = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8', Accept: 'application/json', platform: 'iOS', 'User-Agent': UA },
      body: method === 'POST' ? JSON.stringify(data) : undefined,
    });
    if (r.status === 401 && attempt === 0) continue; // the API token was refused: get a fresh one once
    if (!r.ok) {
      // Duke's own JSON message when there is one (an HTML page means its network edge refused the request).
      const body = await r.text().catch(() => '');
      let why = '';
      try { why = String(JSON.parse(body).message ?? '').slice(0, 120); } catch { why = /<html/i.test(body) ? 'blocked by Duke’s network' : ''; }
      const hint = r.status === 403 || r.status === 404 ? ' Duke may have changed its app; Watt Watch needs an update for this.' : '';
      throw new DukeError(`Duke's server answered ${r.status} (${path}${why ? `: ${why}` : ''}).${hint}`, r.status === 401 ? 401 : 502, r.status === 401);
    }
    return (await r.json()) as T;
  }
}

/* ---------- Accounts and meters ---------- */

type RawMeter = Record<string, any> & { account: Record<string, any> };

/**
 * Your accounts and their meters. Duke moved the account lookup on Oct 29, 2026 (`/account-list`, which now answers
 * 403, became `/account/list`), spells "BP" in capitals and may leave out the source IDs that the other requests
 * still need: they are filled in the same way as aiodukeenergy-co 1.3.2 (github.com/crash0verride11/aiodukeenergy).
 */
async function fetchMeters(): Promise<RawMeter[]> {
  const { login } = await apiToken();
  const list = await call<{ accounts?: Record<string, any>[]; relatedBPNumber?: string; relatedBpNumber?: string }>('GET', '/account/list', {
    email: login.email ?? '',
    internalUserID: login.userId ?? '',
    fetchFreshData: 'true',
  });
  const relatedBp = list.relatedBPNumber || list.relatedBpNumber || '';
  const out: RawMeter[] = [];
  for (const raw of list.accounts ?? []) {
    const acc: Record<string, any> = {
      ...raw,
      primaryBpNumber: raw.primaryBPNumber || raw.primaryBpNumber || '',
      srcSysCd: raw.srcSysCd || 'ISU',
      srcAcctId: raw.srcAcctId || raw.accountNumber,
      srcAcctId2: raw.srcAcctId2 || '',
    };
    const details = await call<{ meterInfo?: Record<string, any>[] }>('GET', '/account-details-v2', {
      email: login.email ?? '',
      srcSysCd: acc.srcSysCd,
      srcAcctId: String(acc.srcAcctId ?? ''),
      primaryBpNumber: acc.primaryBpNumber,
      relatedBpNumber: relatedBp,
    });
    for (const m of details.meterInfo ?? []) out.push({ ...m, account: acc });
  }
  return out;
}

async function rawMeters(fresh = false): Promise<RawMeter[]> {
  if (!fresh) {
    const cached = await db()?.get<RawMeter[]>(METERS);
    if (cached?.length) return cached;
  }
  try {
    const out = await fetchMeters();
    if (out.length) {
      await db()?.set(METERS, out, { ex: 12 * 3600 });
      await db()?.set(METERS_LAST, out);
    }
    return out;
  } catch (e) {
    // A logged-out Duke login must still ask you to connect again; anything else falls back to the last good list.
    if (e instanceof DukeError && e.relogin) throw e;
    const last = await db()?.get<RawMeter[]>(METERS_LAST);
    if (last?.length) return last;
    throw e;
  }
}

/** Duke's states, from the first 3 digits of the ZIP code (when Duke's address has no state). */
const ZIP_STATES: [number, number, string][] = [[270, 289, 'NC'], [290, 299, 'SC'], [320, 349, 'FL'], [400, 427, 'KY'], [430, 459, 'OH'], [460, 479, 'IN']];
function stateOf(state: unknown, zip: unknown): string | undefined {
  if (typeof state === 'string' && /^[A-Za-z]{2}$/.test(state.trim())) return state.trim().toUpperCase();
  const z = Number(String(zip ?? '').slice(0, 3));
  return ZIP_STATES.find(([lo, hi]) => z >= lo && z <= hi)?.[2];
}

export async function meters(fresh = false): Promise<Meter[]> {
  return (await rawMeters(fresh)).map((m) => {
    const a = m.account.serviceAddressParsed ?? {};
    return {
      serial: String(m.serialNum),
      serviceType: String(m.serviceType ?? 'ELECTRIC'),
      account: String(m.account.accountNumber ?? '').slice(-4),
      address: [a.addressLine1, a.city].filter(Boolean).join(', '),
      state: stateOf(a.state, a.zipCode),
    };
  });
}

/* ---------- Dates (local, Eastern time) ---------- */

const pad = (n: number, w = 2) => String(n).padStart(w, '0');
/** "YYYY-MM-DD" ↔ a UTC Date used as a plain calendar date. */
const day = (s: string) => new Date(`${s}T00:00:00Z`);
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const addDays = (s: string, n: number) => ymd(new Date(day(s).getTime() + n * 86400_000));
const mdY = (s: string) => { const [y, m, d] = s.split('-'); return `${m}/${d}/${y}`; };
const daysBetween = (a: string, b: string) => Math.round((day(b).getTime() - day(a).getTime()) / 86400_000);

function easternNow() {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date())
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}.${pad(new Date().getMilliseconds(), 3)}` };
}
export const today = () => easternNow().date;

/** The Eastern UTC offset on a given date ("-04:00" in summer, "-05:00" in winter), not today's. */
function offsetOn(date: string): string {
  const name = new Intl.DateTimeFormat('en-US', { timeZone: TZ, timeZoneName: 'longOffset' }).formatToParts(new Date(`${date}T12:00:00Z`)).find((x) => x.type === 'timeZoneName')?.value;
  return String(name ?? '').replace('GMT', '') || '+00:00';
}

/**
 * Duke's "date" field: hourly = the start day at the current time; daily = the start month at today's day, minus
 * one day (copied from aiodukeenergy, which copied the phone app). The UTC offset is that day's (as in aiodukeenergy):
 * with today's, a summer day asked in winter late in the evening is another day in UTC.
 */
export function dateParam(interval: 'HOURLY' | 'DAILY', start: string): string {
  const now = easternNow();
  if (interval === 'HOURLY') return `${start}T${now.time}${offsetOn(start)}`;
  const [y, m] = start.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const d = addDays(`${y}-${pad(m)}-${pad(Math.min(Number(now.date.slice(8)), last))}`, -1);
  return `${d}T${now.time}${offsetOn(d)}`;
}

const hourLabel = (h: number) => `${pad(h % 12 === 0 ? 12 : h % 12)} ${h < 12 ? 'AM' : 'PM'}`;
const dayLabel = (s: string) => { const [y, m, d] = s.split('-'); return `${Number(m)}/${d}/${y}`; };

/**
 * Duke answers a plain list ("01 PM" or "10/24/2026" + usage), with gaps for missing readings and a repeated hour
 * when the clocks go back. Same walk as aiodukeenergy: each expected hour/day is matched to the next entry. The
 * repeated hour (1 AM on the day the clocks go back) is added to the first one, so that day's total stays whole.
 */
export function parse(arr: { date: string; usage: string | number; temperatureAvg?: number | string | null }[], interval: 'HOURLY' | 'DAILY', start: string, end: string): Usage {
  const days = daysBetween(start, end) + 1;
  const expected = interval === 'HOURLY' ? days * 24 : days;
  const total = arr.length + expected; // the walk stops at the end date
  const points: Point[] = [];
  let missing = 0;
  let offset = 0;
  let dup = 0;
  for (let i = 0; i < total; i++) {
    const k = interval === 'HOURLY' ? i - dup : i;
    const d = interval === 'HOURLY' ? addDays(start, Math.floor(k / 24)) : addDays(start, k);
    if (d > end) break;
    const hour = k % 24;
    const n = i - offset;
    if (n >= arr.length) { missing++; continue; }
    if (n > 0 && arr[n].date === arr[n - 1].date) {
      dup++;
      const prev = points[points.length - 1];
      const extra = Number(arr[n].usage);
      if (interval === 'HOURLY' && prev?.t === `${d}T${pad((k + 23) % 24)}` && extra > 0) prev.kwh = Math.round((prev.kwh + extra) * 1000) / 1000;
      continue;
    }
    if (arr[n].date !== (interval === 'HOURLY' ? hourLabel(hour) : dayLabel(d))) { missing++; offset++; continue; }
    const kwh = Number(arr[n].usage);
    if (!(kwh > 0)) { missing++; continue; }
    const temp = arr[n].temperatureAvg == null || arr[n].temperatureAvg === '' ? null : Number(arr[n].temperatureAvg);
    points.push({ t: interval === 'HOURLY' ? `${d}T${pad(hour)}` : d, kwh: Math.round(kwh * 1000) / 1000, temp: Number.isFinite(temp) ? temp : null });
  }
  return { points, missing };
}

async function usageChunk(m: RawMeter, interval: 'HOURLY' | 'DAILY', start: string, end: string): Promise<Usage> {
  const key = `de:u:${m.serialNum}:${interval}:${start}:${end}`;
  const cached = await db()?.get<Usage>(key);
  if (cached) return { ...cached, cached: true };
  const iso = (s: string | undefined) => (s ? mdY(String(s).slice(0, 10)) : '');
  const res = await call<{ usageArray?: any[] }>('POST', '/account/usage/graph', {
    srcSysCd: m.account.srcSysCd,
    srcAcctId: m.account.srcAcctId,
    srcAcctId2: m.account.srcAcctId2 || '',
    meterSerialNumber: m.serialNum,
    serviceType: m.serviceType,
    intervalFrequency: interval,
    periodType: interval === 'HOURLY' ? 'DAY' : 'BILLINGCYCLE',
    date: dateParam(interval, start),
    agrmtStartDt: iso(m.agreementActiveDate),
    agrmtEndDt: iso(m.agreementEndDate),
    meterCertDt: iso(m.meterCertificationDate),
    startDate: mdY(start),
    endDate: mdY(end),
    zipCode: m.account.serviceAddressParsed?.zipCode ?? '',
  });
  const out = parse(res.usageArray ?? [], interval, start, end);
  // Days more than 3 days old are final: kept 60 days. Recent ones may still fill in: asked again after 30 minutes.
  const final = daysBetween(end, today()) > 3;
  await db()?.set(key, out, { ex: final ? 60 * 86400 : 1800 });
  return out;
}

/** Usage from `start` to `end` (inclusive, "YYYY-MM-DD"): asked month by month (daily) or week by week (hourly). */
export async function usage(serial: string, interval: 'HOURLY' | 'DAILY', start: string, end: string): Promise<Usage> {
  const list = await rawMeters();
  const m = list.find((x) => String(x.serialNum) === serial) ?? list.find((x) => x.serviceType === 'ELECTRIC') ?? list[0];
  if (!m) throw new DukeError('No meter was found on your Duke account.', 404);
  const last = today();
  if (end > last) end = last;
  const chunks: [string, string][] = [];
  for (let s = start; s <= end; ) {
    const e = interval === 'DAILY'
      ? (() => { const [y, mo] = s.split('-').map(Number); return ymd(new Date(Date.UTC(y, mo, 0))); })()
      : addDays(s, 6);
    chunks.push([s, e < end ? e : end]);
    s = addDays(e, 1);
  }
  const out: Usage = { points: [], missing: 0, cached: true };
  for (const [s, e] of chunks) {
    const u = await usageChunk(m, interval, s, e);
    out.points.push(...u.points);
    out.missing += u.missing;
    out.cached &&= !!u.cached;
  }
  return out;
}
