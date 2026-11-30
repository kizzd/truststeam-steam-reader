// Pulls verified numbers from Steamworks into our tables. The functions are storage-agnostic (SyncStore) so the
// same code runs in the cron job, right after a developer connects, and in tests with a fake Steam API.
//
// Wishlists: one GetAppWishlistReporting call per app and day (GMT), from the app's first day of data. The same call
// splits the day by country, language and platform; that split is stored next to the totals.
// Sales: the documented highwatermark flow — GetChangedDatesForPartner lists dates whose numbers changed, and each
// such date is re-read in full with GetDetailedSales (paged by max_id) and replaces what we stored for that date.
// Only apps the developer registered are stored; other games on the same partner account are never written.
import { SteamApiError, type SalesLine, type SteamClient, type WishlistReport, type WishlistSlice } from './steam.js';

export type AppCursor = { appid: number; wishlistMinDate: string | null; wishlistSyncedThrough: string | null };
export type WishlistDay = { appid: number; day: string; adds: number; deletes: number; purchases: number; gifts: number };
// Per country (ISO code) and per language (Steam's API name): [adds, deletes, purchases, gifts].
export type Actions = [number, number, number, number];
export type AudienceDay = {
  appid: number; day: string; countries: Record<string, Actions>; languages: Record<string, Actions>;
  windows: number; mac: number; linux: number;
};
export type SalesDay = { appid: number; day: string; grossUnits: number; netUnits: number; grossMicros: number; netMicros: number };
export type SalesState = { highwatermark: string; pendingDates: string[]; pendingHighwatermark: string | null };

export interface SyncStore {
  saveWishlistDays(rows: WishlistDay[]): Promise<void>;
  saveAudienceDays(rows: AudienceDay[]): Promise<void>;
  saveAppCursor(cursor: AppCursor): Promise<void>;
  replaceSalesDay(day: string, appids: number[], rows: SalesDay[]): Promise<void>;
  saveSalesState(state: SalesState): Promise<void>;
}

export class SyncError extends Error {
  constructor(readonly code: 'no_wishlist_data' | 'not_your_app' | 'key_rejected') {
    super(code);
    this.name = 'SyncError';
  }
}

// Steam calls left in this run. Shared by every app of one connection so one big backfill cannot starve the job.
export class Budget {
  constructor(public calls: number) {}
  take() {
    if (this.calls <= 0) return false;
    this.calls--;
    return true;
  }
}

const DAY_MS = 86_400_000;
export const normalizeDate = (s: string) => {
  const m = /^(\d{4})[-/]?(\d{2})[-/]?(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`Unexpected date from Steam: ${s}`);
  return `${m[1]}-${m[2]}-${m[3]}`;
};
export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const utcDay = (now: Date) => now.toISOString().slice(0, 10);

const PARALLEL = 4;

const byKey = (slices: WishlistSlice[]) =>
  Object.fromEntries(slices.map((s) => [s.key, [s.adds, s.deletes, s.purchases, s.gifts] as Actions]));

export const audienceDay = (appid: number, day: string, r: WishlistReport): AudienceDay => ({
  appid, day, countries: byKey(r.countries), languages: byKey(r.languages),
  windows: r.platforms?.windows ?? 0, mac: r.platforms?.mac ?? 0, linux: r.platforms?.linux ?? 0,
});

