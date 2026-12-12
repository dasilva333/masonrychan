'use strict';
/**
 * 4chan-masonry server — zero dependencies (Node >= 18 stdlib only).
 *
 * Serves the static Vue frontend and proxies a.4cdn.org with:
 *  - server-side cache + If-Modified-Since revalidation (304 friendly)
 *  - global 1 req/s upstream throttle (per 4chan API rules)
 *  - same-origin /api routes, so the browser never hits CORS
 *
 * Routes:
 *  GET /                      -> 302 /4chan/pol
 *  GET /4chan/:board          -> index.html (SPA fallback, slug kept in URL)
 *  GET /api/4chan/:board/catalog.json
 *  GET /api/4chan/:board/threads.json
 *  GET /api/4chan/:board/thread/:no.json   (available for later; v1 UI is preview-only)
 *  GET /style.css, /app.js    -> static files from public/
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { Readable } = require('node:stream');

const PORT = Number(process.env.PORT || 8789);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPSTREAM = 'https://a.4cdn.org';
const TTL_MS = 10000; // never re-hammer upstream more than once per 10s per resource
const UA = '4chan-masonry/0.1 (local dev; viewers: catalog pol/g/biz/v/a)';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// --- upstream cache + 1 req/s throttle -----------------------------------
const cache = new Map(); // key -> { body, lastModified, fetchedAt }
let upstreamChain = Promise.resolve();
let lastUpstreamAt = 0;

function throttle() {
  upstreamChain = upstreamChain.then(async () => {
    const wait = 1000 - (Date.now() - lastUpstreamAt);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastUpstreamAt = Date.now();
  });
  return upstreamChain;
}

async function fetchUpstream(kind, board, threadNo) {
  const key = `${board}/${kind}${threadNo ? '/' + threadNo : ''}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) {
    return { status: 200, body: hit.body, cached: true };
  }
  await throttle();
  const url = kind === 'thread'
    ? `${UPSTREAM}/${board}/thread/${threadNo}.json`
    : `${UPSTREAM}/${board}/${kind}.json`;
  const headers = { 'User-Agent': UA, 'Accept': 'application/json' };
  if (hit && hit.lastModified) headers['If-Modified-Since'] = hit.lastModified;
  let res;
  try {
    res = await fetch(url, { headers });
  } catch (e) {
    if (hit) return { status: 200, body: hit.body, cached: true, stale: true };
    throw e;
  }
  if (res.status === 304 && hit) {
    hit.fetchedAt = Date.now();
    return { status: 200, body: hit.body, cached: true };
  }
  if (!res.ok) {
    return { status: res.status, body: Buffer.from(JSON.stringify({ error: 'upstream_' + res.status })) };
  }
  const body = Buffer.from(await res.arrayBuffer());
  cache.set(key, { body, lastModified: res.headers.get('last-modified'), fetchedAt: Date.now() });
  return { status: 200, body, cached: false };
}

// --- http server ----------------------------------------------------------
function send(res, status, body, type, extra) {
  res.writeHead(status, { 'Content-Type': type, ...(extra || {}) });
  res.end(body);
}
function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), MIME['.json']);
}

function serveStatic(res, pathname) {
  const safe = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  const file = path.join(PUBLIC_DIR, safe);
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'not_found' });
    send(res, 200, data, MIME[path.extname(file)] || 'application/octet-stream',
      { 'Cache-Control': 'no-store' });
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;

    if (p === '/') { res.writeHead(302, { Location: '/4chan/pol' }); return res.end(); }

    // API proxy
    let m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/catalog\.json$/i);
    if (m) return proxy(res, 'catalog', m[1].toLowerCase());
    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/threads\.json$/i);
    if (m) return proxy(res, 'threads', m[1].toLowerCase());
    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/thread\/(\d+)\.json$/i);
    if (m) return proxy(res, 'thread', m[1].toLowerCase(), m[2]);

    // Media proxy (same-origin for i.4cdn.org, with Range support for video seeking)
    m = p.match(/^\/media\/4chan\/([a-z0-9]+)\/(\d+\.[a-z0-9]+)$/i);
    if (m) return proxyMedia(req, res, m[1].toLowerCase(), m[2]);

    // App route: keep the /4chan/:board slug in the URL
    if (/^\/4chan\/[a-z0-9]+\/?$/i.test(p)) {
      return serveStatic(res, '/index.html');
    }

    return serveStatic(res, p);
  } catch (e) {
    console.error(e);
    return sendJson(res, 500, { error: 'internal' });
  }
});

async function proxy(res, kind, board, threadNo) {
  const out = await fetchUpstream(kind, board, threadNo);
  send(res, out.status, out.body, MIME['.json'], {
    'Cache-Control': 'no-cache',
    ...(out.cached ? { 'X-Cache': out.stale ? 'STALE' : 'HIT' } : { 'X-Cache': 'MISS' }),
  });
}

async function proxyMedia(req, res, board, file) {
  const url = `https://i.4cdn.org/${board}/${file}`;
  const headers = { 'User-Agent': UA };
  if (req.headers.range) headers['Range'] = req.headers.range;
  let upstream;
  try {
    upstream = await fetch(url, { headers });
  } catch (e) {
    return sendJson(res, 502, { error: 'media_upstream_unreachable' });
  }
  const outHeaders = { 'Cache-Control': 'public, max-age=86400' };
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) outHeaders[h] = v;
  }
  res.on('error', () => {});
  res.writeHead(upstream.status, outHeaders);
  if (req.method === 'HEAD' || !upstream.body) return res.end();
  try {
    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on('error', () => { try { res.destroy(); } catch (_) {} });
    res.on('close', () => { try { nodeStream.destroy(); } catch (_) {} });
    nodeStream.pipe(res);
  } catch (e) {
    if (!res.writableEnded && !res.destroyed) { try { res.end(); } catch (_) {} }
  }
}

server.listen(PORT, HOST, () => {
  console.log(`4chan-masonry listening on http://${HOST}:${PORT}  ->  http://localhost:${PORT}/4chan/pol`);
});
