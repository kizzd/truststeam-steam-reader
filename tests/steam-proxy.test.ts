// The fixed-IP proxy (proxy/steam-proxy.mjs) and the client side that routes Steam calls through it (server/steam.ts).
// The real proxy runs as a child process with the test-only certificate in tests/fixtures, and a local HTTPS server
// plays Steam. Nothing here reaches the network.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SteamApiError, steamClient, steamFetch } from '../server/steam.ts';

const path = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const CERT = readFileSync(path('./fixtures/proxy-test-only.crt'), 'utf8');
const SECRET = 'test-secret-0123456789abcdef';
const AUTH = `truststeam:${SECRET}`;
const BASIC = Buffer.from(AUTH).toString('base64');
const STEAM_KEY = 'ABCDEF0123456789ABCDEF0123456789';

let proxy: ChildProcess;
let proxyPort = 0;
let logs = '';
let steam: Server;
let steamPort = 0;
const steamSaw: string[] = [];
let defaultCAs: string[] = [];

beforeAll(async () => {
  steam = createServer({ key: readFileSync(path('./fixtures/proxy-test-only.key')), cert: CERT }, (req, res) => {
    steamSaw.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ response: { dates: ['2026-11-01'], result_highwatermark: '7' } }));
  });
  await new Promise<void>((resolve) => steam.listen(0, '127.0.0.1', resolve));
  steamPort = (steam.address() as AddressInfo).port;

  proxy = spawn(process.execPath, [path('../proxy/steam-proxy.mjs')], {
    env: {
      HOST: '127.0.0.1', PORT: '0', PROXY_SECRET: SECRET,
      TLS_KEY: path('./fixtures/proxy-test-only.key'), TLS_CERT: path('./fixtures/proxy-test-only.crt'),
      STEAM_PROXY_ALLOW: `127.0.0.1:${steamPort}`,
    },
  });
  proxy.stdout!.setEncoding('utf8').on('data', (d: string) => (logs += d));
  proxy.stderr!.setEncoding('utf8').on('data', (d: string) => (logs += d));
  proxyPort = await new Promise<number>((resolve, reject) => {
    proxy.stdout!.on('data', () => {
      const m = /listening on \S+:(\d+)/.exec(logs);
      if (m) resolve(Number(m[1]));
    });
    proxy.on('exit', (code) => reject(new Error(`proxy exited with ${code}: ${logs}`)));
  });

  // The client checks Steam's certificate against the default CAs; the stand-in's certificate has to be one of them.
  defaultCAs = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...defaultCAs, CERT]);
});

