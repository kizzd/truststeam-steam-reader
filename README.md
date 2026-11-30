# TrustSteam: the code that touches your Steamworks key

[TrustSteam](https://truststeam.com) shows a Steam game's wishlists on a public chart, read every day from Steam
with the developer's Steamworks Financial API key. Before you paste a key like that into someone's site, you should be
able to see what the site does with it. This repository is that part of TrustSteam, copied without changes from the
private repository. `SOURCE.txt` names the commit it was copied from.

## What happens to the key

1. `api/connect.ts`: your browser sends the key once. The server makes one call to Steam to check that it works,
   seals it (`server/crypto.ts`) and stores only the sealed form (`sql/steam_keys.sql`).
2. `server/crypto.ts`: AES-256-GCM with a fresh random key for each Steam key; that random key is itself encrypted
   with a master key that exists only as a Vercel "sensitive" environment variable. The sealed key is bound to your
   account, so a copy moved to another account does not decrypt.
3. `api/cron/sync.ts` and `server/jobs.ts`: once a day the key is decrypted in memory, used and dropped.
4. `server/steam.ts`: every call to Steam. There are three, all read only, all on
   `https://partner.steam-api.com/IPartnerFinancialsService/`:
   - `GetChangedDatesForPartner`: which days have new sales data;
   - `GetDetailedSales`: sales lines for one day (stored only for the games you add, shown only if you switch it on);
   - `GetAppWishlistReporting`: wishlist adds, deletes, purchases and gifts for one game and one day.

   The key travels in the query string because Steam requires it. Errors carry only the method name and the HTTP
   status, never the address, so the key cannot end up in a log through an error.
5. `server/sync.ts`: what is kept from Steam's answers (daily numbers, nothing else).
6. `sql/steam_keys.sql`: the table that holds sealed keys, in a schema the public API cannot reach, and the three
   server-only functions that are the only way in or out.
7. `proxy/` and `steamFetch()` in `server/steam.ts`: a forward proxy for a server with a fixed IP, so you can limit
   your key to that one address in Steamworks. It only opens tunnels to `partner.steam-api.com:443`, only for
   TrustSteam's servers, and TLS to Steam runs end to end through it, so the proxy never sees the key. It is not
   running yet; [truststeam.com/security](https://truststeam.com/security) will give its IP once it is.

The tests are here to read; the test-only certificate they use is not published.

## What this does not prove

This is the code as it is in the repository. It cannot prove that the servers run exactly this code: whoever runs them
could change it. That limit is also written on [truststeam.com/security](https://truststeam.com/security), together
with what you control (delete the key from your dashboard, or delete it or its group in Steamworks).

## Found a problem?

Write to contact@truststeam.com.

Published so it can be read and checked; no licence to reuse it is granted.
