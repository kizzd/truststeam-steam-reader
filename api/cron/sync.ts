// Daily sync of every connected developer (Vercel Cron). Vercel sends `Authorization: Bearer $CRON_SECRET`.
import { syncStorePages, syncUser } from '../../server/jobs.js';
import { adminDb, env, fail, handler, json, keyring } from '../../server/runtime.js';

const CALLS_PER_DEVELOPER = 400;
const TIME_LIMIT_MS = 240_000;

export const GET = handler(async (request) => {
  // Until the database and secrets are configured (a demo deployment), the scheduled call ends quietly.
  if (!process.env.CRON_SECRET || !process.env.SUPABASE_URL) return fail(503, 'Sync is not configured.');
  if (request.headers.get('authorization') !== `Bearer ${env('CRON_SECRET')}`) return fail(401, 'Not allowed.');
  const started = Date.now();
  const db = adminDb();
  const { data, error } = await db.from('connections').select('user_id').neq('status', 'revoked')
    .order('last_sync_at', { ascending: true, nullsFirst: true });
  if (error) return fail(500, 'Could not list connections.');
  const results = [];
  for (const { user_id } of data ?? []) {
    if (Date.now() - started > TIME_LIMIT_MS) break; // the least recently synced go first next time
    results.push(await syncUser(db, keyring(), user_id, new Date(), CALLS_PER_DEVELOPER));
    await syncStorePages(db, user_id);
  }
  return json({ synced: results.length, of: data?.length ?? 0, errors: results.filter((r) => r.status === 'error').length });
});
