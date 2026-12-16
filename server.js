'use strict';
/**
 * masonrychan server — zero dependencies (Node >= 18 stdlib only).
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
 *
 * All upstream traffic uses node:https (HTTP/1.1), never fetch/undici:
 * 4cdn negotiates HTTP/2 with fetch, and a reset/aborted h2 stream is
 * surfaced by undici as an uncaught 'error' event ('terminated' /
 * ECONNRESET) that kills the whole process — it bypasses try/catch
 * around the await. This bit both paths: media aborts (video seeking,
 * closing the modal) and plain catalog polls. The https.request path
 * absorbs resets as ordinary request errors we can handle or stale-fallback.
 */
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT || 8789);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const TTL_MS = 10000; // never re-hammer upstream more than once per 10s per resource
const UA = 'masonrychan/0.1 (local dev; viewers: catalog pol/g/biz/v/a)';

// Last-resort guard: nothing a single upstream/client socket reset does
// should ever take the process down. Log it and keep serving (the request
// that faulted simply fails / falls back to stale cache).
process.on('uncaughtException', (e) => { console.error('[uncaught]', e && e.message ? e.message : e); });
process.on('unhandledRejection', (e) => { console.error('[unhandledRejection]', e && e.message ? e.message : e); });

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

// Buffered GET via node:https (HTTP/1.1). Resolves { status, headers, body };
// rejects only on transport error — callers stale-fallback on any failure.
function httpsGet(host, pathStr, headers) {
  return new Promise((resolve, reject) => {
    const req = https.request({ host, path: pathStr, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(20000, () => { try { req.destroy(new Error('upstream_timeout')); } catch (_) {} });
    req.end();
  });
}

async function fetchUpstream(kind, board, threadNo) {
  const key = `${board}/${kind}${threadNo ? '/' + threadNo : ''}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.fetchedAt < TTL_MS) {
    return { status: 200, body: hit.body, cached: true };
  }
  await throttle();
  const upPath = kind === 'thread'
    ? `/${board}/thread/${threadNo}.json`
    : `/${board}/${kind}.json`;
  const headers = { 'User-Agent': UA, 'Accept': 'application/json' };
  if (hit && hit.lastModified) headers['If-Modified-Since'] = hit.lastModified;
  let res;
  try {
    res = await httpsGet('a.4cdn.org', upPath, headers);
  } catch (e) {
    // Transport reset/timeout: serve stale cache if we have it, else 502
    // (never throw — the caller would 500, and undici used to crash here).
    if (hit) return { status: 200, body: hit.body, cached: true, stale: true };
    return { status: 502, body: Buffer.from(JSON.stringify({ error: 'upstream_unreachable' })) };
  }
  if (res.status === 304 && hit) {
    hit.fetchedAt = Date.now();
    return { status: 200, body: hit.body, cached: true };
  }
  if (res.status < 200 || res.status >= 300) {
    // Upstream hiccup with a cached copy: serve stale rather than blanking the UI.
    if (hit) return { status: 200, body: hit.body, cached: true, stale: true };
    return { status: res.status, body: Buffer.from(JSON.stringify({ error: 'upstream_' + res.status })) };
  }
  cache.set(key, { body: res.body, lastModified: res.headers['last-modified'], fetchedAt: Date.now() });
  return { status: 200, body: res.body, cached: false };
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
    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/classify\.json$/i);
    if (m) return sendJson(res, 200, { board: m[1].toLowerCase(), classified: {}, pending: 0, note: 'worker_only' });
    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/threads\.json$/i);
    if (m) return proxy(res, 'threads', m[1].toLowerCase());
    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/thread\/(\d+)\.json$/i);
    if (m) return proxy(res, 'thread', m[1].toLowerCase(), m[2]);

    // Media proxy (same-origin for i.4cdn.org, with Range support for video seeking)
    m = p.match(/^\/media\/4chan\/([a-z0-9]+)\/(\d+\.[a-z0-9]+)$/i);
    if (m) return proxyMedia(req, res, m[1].toLowerCase(), m[2]);

    // App route: keep the /4chan/:board (or /4chan/b1+b2+...) slug in the URL
    if (/^\/4chan\/[a-z0-9+]+\/?$/i.test(p)) {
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

function proxyMedia(req, res, board, file) {
  const headers = { 'User-Agent': UA };
  if (req.headers.range) headers['Range'] = req.headers.range;
  const upReq = https.request(
    { host: 'i.4cdn.org', path: `/${board}/${file}`, method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers },
    (upRes) => {
      const outHeaders = { 'Cache-Control': 'public, max-age=86400' };
      for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const v = upRes.headers[h];
        if (v) outHeaders[h] = v;
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      if (req.method === 'HEAD') { upRes.resume(); return res.end(); }
      // Client abort (navigating away, closing modal, seeking) is routine
      // for video — tear both sides down, never let it bubble as uncaught.
      upRes.on('error', () => { try { res.destroy(); } catch (_) {} });
      res.on('error', () => { try { upReq.destroy(); } catch (_) {} });
      res.on('close', () => { try { upReq.destroy(); } catch (_) {} });
      upReq.setTimeout(0); // long videos: no idle timeout mid-stream
      upRes.pipe(res);
    }
  );
  upReq.on('error', () => {
    if (!res.headersSent && !res.writableEnded) sendJson(res, 502, { error: 'media_upstream_unreachable' });
    else if (!res.writableEnded) { try { res.destroy(); } catch (_) {} }
  });
  upReq.end();
}

server.listen(PORT, HOST, () => {
  console.log(`masonrychan listening on http://${HOST}:${PORT}  ->  http://localhost:${PORT}/4chan/pol`);
});