afterAll(async () => {
  tls.setDefaultCACertificates(defaultCAs);
  proxy?.kill();
  await new Promise((resolve) => steam?.close(resolve));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const proxyEnv = () => ({ STEAM_PROXY_URL: `https://127.0.0.1:${proxyPort}`, STEAM_PROXY_AUTH: AUTH, STEAM_PROXY_CA: CERT });

// Steam's address is fixed in the client; in tests the tunnel goes to the local stand-in the proxy allows.
function viaProxy(env: Record<string, string>) {
  const f = steamFetch(env);
  return steamClient(STEAM_KEY, (url, init) => f(url.replace('https://partner.steam-api.com', `https://127.0.0.1:${steamPort}`), init));
}

// Sends a raw request to the proxy and returns everything it answers before closing.
function ask(request: string) {
  return new Promise<string>((resolve) => {
    let out = '';
    const s = tls.connect({ host: '127.0.0.1', port: proxyPort, ca: CERT }, () => s.write(request));
    s.setEncoding('latin1').on('data', (d: string) => (out += d));
    s.on('error', () => {});
    s.on('close', () => resolve(out));
  });
}
const status = (answer: string) => answer.split('\r\n')[0];

describe('Steam proxy', () => {
  it('tunnels a real client call to Steam and back, with the key only inside the tunnel', async () => {
    expect(await viaProxy(proxyEnv()).changedDates('0')).toEqual({ dates: ['2026-11-01'], highwatermark: '7' });
    expect(new URL(steamSaw.at(-1)!, 'https://x').searchParams.get('key')).toBe(STEAM_KEY);
    await vi.waitFor(() => expect(logs).toMatch(new RegExp(`^\\S+Z CONNECT 127\\.0\\.0\\.1:${steamPort} 200$`, 'm')));
  });

  it('answers 407 without the right credentials', async () => {
    const connect = `CONNECT 127.0.0.1:${steamPort} HTTP/1.1\r\nHost: 127.0.0.1:${steamPort}\r\n`;
    const missing = await ask(`${connect}\r\n`);
    expect(status(missing)).toBe('HTTP/1.1 407 Proxy Authentication Required');
    expect(missing).toContain('Proxy-Authenticate: Basic');
    const wrong = await ask(`${connect}Proxy-Authorization: Basic ${Buffer.from('truststeam:guess').toString('base64')}\r\n\r\n`);
    expect(status(wrong)).toBe('HTTP/1.1 407 Proxy Authentication Required');
    const otherUser = await ask(`${connect}Proxy-Authorization: Basic ${Buffer.from(`someone:${SECRET}`).toString('base64')}\r\n\r\n`);
    expect(status(otherUser)).toBe('HTTP/1.1 407 Proxy Authentication Required');

    const calls = steamSaw.length;
    const e = await viaProxy({ ...proxyEnv(), STEAM_PROXY_AUTH: 'truststeam:guess' }).changedDates('0').catch((x) => x);
    expect(e).toBeInstanceOf(SteamApiError);
    expect(e.status).toBe(0);
    expect(steamSaw.length).toBe(calls);
  });

  it('answers 405 to anything but CONNECT and 403 to any other target', async () => {
    const auth = `Proxy-Authorization: Basic ${BASIC}\r\n`;
    expect(status(await ask(`GET http://127.0.0.1:${steamPort}/ HTTP/1.1\r\n${auth}\r\n`))).toBe('HTTP/1.1 405 Method Not Allowed');
    for (const target of ['example.com:443', `127.0.0.1:${steamPort + 1}`, 'partner.steam-api.com:80', `[::1]:${steamPort}`])
      expect(status(await ask(`CONNECT ${target} HTTP/1.1\r\n${auth}\r\n`))).toBe('HTTP/1.1 403 Forbidden');
    expect(status(await ask('nonsense\r\n\r\n'))).toBe('HTTP/1.1 400 Bad Request');
    await vi.waitFor(() => expect(logs).toMatch(/Z CONNECT example\.com:443 403$/m));
  });

  it('refuses oversized request headers', async () => {
    expect(status(await ask(`CONNECT 127.0.0.1:${steamPort} HTTP/1.1\r\nX-Pad: ${'a'.repeat(9000)}\r\n\r\n`)))
      .toBe('HTTP/1.1 431 Request Header Fields Too Large');
  });
});

describe('steamFetch', () => {
  it('calls Steam directly with the global fetch when no proxy is set', async () => {
    expect(steamFetch({})).toBe(globalThis.fetch);
    expect(steamFetch({ STEAM_PROXY_URL: ' ' })).toBe(globalThis.fetch);

    vi.stubEnv('STEAM_PROXY_URL', '');
    const direct = vi.fn(async () => new Response(JSON.stringify({ response: { dates: [] } })));
    vi.stubGlobal('fetch', direct);
    await steamClient(STEAM_KEY).changedDates('0');
    expect(direct).toHaveBeenCalledOnce();
  });

  it('trusts only the pinned certificate, and only for the address it was made for', async () => {
    const calls = steamSaw.length;
    const refused = () => logs.match(/ tls-handshake-failed$/gm)?.length ?? 0;
    for (const change of [
      { STEAM_PROXY_CA: tls.rootCertificates[0] }, // a public CA instead of the proxy's own certificate
      { STEAM_PROXY_URL: `https://localhost:${proxyPort}` }, // the certificate names 127.0.0.1 only
    ]) {
      const before = refused();
      const e = await viaProxy({ ...proxyEnv(), ...change }).changedDates('0').catch((x) => x);
      expect(e).toBeInstanceOf(SteamApiError);
      expect(e.status).toBe(0);
      await vi.waitFor(() => expect(refused()).toBe(before + 1)); // the client hung up on the certificate
    }
    expect(steamSaw.length).toBe(calls);
  });

  it('fails closed when the proxy is set but unusable, never falling back to a direct call or leaking the secret', async () => {
    const direct = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', direct);
    const broken = [
      { STEAM_PROXY_URL: 'https://127.0.0.1:1' }, // nothing listens there
      { STEAM_PROXY_AUTH: '' },
      { STEAM_PROXY_CA: '' },
      { STEAM_PROXY_URL: `http://127.0.0.1:${proxyPort}` }, // the secret would cross the network in clear text
    ];
    for (const change of broken) {
      for (const [k, v] of Object.entries({ ...proxyEnv(), ...change })) vi.stubEnv(k, v);
      const e = await steamClient(STEAM_KEY).changedDates('0').catch((x) => x);
      expect(e).toBeInstanceOf(SteamApiError);
      expect(e.message).toBe('Steam GetChangedDatesForPartner could not be reached');
      expect(`${e.message} ${e.stack} ${JSON.stringify(e)} ${String(e.cause)}`).not.toMatch(new RegExp(`${SECRET}|${BASIC}|${STEAM_KEY}`));
    }
    expect(direct).not.toHaveBeenCalled();
  });

  it('the proxy log never holds the secret, the key or any header', () => {
    expect(logs).not.toMatch(new RegExp(`${SECRET}|${BASIC}|${STEAM_KEY}|authorization|x-pad`, 'i'));
  });
});
