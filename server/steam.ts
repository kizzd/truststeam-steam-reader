// Client for the Steamworks IPartnerFinancialsService (Financial API Group key, retrieval only).
// Docs: https://partner.steamgames.com/doc/webapi/IPartnerFinancialsService
//
// The key travels in the query string, as Steam requires. Errors therefore never carry the URL, the response
// body or the underlying network error: only the method name and the HTTP status leave this module.
import { checkServerIdentity } from 'node:tls';

const BASE = 'https://partner.steam-api.com/IPartnerFinancialsService';

// Plain fields instead of parameter properties, so scripts can run this file with Node's built-in type stripping.
export class SteamApiError extends Error {
  readonly method: string;
  readonly status: number;
  constructor(method: string, status: number) {
    super(status ? `Steam ${method} answered HTTP ${status}` : `Steam ${method} could not be reached`);
    this.name = 'SteamApiError';
    this.method = method;
    this.status = status;
  }
  get denied() {
    return this.status === 401 || this.status === 403;
  }
}

export type WishlistSummary = { adds: number; deletes: number; purchases: number; gifts: number };
// Steam splits only adds by platform.
export type PlatformAdds = { windows: number; mac: number; linux: number };
// One country (key = ISO code) or one language (key = Steam's API language name, e.g. "schinese").
export type WishlistSlice = WishlistSummary & { key: string; name: string; region: string | null };
export type WishlistReport = {
  date: string;
  summary: WishlistSummary | null;
  appMinDate: string | null;
  platforms: PlatformAdds | null;
  countries: WishlistSlice[];
  languages: WishlistSlice[];
};

export type SalesLine = {
  appid: number;
  lineItemType: string;
  grossUnitsSold: number;
  netUnitsSold: number;
  grossSalesMicros: number;
  netSalesMicros: number;
};
export type SalesPage = { lines: SalesLine[]; appNames: Map<number, string>; maxId: string };

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;
type ProxyAgent = import('undici').ProxyAgent;

let proxyAgent: { config: string; agent: ProxyAgent } | undefined;

// With STEAM_PROXY_URL set, Steam calls go through the fixed-IP proxy (proxy/steam-proxy.mjs, README "Fixed IP for
// Steam's allow-list"), so developers can restrict their key to that IP. Unset, calls go out directly as before.
// A proxy that is set but broken or unreachable fails the call instead of falling back to a direct one: keys locked
// to the proxy's IP would be refused anyway, and a silent fallback would hide the breakage. The secret stays out of
// every error, since steamClient keeps only the method and status 0.
export function steamFetch(env: Env = process.env): Fetch {
  const uri = env.STEAM_PROXY_URL?.trim();
  if (!uri) return fetch;
  return async (url, init) => {
    const auth = env.STEAM_PROXY_AUTH?.trim() ?? '';
    // Vercel keeps line breaks in a pasted PEM; "\n" written out by hand works too.
    const ca = env.STEAM_PROXY_CA?.replaceAll('\\n', '\n').trim() ?? '';
    if (!uri.startsWith('https://') || !auth.includes(':') || !ca) throw new Error('Steam proxy is not fully configured');
    const { fetch: undiciFetch, ProxyAgent } = await import('undici');
    const config = JSON.stringify([uri, auth, ca]);
    if (proxyAgent?.config !== config) {
      void proxyAgent?.agent.close().catch(() => {});
      // The token goes out with each CONNECT. proxyTls.ca replaces the public CAs, so only our proxy's certificate
      // is trusted for that hop; TLS to Steam inside the tunnel keeps the default CAs. undici would name the proxy's
      // IP as the TLS server name, which Node 26 refuses (RFC 6066 allows host names only), so a fixed name goes
      // out instead and the certificate is still checked against the proxy's real address.
      const host = new URL(uri).hostname.replace(/^\[(.*)\]$/, '$1');
      const agent = new ProxyAgent({
        uri,
        token: `Basic ${Buffer.from(auth).toString('base64')}`,
        proxyTls: { ca, servername: 'steam-proxy', checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert) },
      });
      proxyAgent = { config, agent };
    }
    const res = await undiciFetch(url, { ...(init as object), dispatcher: proxyAgent.agent });
    return res as unknown as Response;
  };
}

