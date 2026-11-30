#!/usr/bin/env node
// Steam partner API proxy for TrustSteam (README, "Fixed IP for Steam's allow-list"). It gives every Steam call one
// fixed IP, so developers can restrict their Financial API key to that address.
//
// A TLS forward proxy that opens CONNECT tunnels to partner.steam-api.com:443 and nothing else, only for clients
// with the shared secret. An open proxy would let anyone holding a leaked key call Steam from the allowed IP.
// TLS to Steam runs end to end inside the tunnel, so the proxy never sees the key (it is in the query string)
// and never reads, parses or logs what passes through. No dependencies; Node 20 or newer. Installed by setup.sh.
//
// Settings (environment):
//   PORT               default 8443 (0 picks a free port)
//   HOST               default: all interfaces
//   TLS_KEY, TLS_CERT  key and certificate files (PEM)
//   PROXY_SECRET       the shared secret, or PROXY_SECRET_FILE: a file holding it
//   PROXY_USER         default "truststeam"; clients send Basic base64(user:secret)
//   STEAM_PROXY_ALLOW  tests only: comma-separated host:port list replacing Steam. Production must never set it.
// Under systemd, LoadCredential= files named tls.key, tls.crt and secret are used when the paths above are not set.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createServer } from 'node:tls';

const STEAM = 'partner.steam-api.com:443';
const MAX_HEADER_BYTES = 8 * 1024;
const HEADER_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_CONNECTIONS = 64;
const REASONS = {
  400: 'Bad Request', 403: 'Forbidden', 405: 'Method Not Allowed', 407: 'Proxy Authentication Required',
  408: 'Request Timeout', 431: 'Request Header Fields Too Large', 502: 'Bad Gateway',
};

const env = process.env;
function fail(message) {
  console.error(`steam-proxy: ${message}`);
  process.exit(1);
}
const credential = (name) => (env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, name) : undefined);
function readSetting(path, what) {
  if (!path) fail(`${what} is not set`);
  try {
    return readFileSync(path, 'utf8');
  } catch {
    fail(`cannot read ${what} (${path})`);
  }
}

const key = readSetting(env.TLS_KEY || credential('tls.key'), 'TLS_KEY');
const cert = readSetting(env.TLS_CERT || credential('tls.crt'), 'TLS_CERT');
const secret = (env.PROXY_SECRET || readSetting(env.PROXY_SECRET_FILE || credential('secret'), 'PROXY_SECRET')).trim();
const user = env.PROXY_USER || 'truststeam';
if (secret.length < 16) fail('the secret must have at least 16 characters');
if (user.includes(':')) fail('PROXY_USER must not contain ":"');
const port = Number(env.PORT ?? 8443);
if (!Number.isInteger(port) || port < 0 || port > 65535) fail('PORT is not a port number');

const allowed = new Set((env.STEAM_PROXY_ALLOW || STEAM).split(',').map((t) => t.trim().toLowerCase()).filter(Boolean));
if (env.STEAM_PROXY_ALLOW) console.error(`steam-proxy: STEAM_PROXY_ALLOW is set (tests only), tunnels go to ${[...allowed].join(', ')}`);

// Both sides are hashed first, so the comparison takes the same time whatever the length or content of the guess.
const sha256 = (data) => createHash('sha256').update(data).digest();
const expected = sha256(`${user}:${secret}`);
function authorized(header) {
  const m = /^Basic +([A-Za-z0-9+/]+=*) *$/i.exec(header ?? '');
  const given = sha256(m ? Buffer.from(m[1], 'base64') : '');
  return timingSafeEqual(given, expected) && m !== null;
}

// Request lines come from anyone on the internet: only printable characters reach the log, and never a header.
const clean = (s) => String(s).replace(/[^\x21-\x7e]/g, '?').slice(0, 120);
const log = (method, target, status) => console.log(`${new Date().toISOString()} ${clean(method)} ${clean(target)} ${status}`);

function onConnection(client) {
  let head = Buffer.alloc(0);
  let method = '-';
  let target = '-';
  let answered = false;
  client.on('error', () => client.destroy());
  client.setTimeout(HEADER_TIMEOUT_MS);
  client.on('timeout', () => (answered ? client.destroy() : refuse(408)));

  function refuse(status, extra = '') {
    answered = true;
    client.off('data', onData);
    client.resume(); // drain whatever else arrives, so the client's close is seen and the socket goes away
    log(method, target, status);
    client.end(`HTTP/1.1 ${status} ${REASONS[status]}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`);
  }

  function onData(chunk) {
    head = Buffer.concat([head, chunk]);
    const end = head.indexOf('\r\n\r\n');
    if (end === -1 || end > MAX_HEADER_BYTES) {
      if (head.length > MAX_HEADER_BYTES) refuse(431);
      return;
    }
    client.off('data', onData);
    client.pause();
    handle(head.subarray(0, end).toString('latin1'), head.subarray(end + 4));
  }
  client.on('data', onData);

  function handle(text, early) {
    const [requestLine, ...lines] = text.split('\r\n');
    const m = /^([A-Z]{1,16}) (\S{1,2048}) HTTP\/1\.[01]$/.exec(requestLine);
    if (!m) return refuse(400);
    [, method, target] = m;
    const headers = new Map();
    for (const line of lines) {
      const h = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):(.*)$/.exec(line);
      if (!h) return refuse(400);
      const name = h[1].toLowerCase();
      if (!headers.has(name)) headers.set(name, h[2].trim());
    }
    if (!authorized(headers.get('proxy-authorization'))) return refuse(407, 'Proxy-Authenticate: Basic realm="steam-proxy"\r\n');
    if (method !== 'CONNECT') return refuse(405, 'Allow: CONNECT\r\n');
    target = target.toLowerCase();
    if (!allowed.has(target)) return refuse(403);

    // IPv4 only: developers allow-list the server's IPv4 address, and Steam must keep seeing that one even if it
    // starts answering over IPv6 too.
    const colon = target.lastIndexOf(':');
    const upstream = connect({ host: target.slice(0, colon), port: Number(target.slice(colon + 1)), family: 4 });
    upstream.setTimeout(HEADER_TIMEOUT_MS);
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => upstream.destroy());
    upstream.once('close', () => (answered || client.destroyed ? client.destroy() : refuse(502)));
    client.once('close', () => upstream.destroy());
    upstream.once('connect', () => {
      answered = true;
      log(method, target, 200);
      client.setTimeout(IDLE_TIMEOUT_MS);
      upstream.setTimeout(IDLE_TIMEOUT_MS);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (early.length) upstream.write(early);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }
}

const server = createServer({ key, cert, minVersion: 'TLSv1.2', handshakeTimeout: HEADER_TIMEOUT_MS }, onConnection);
server.maxConnections = MAX_CONNECTIONS;
// A failed handshake is usually a scanner, but also what a client with the wrong pinned certificate causes.
server.on('tlsClientError', (_error, socket) => {
  log('-', '-', 'tls-handshake-failed');
  socket.destroy();
});
server.on('error', (e) => fail(`cannot listen: ${e.code ?? e.message}`));
server.listen(port, env.HOST || undefined, () => {
  const a = server.address();
  console.log(`steam-proxy listening on ${a.address}:${a.port}, tunnels to ${[...allowed].join(', ')}`);
});
