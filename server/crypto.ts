// Envelope encryption for Steamworks Financial API keys.
//
// Each key gets its own random data key (DEK). The DEK encrypts the Steam key, and a key-encryption key (KEK)
// from the server environment encrypts the DEK. The database only ever holds ciphertext; the KEK lives in a
// Vercel "sensitive" environment variable, which nobody can read back from the dashboard or the CLI.
// The additional authenticated data (AAD) binds a ciphertext to its owner, so a row copied to another
// user does not decrypt.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export type SealedKey = {
  kek_id: string;
  wrapped_dek: string;
  dek_iv: string;
  key_iv: string;
  ciphertext: string;
};

export type Keyring = { current: string; keys: Map<string, Buffer> };

const ALGO = 'aes-256-gcm';
const TAG_BYTES = 16;

// TS_KEY_ENCRYPTION_KEYS="v2:<base64 32 bytes>,v1:<base64 32 bytes>" — the first entry encrypts new keys,
// the others stay only to decrypt keys sealed before a rotation.
export function parseKeyring(value: string | undefined): Keyring {
  if (!value) throw new Error('TS_KEY_ENCRYPTION_KEYS is not set');
  const keys = new Map<string, Buffer>();
  let current = '';
  for (const entry of value.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [id, b64] = entry.split(':');
    const key = Buffer.from(b64 ?? '', 'base64');
    if (!id || !/^[a-z0-9]{1,16}$/.test(id)) throw new Error('Key-encryption key ids must be short lowercase words');
    if (key.length !== 32) throw new Error(`Key-encryption key ${id} must be 32 bytes`);
    if (keys.has(id)) throw new Error(`Key-encryption key ${id} is listed twice`);
    keys.set(id, key);
    current ||= id;
  }
  if (!current) throw new Error('TS_KEY_ENCRYPTION_KEYS is empty');
  return { current, keys };
}

function encrypt(key: Buffer, plaintext: Buffer, aad: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString('base64'), body: body.toString('base64') };
}

function decrypt(key: Buffer, iv: string, body: string, aad: string) {
  const raw = Buffer.from(body, 'base64');
  const decipher = createDecipheriv(ALGO, key, Buffer.from(iv, 'base64'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(0, raw.length - TAG_BYTES)), decipher.final()]);
}

export const keyAad = (userId: string) => `truststeam:steam-financial-key:${userId}`;

export function sealKey(plaintext: string, aad: string, ring: Keyring): SealedKey {
  const dek = randomBytes(32);
  try {
    const kek = ring.keys.get(ring.current)!;
    const wrapped = encrypt(kek, dek, aad);
    const sealed = encrypt(dek, Buffer.from(plaintext, 'utf8'), aad);
    return { kek_id: ring.current, wrapped_dek: wrapped.body, dek_iv: wrapped.iv, key_iv: sealed.iv, ciphertext: sealed.body };
  } finally {
    dek.fill(0);
  }
}

export function openKey(sealed: SealedKey, aad: string, ring: Keyring): string {
  const kek = ring.keys.get(sealed.kek_id);
  if (!kek) throw new Error(`Key-encryption key ${sealed.kek_id} is not configured`);
  let dek: Buffer | undefined;
  try {
    dek = decrypt(kek, sealed.dek_iv, sealed.wrapped_dek, aad);
    return decrypt(dek, sealed.key_iv, sealed.ciphertext, aad).toString('utf8');
  } catch (e) {
    if (e instanceof Error && e.message.startsWith('Key-encryption key')) throw e;
    throw new Error('Stored key could not be decrypted');
  } finally {
    dek?.fill(0);
  }
}

// Steamworks Web API keys are 32 hexadecimal characters.
export const looksLikeSteamKey = (key: string) => /^[0-9A-Fa-f]{32}$/.test(key);