const int = (v: unknown) => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : 0;
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const list = (v: unknown) => (Array.isArray(v) ? v : []) as Record<string, unknown>[];
const actions = (v: unknown): WishlistSummary => {
  const s = (v ?? {}) as Record<string, unknown>;
  return { adds: int(s.wishlist_adds), deletes: int(s.wishlist_deletes), purchases: int(s.wishlist_purchases), gifts: int(s.wishlist_gifts) };
};

// USD amounts arrive as decimal strings ("3791.9288"). Summing them as floats drifts, so they become integer
// micro-dollars (1e-6 USD) parsed from the string itself.
export function usdToMicros(value: unknown): number {
  const s = String(value ?? '0').trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return 0;
  const frac = (m[3] ?? '').padEnd(6, '0').slice(0, 6);
  const micros = Number(m[2]) * 1_000_000 + Number(frac);
  return m[1] ? -micros : micros;
}

export function steamClient(key: string, fetchImpl: Fetch = steamFetch()) {
  async function call(method: string, params: Record<string, string | number>) {
    const url = new URL(`${BASE}/${method}/v001/`);
    url.searchParams.set('key', key);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    let res: Response;
    try {
      res = await fetchImpl(url.toString(), { headers: { accept: 'application/json' } });
    } catch {
      throw new SteamApiError(method, 0);
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {}); // frees the pooled connection (through the proxy, a whole tunnel)
      throw new SteamApiError(method, res.status);
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new SteamApiError(method, res.status);
    }
    return ((body as { response?: unknown })?.response ?? {}) as Record<string, unknown>;
  }

  return {
    async changedDates(highwatermark: string) {
      const r = await call('GetChangedDatesForPartner', { highwatermark });
      const dates = Array.isArray(r.dates) ? r.dates.map(String) : [];
      return { dates, highwatermark: String(r.result_highwatermark ?? highwatermark) };
    },

    async detailedSales(date: string, highwatermarkId: string): Promise<SalesPage> {
      const r = await call('GetDetailedSales', { date, highwatermark_id: highwatermarkId });
      const lines = (Array.isArray(r.results) ? r.results : []).map((x: Record<string, unknown>) => ({
        appid: int(x.appid) || int(x.primary_appid),
        lineItemType: String(x.line_item_type ?? ''),
        grossUnitsSold: int(x.gross_units_sold),
        netUnitsSold: int(x.net_units_sold),
        grossSalesMicros: usdToMicros(x.gross_sales_usd),
        netSalesMicros: usdToMicros(x.net_sales_usd),
      }));
      const appNames = new Map<number, string>();
      for (const a of Array.isArray(r.app_info) ? r.app_info : []) appNames.set(int(a.appid), String(a.app_name ?? ''));
      return { lines, appNames, maxId: String(r.max_id ?? highwatermarkId) };
    },

    async wishlist(appid: number, date: string): Promise<WishlistReport> {
      const r = await call('GetAppWishlistReporting', { appid, date });
      const s = r.wishlist_summary as Record<string, unknown> | undefined;
      return {
        date,
        appMinDate: r.app_min_date ? String(r.app_min_date) : null,
        summary: s ? actions(s) : null,
        platforms: s ? { windows: int(s.wishlist_adds_windows), mac: int(s.wishlist_adds_mac), linux: int(s.wishlist_adds_linux) } : null,
        countries: list(r.country_summary).filter((c) => c.country_code).map((c) => ({
          key: String(c.country_code), name: String(c.country_name ?? c.country_code), region: c.region ? String(c.region) : null,
          ...actions(c.summary_actions),
        })),
        languages: list(r.language_summary).filter((l) => l.language_name).map((l) => ({
          key: String(l.language_name), name: String(l.language_name), region: null, ...actions(l.summary_actions),
        })),
      };
    },
  };
}

export type SteamClient = ReturnType<typeof steamClient>;
