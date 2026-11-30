// One developer's sync: decrypt the key in memory, pull wishlists and sales, refresh the stats.
import type { SupabaseClient } from '@supabase/supabase-js';
import { keyAad, openKey, type Keyring, type SealedKey } from './crypto.js';
import { SteamApiError, steamClient } from './steam.js';
import { refreshStoreInfo } from './store-info.js';
import { Budget, syncSales, syncWishlist, SyncError, type AudienceDay, type SalesDay, type SyncStore, type WishlistDay } from './sync.js';

export async function loadKey(db: SupabaseClient, ring: Keyring, userId: string) {
  const { data, error } = await db.rpc('ts_get_key', { p_user: userId });
  if (error) throw new Error('Key lookup failed');
  const sealed = (data as SealedKey[] | null)?.[0];
  return sealed ? openKey(sealed, keyAad(userId), ring) : null;
}

export function dbStore(db: SupabaseClient, userId: string): SyncStore {
  const check = ({ error }: { error: unknown }, what: string) => {
    if (error) throw new Error(`Saving ${what} failed`);
  };
  return {
    async saveWishlistDays(rows: WishlistDay[]) {
      check(await db.from('wishlist_daily').upsert(rows), 'wishlists');
    },
    async saveAudienceDays(rows: AudienceDay[]) {
      check(await db.from('wishlist_audience_daily').upsert(rows.map((r) => ({
        appid: r.appid, day: r.day, countries: r.countries, languages: r.languages,
        adds_windows: r.windows, adds_mac: r.mac, adds_linux: r.linux,
      }))), 'wishlist countries and languages');
    },
    async saveAppCursor(c) {
      check(await db.from('games').update({ wishlist_min_date: c.wishlistMinDate, wishlist_synced_through: c.wishlistSyncedThrough })
        .eq('appid', c.appid).eq('owner_id', userId), 'wishlist progress');
    },
    async replaceSalesDay(day: string, appids: number[], rows: SalesDay[]) {
      // Write the new rows first, then drop apps that no longer have sales that day.
      if (rows.length) check(await db.from('sales_daily').upsert(rows.map((r) => ({
        appid: r.appid, day: r.day, gross_units: r.grossUnits, net_units: r.netUnits,
        gross_usd_micros: r.grossMicros, net_usd_micros: r.netMicros,
      }))), 'sales');
      const empty = appids.filter((a) => !rows.some((r) => r.appid === a));
      if (empty.length) check(await db.from('sales_daily').delete().eq('day', day).in('appid', empty), 'sales');
    },
    async saveSalesState(s) {
      check(await db.from('connections').update({
        sales_highwatermark: s.highwatermark, sales_pending_dates: s.pendingDates, sales_pending_highwatermark: s.pendingHighwatermark,
      }).eq('user_id', userId), 'sales progress');
    },
  };
}

// Name, capsule, description, genres and release date of the developer's games, from their Steam store pages.
export async function syncStorePages(db: SupabaseClient, userId: string) {
  const { data: games } = await db.from('games').select('appid').eq('owner_id', userId);
  return refreshStoreInfo((games ?? []).map((g) => g.appid as number), async (appid, info) => {
    await db.from('games').update(info).eq('appid', appid).eq('owner_id', userId);
  });
}

const publicError = (e: unknown) =>
  e instanceof SyncError ? e.code : e instanceof SteamApiError ? e.message : 'sync_failed';

export async function syncUser(db: SupabaseClient, ring: Keyring, userId: string, now: Date, calls: number) {
  const key = await loadKey(db, ring, userId);
  if (!key) return { userId, status: 'no_key' as const };
  const api = steamClient(key);
  const store = dbStore(db, userId);
  const budget = new Budget(calls);
  try {
    const { data: games, error } = await db.from('games')
      .select('appid, wishlist_min_date, wishlist_synced_through').eq('owner_id', userId);
    if (error) throw new Error('Game lookup failed');
    const { data: conn } = await db.from('connections')
      .select('sales_highwatermark, sales_pending_dates, sales_pending_highwatermark').eq('user_id', userId).single();

    let complete = true;
    for (const g of games ?? []) {
      try {
        const r = await syncWishlist(api, store, {
          appid: g.appid, wishlistMinDate: g.wishlist_min_date, wishlistSyncedThrough: g.wishlist_synced_through,
        }, now, budget);
        complete &&= r.complete;
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'no_wishlist_data')) throw e;
      }
    }
    const sales = await syncSales(api, store, {
      highwatermark: conn?.sales_highwatermark ?? '0',
      pendingDates: conn?.sales_pending_dates ?? [],
      pendingHighwatermark: conn?.sales_pending_highwatermark ?? null,
    }, (games ?? []).map((g) => g.appid), budget);
    complete &&= sales.complete;

    for (const g of games ?? []) await db.rpc('ts_refresh_game_stats', { p_appid: g.appid });
    await db.from('connections').update({ status: 'ok', last_sync_at: now.toISOString(), last_error: null }).eq('user_id', userId);
    return { userId, status: 'ok' as const, complete };
  } catch (e) {
    const message = publicError(e);
    await db.from('connections').update({ status: 'error', last_error: message }).eq('user_id', userId);
    return { userId, status: 'error' as const, error: message };
  }
}
