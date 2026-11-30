import { describe, expect, it } from 'vitest';
import { SteamApiError, steamClient, usdToMicros } from '../server/steam.ts';

const KEY = 'ABCDEF0123456789ABCDEF0123456789';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('Steam financial API client', () => {
  it('sends the key and parameters to the documented endpoint', async () => {
    const urls: string[] = [];
    const api = steamClient(KEY, async (url) => (urls.push(url), json({ response: { dates: ['2026-11-01'], result_highwatermark: '42' } })));
    expect(await api.changedDates('0')).toEqual({ dates: ['2026-11-01'], highwatermark: '42' });
    const u = new URL(urls[0]);
    expect(u.origin + u.pathname).toBe('https://partner.steam-api.com/IPartnerFinancialsService/GetChangedDatesForPartner/v001/');
    expect(u.searchParams.get('key')).toBe(KEY);
    expect(u.searchParams.get('highwatermark')).toBe('0');
  });

  it('errors carry only the method and status, never the key', async () => {
    const denied = steamClient(KEY, async () => new Response(`bad key ${KEY}`, { status: 403 }));
    const e = await denied.changedDates('0').catch((x) => x);
    expect(e).toBeInstanceOf(SteamApiError);
    expect(e.denied).toBe(true);
    expect(`${e.message} ${e.stack} ${JSON.stringify(e)}`).not.toContain(KEY);

    const offline = steamClient(KEY, async (url) => { throw new Error(`connect ECONNREFUSED ${url}`); });
    const e2 = await offline.wishlist(1, '2026-11-01').catch((x) => x);
    expect(e2.message).toBe('Steam GetAppWishlistReporting could not be reached');
    expect(`${e2.message} ${e2.stack} ${String(e2.cause)}`).not.toContain(KEY);
  });

  it('parses wishlist reports, including the empty out-of-range answer', async () => {
    const api = steamClient(KEY, async (url) =>
      new URL(url).searchParams.get('date') === '2020-01-01'
        ? json({ response: { app_min_date: '2024-03-01' } })
        : json({ response: { appid: 7, app_min_date: '2024-03-01', wishlist_summary: { wishlist_adds: 12, wishlist_deletes: 2, wishlist_purchases: 1, wishlist_gifts: 0 } } }));
    expect(await api.wishlist(7, '2026-11-01')).toEqual({
      date: '2026-11-01', appMinDate: '2024-03-01', summary: { adds: 12, deletes: 2, purchases: 1, gifts: 0 },
      platforms: { windows: 0, mac: 0, linux: 0 }, countries: [], languages: [],
    });
    expect(await api.wishlist(7, '2020-01-01')).toMatchObject({ summary: null, platforms: null, countries: [], languages: [] });
  });

  it('parses the per-platform, per-country and per-language breakdowns', async () => {
    const actions = (adds: number, deletes = 0) => ({ wishlist_adds: adds, wishlist_deletes: deletes, wishlist_purchases: 0, wishlist_gifts: 0 });
    const api = steamClient(KEY, async () => json({ response: {
      appid: 7, date: '2026-11-01', app_min_date: '2024-03-01',
      wishlist_summary: { ...actions(12, 2), wishlist_adds_windows: 10, wishlist_adds_mac: 1, wishlist_adds_linux: '1' },
      country_summary: [
        { country_code: 'PL', country_name: 'Poland', region: 'Europe', summary_actions: actions(7, 1) },
        { country_code: 'US', country_name: 'United States', region: 'North America', summary_actions: actions(5, 1) },
        { country_name: 'no code' },
      ],
      language_summary: [{ language: 1, language_name: 'english', summary_actions: actions(9) }, { language: 9, language_name: 'schinese', summary_actions: actions(3) }],
    } }));
    const r = await api.wishlist(7, '2026-11-01');
    expect(r.platforms).toEqual({ windows: 10, mac: 1, linux: 1 });
    expect(r.countries).toEqual([
      { key: 'PL', name: 'Poland', region: 'Europe', adds: 7, deletes: 1, purchases: 0, gifts: 0 },
      { key: 'US', name: 'United States', region: 'North America', adds: 5, deletes: 1, purchases: 0, gifts: 0 },
    ]);
    expect(r.languages.map((l) => [l.key, l.adds])).toEqual([['english', 9], ['schinese', 3]]);
  });

  it('parses sales pages with 64-bit ids and money as strings', async () => {
    const api = steamClient(KEY, async () => json({ response: {
      results: [{ appid: 7, line_item_type: 'Package', gross_units_sold: 3, net_units_sold: 2, gross_sales_usd: '29.97', net_sales_usd: '19.9800' }],
      app_info: [{ appid: 7, app_name: 'Bridge Game' }],
      max_id: '29481179373',
    } }));
    const page = await api.detailedSales('2026-11-01', '0');
    expect(page.maxId).toBe('29481179373');
    expect(page.appNames.get(7)).toBe('Bridge Game');
    expect(page.lines[0]).toEqual({ appid: 7, lineItemType: 'Package', grossUnitsSold: 3, netUnitsSold: 2, grossSalesMicros: 29_970_000, netSalesMicros: 19_980_000 });
  });

  it('converts USD strings to integer micro-dollars without float drift', () => {
    expect(usdToMicros('3791.9288')).toBe(3_791_928_800);
    expect(usdToMicros('-0.5')).toBe(-500_000);
    expect(usdToMicros('12')).toBe(12_000_000);
    expect(usdToMicros('garbage')).toBe(0);
    expect(Array.from({ length: 10 }, () => usdToMicros('0.1')).reduce((a, b) => a + b)).toBe(1_000_000);
  });
});
