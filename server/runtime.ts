// Shared plumbing for the API functions: environment, the service-role database client, auth and responses.
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { parseKeyring, type Keyring } from './crypto.js';

let admin: SupabaseClient | undefined;
let ring: Keyring | undefined;

export function env(name: string) {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
}

export function adminDb() {
  admin ??= createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return admin;
}

export function keyring() {
  ring ??= parseKeyring(process.env.TS_KEY_ENCRYPTION_KEYS);
  return ring;
}

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export const fail = (status: number, error: string) => json({ error }, status);

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function requireUser(request: Request) {
  const token = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!token) throw new HttpError(401, 'Sign in first.');
  const { data, error } = await adminDb().auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, 'Your session expired. Sign in again.');
  return data.user;
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, 'The request body must be JSON.');
  }
}

// Every handler goes through here, so an unexpected error never echoes its message (which could, in theory,
// contain request data) back to the browser or into logs.
export function handler(fn: (request: Request) => Promise<Response>) {
  return async (request: Request) => {
    try {
      return await fn(request);
    } catch (e) {
      if (e instanceof HttpError) return fail(e.status, e.message);
      console.error('Unhandled API error', e instanceof Error ? e.name : typeof e);
      return fail(500, 'Something went wrong on our side. Try again in a minute.');
    }
  };
}
