import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyAad, looksLikeSteamKey, openKey, parseKeyring, sealKey } from '../server/crypto.ts';

const kek = () => randomBytes(32).toString('base64');
const STEAM_KEY = '0123456789ABCDEF0123456789ABCDEF';

describe('envelope encryption of Steam keys', () => {
  const ring = parseKeyring(`v1:${kek()}`);
  const aad = keyAad('11111111-1111-1111-1111-111111111111');

  it('round-trips and never stores the key or the data key in plain text', () => {
    const sealed = sealKey(STEAM_KEY, aad, ring);
    expect(openKey(sealed, aad, ring)).toBe(STEAM_KEY);
    expect(JSON.stringify(sealed)).not.toContain(STEAM_KEY);
    expect(Buffer.from(sealed.ciphertext, 'base64').toString('utf8')).not.toContain(STEAM_KEY);
  });

  it('uses fresh randomness for every seal', () => {
    const a = sealKey(STEAM_KEY, aad, ring), b = sealKey(STEAM_KEY, aad, ring);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.wrapped_dek).not.toBe(b.wrapped_dek);
  });

  it('a ciphertext copied to another user does not decrypt', () => {
    const sealed = sealKey(STEAM_KEY, aad, ring);
    expect(() => openKey(sealed, keyAad('22222222-2222-2222-2222-222222222222'), ring)).toThrow('could not be decrypted');
  });

  it('tampering is detected', () => {
    const sealed = sealKey(STEAM_KEY, aad, ring);
    const raw = Buffer.from(sealed.ciphertext, 'base64');
    raw[0] ^= 1;
    expect(() => openKey({ ...sealed, ciphertext: raw.toString('base64') }, aad, ring)).toThrow('could not be decrypted');
  });

  it('a wrong key-encryption key fails without leaking details', () => {
    const sealed = sealKey(STEAM_KEY, aad, ring);
    const other = parseKeyring(`v1:${kek()}`);
    expect(() => openKey(sealed, aad, other)).toThrow(/^Stored key could not be decrypted$/);
  });

  it('rotation: new keys use the first KEK, old ones still open', () => {
    const v1 = kek();
    const old = sealKey(STEAM_KEY, aad, parseKeyring(`v1:${v1}`));
    const rotated = parseKeyring(`v2:${kek()},v1:${v1}`);
    expect(openKey(old, aad, rotated)).toBe(STEAM_KEY);
    expect(sealKey(STEAM_KEY, aad, rotated).kek_id).toBe('v2');
    expect(() => openKey(old, aad, parseKeyring(`v2:${kek()}`))).toThrow('v1 is not configured');
  });

  it('rejects malformed keyrings', () => {
    expect(() => parseKeyring(undefined)).toThrow('not set');
    expect(() => parseKeyring('v1:abc')).toThrow('32 bytes');
    const k = kek();
    expect(() => parseKeyring(`v1:${k},v1:${k}`)).toThrow('twice');
  });

  it('recognises the Steam key format', () => {
    expect(looksLikeSteamKey(STEAM_KEY)).toBe(true);
    expect(looksLikeSteamKey(`${STEAM_KEY}0`)).toBe(false);
    expect(looksLikeSteamKey('not a key')).toBe(false);
  });
});
