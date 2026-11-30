// POST: connect a Steamworks Financial API key. DELETE: remove it.
// The key is checked against Steam, encrypted here and stored as ciphertext. It is never returned, logged or
// written anywhere in plain text, and no endpoint exists that could send it back.
import { keyConsent } from '../server/consent.js';
import { keyAad, looksLikeSteamKey, sealKey } from '../server/crypto.js';
import { adminDb, handler, HttpError, json, keyring, readJson, requireUser } from '../server/runtime.js';
import { SteamApiError, steamClient } from '../server/steam.js';

export const POST = handler(async (request) => {
  const user = await requireUser(request);
  const body = await readJson(request);
  const key = String(body.key ?? '').trim();
  const consent = keyConsent(body);
  if (!looksLikeSteamKey(key))
    throw new HttpError(400, 'This is not a Steamworks Web API key. It has 32 characters, digits 0–9 and letters A–F.');
  try {
    await steamClient(key).changedDates('0');
  } catch (e) {
    if (e instanceof SteamApiError && e.denied)
      throw new HttpError(400, 'Steam rejected this key. Use the key of a Financial API Group from Steamworks.');
    throw new HttpError(502, 'Steam did not answer. Try again in a minute.');
  }
  const sealed = sealKey(key, keyAad(user.id), keyring());
  const { error } = await adminDb().rpc('ts_put_key', {
    p_user: user.id, p_kek_id: sealed.kek_id, p_wrapped_dek: sealed.wrapped_dek,
    p_dek_iv: sealed.dek_iv, p_key_iv: sealed.key_iv, p_ciphertext: sealed.ciphertext,
  });
  if (error) throw new HttpError(500, 'Saving the key failed. Nothing was stored. Try again.');
  const { error: consentError } = await adminDb().from('connections').update(consent).eq('user_id', user.id);
  if (consentError) {
    await adminDb().rpc('ts_delete_key', { p_user: user.id }); // no key without its recorded statement
    throw new HttpError(500, 'Saving the key failed. Nothing was stored. Try again.');
  }
  return json({ connected: true });
});

export const DELETE = handler(async (request) => {
  const user = await requireUser(request);
  const { error } = await adminDb().rpc('ts_delete_key', { p_user: user.id });
  if (error) throw new HttpError(500, 'Deleting the key failed. Try again.');
  return json({ connected: false });
});
