// Kiln & Co. server: static files, a simulated orders API, and a first-party path to Flagsmith.
//
// The browser talks to Flagsmith through /flagsmith/ on this origin, so no cross-origin setup is
// needed and ad blockers that drop third-party analytics do not drop experiment events.
//
// Environment:
//   PORT                       default 8310
//   FLAGSMITH_URL              Flagsmith base URL, e.g. http://localhost:8000 (no /api/ suffix)
//   FLAGSMITH_ENVIRONMENT_KEY  client-side environment key

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRODUCTS, cartTotal } from './public/lib/store.mjs';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('./public/', import.meta.url));
// The package's ESM build is one self-contained file the browser can import directly.
const sdkPath = join(require.resolve('@flagsmith/flagsmith'), '..', 'index.mjs');

const PORT = Number(process.env.PORT ?? 8310);
const FLAGSMITH_URL = (process.env.FLAGSMITH_URL ?? 'http://localhost:8000').replace(/\/$/, '');
const ENV_KEY = process.env.FLAGSMITH_ENVIRONMENT_KEY ?? '';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

let orderSeq = 1000;

// Record the conversion from the server, where ad blockers cannot drop it.
async function recordConversion(identifier) {
  await fetch(`${FLAGSMITH_URL}/api/v1/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Environment-Key': ENV_KEY },
    body: JSON.stringify({
      events: [{ event: 'checkout_completed', identifier, timestamp: Math.floor(Date.now() / 1000) }],
    }),
  });
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function forwardToFlagsmith(req, res, body) {
  const target = new URL(req.url.replace(/^\/flagsmith/, ''), FLAGSMITH_URL);
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  delete headers['content-length'];
  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
    });
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(buf);
  } catch (err) {
    send(res, 502, { detail: `Flagsmith unreachable: ${err.message}` });
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const body = await readBody(req);

  if (url.pathname.startsWith('/flagsmith/')) return forwardToFlagsmith(req, res, body);

  if (url.pathname === '/health') return send(res, 200, { ok: true });

  if (url.pathname === '/config.mjs') {
    const config = { environmentKey: ENV_KEY, apiUrl: '/flagsmith/api/v1/', eventsUrl: '/flagsmith/api/' };
    return send(res, 200, `export const CONFIG = ${JSON.stringify(config)};\n`, TYPES['.mjs']);
  }

  if (url.pathname === '/vendor/flagsmith.mjs') {
    return send(res, 200, await readFile(sdkPath), TYPES['.mjs']);
  }

  if (url.pathname === '/api/orders' && req.method === 'POST') {
    let order;
    try {
      order = JSON.parse(body.toString('utf8'));
    } catch {
      return send(res, 400, { detail: 'Invalid JSON' });
    }
    const cart = Array.isArray(order.cart) ? order.cart : [];
    if (!cart.length || !cart.every((l) => PRODUCTS.some((p) => p.id === l.id))) {
      return send(res, 400, { detail: 'Cart is empty or has unknown products' });
    }
    orderSeq += 1;
    await recordConversion(order.shopper).catch(() => {});
    return send(res, 201, { number: `KC-${orderSeq}`, total: cartTotal(cart), method: order.method });
  }

  // Static files.
  const rel = url.pathname === '/' ? 'index.html' : normalize(url.pathname).replace(/^[/\\]+/, '');
  if (rel.includes('..')) return send(res, 404, 'Not found', 'text/plain');
  try {
    const file = await readFile(join(root, rel));
    return send(res, 200, file, TYPES[extname(rel)] ?? 'application/octet-stream');
  } catch {
    return send(res, 404, 'Not found', 'text/plain');
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Kiln & Co. on http://127.0.0.1:${PORT} (Flagsmith ${FLAGSMITH_URL})`);
});

const stop = () => server.close(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
