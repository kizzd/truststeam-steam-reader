// Public Steam store details (name, capsule, genres, release date). No key involved.
export type StoreInfo = {
  name: string;
  header_image: string | null;
  short_description: string | null;
  genres: string[];
  developers: string[];
  release_date: string | null;
  coming_soon: boolean;
};

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export async function storeInfo(appid: number, fetchImpl: Fetch = fetch): Promise<StoreInfo | null> {
  try {
    const res = await fetchImpl(`https://store.steampowered.com/api/appdetails?appids=${appid}&l=english&cc=us`);
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, { success?: boolean; data?: Record<string, unknown> }>;
    const d = body[String(appid)];
    if (!d?.success || !d.data) return null;
    const data = d.data as {
      name?: string; header_image?: string; short_description?: string;
      genres?: { description?: string }[]; developers?: unknown[]; release_date?: { coming_soon?: boolean; date?: string };
    };
    if (!data.name) return null;
    return {
      name: data.name.slice(0, 200),
      header_image: data.header_image?.startsWith('https://') ? data.header_image : null,
      short_description: data.short_description?.replace(/<[^>]*>/g, '').slice(0, 600) || null,
      genres: (data.genres ?? []).map((g) => g.description ?? '').filter(Boolean).slice(0, 8),
      developers: (data.developers ?? []).filter((d): d is string => typeof d === 'string').map((d) => d.slice(0, 120)).slice(0, 4),
      release_date: data.release_date?.date || null,
      coming_soon: Boolean(data.release_date?.coming_soon),
    };
  } catch {
    return null;
  }
}

// Listings follow the store page: the daily sync reads it again for every game. A failed read keeps what we have.
export async function refreshStoreInfo(appids: number[], save: (appid: number, info: StoreInfo) => Promise<void>, fetchImpl: Fetch = fetch) {
  let updated = 0;
  for (const appid of appids) {
    const info = await storeInfo(appid, fetchImpl);
    if (!info) continue;
    await save(appid, info);
    updated++;
  }
  return updated;
}