export async function syncWishlist(api: SteamClient, store: SyncStore, cursor: AppCursor, now: Date, budget: Budget) {
  const yesterday = addDays(utcDay(now), -1);
  const c = { ...cursor };
  if (!c.wishlistMinDate) {
    if (!budget.take()) return { cursor: c, complete: false };
    const probe = await guard(() => api.wishlist(c.appid, yesterday));
    if (!probe.appMinDate) throw new SyncError('no_wishlist_data');
    c.wishlistMinDate = normalizeDate(probe.appMinDate);
    await store.saveAppCursor(c);
  }
  // The last two days are read again on every run: the newest day can still be filling up when we first see it.
  let day = c.wishlistSyncedThrough ? addDays(c.wishlistSyncedThrough, 1) : c.wishlistMinDate;
  const reread = addDays(yesterday, -1);
  if (day > reread) day = reread;
  if (day < c.wishlistMinDate) day = c.wishlistMinDate;

  while (day <= yesterday) {
    const batch: string[] = [];
    for (let d = day; d <= yesterday && batch.length < PARALLEL && budget.take(); d = addDays(d, 1)) batch.push(d);
    if (!batch.length) return { cursor: c, complete: false };
    const reports = await Promise.all(batch.map((d) => guard(() => api.wishlist(c.appid, d))));
    await store.saveWishlistDays(
      reports.map((r, i) => ({ appid: c.appid, day: batch[i], ...(r.summary ?? { adds: 0, deletes: 0, purchases: 0, gifts: 0 }) })),
    );
    await store.saveAudienceDays(reports.map((r, i) => audienceDay(c.appid, batch[i], r)));
    c.wishlistSyncedThrough = batch[batch.length - 1];
    await store.saveAppCursor(c);
    day = addDays(c.wishlistSyncedThrough, 1);
  }
  return { cursor: c, complete: true };
}

export function aggregateSales(day: string, lines: SalesLine[], appids: number[]): SalesDay[] {
  const wanted = new Set(appids);
  const byApp = new Map<number, SalesDay>();
  for (const l of lines) {
    if (!wanted.has(l.appid)) continue;
    const row = byApp.get(l.appid) ?? { appid: l.appid, day, grossUnits: 0, netUnits: 0, grossMicros: 0, netMicros: 0 };
    // Units count copies of the game (packages); in-game purchases add revenue but are not copies sold.
    if (l.lineItemType === 'Package') {
      row.grossUnits += l.grossUnitsSold;
      row.netUnits += l.netUnitsSold;
    }
    row.grossMicros += l.grossSalesMicros;
    row.netMicros += l.netSalesMicros;
    byApp.set(l.appid, row);
  }
  return [...byApp.values()];
}

const MAX_PAGES_PER_DAY = 1000;

export async function syncSales(api: SteamClient, store: SyncStore, state: SalesState, appids: number[], budget: Budget) {
  const s: SalesState = { ...state, pendingDates: [...state.pendingDates] };
  if (!appids.length) return { state: s, complete: true };
  if (!s.pendingDates.length) {
    if (!budget.take()) return { state: s, complete: false };
    const changed = await guard(() => api.changedDates(s.highwatermark));
    if (!changed.dates.length || changed.highwatermark === s.highwatermark) {
      s.highwatermark = changed.highwatermark;
      await store.saveSalesState(s);
      return { state: s, complete: true };
    }
    s.pendingDates = [...new Set(changed.dates.map(normalizeDate))].sort();
    s.pendingHighwatermark = changed.highwatermark;
    await store.saveSalesState(s);
  }

  while (s.pendingDates.length) {
    const day = s.pendingDates[0];
    const lines: SalesLine[] = [];
    let id = '0';
    for (let page = 0; ; page++) {
      // A date is replaced only when it was read completely; otherwise it stays pending for the next run.
      if (page >= MAX_PAGES_PER_DAY || !budget.take()) return { state: s, complete: false };
      const p = await guard(() => api.detailedSales(day, id));
      lines.push(...p.lines);
      if (p.maxId === id || !p.lines.length) break;
      id = p.maxId;
    }
    await store.replaceSalesDay(day, appids, aggregateSales(day, lines, appids));
    s.pendingDates.shift();
    await store.saveSalesState(s);
  }
  if (s.pendingHighwatermark) {
    s.highwatermark = s.pendingHighwatermark;
    s.pendingHighwatermark = null;
    await store.saveSalesState(s);
  }
  return { state: s, complete: true };
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof SteamApiError && e.denied) throw new SyncError('key_rejected');
    throw e;
  }
}
