/**
 * masonrychan — Cloudflare Worker backend (Phase 2).
 *
 * Single Worker + Static Assets: this handler owns /api/*, /media/* and /
 * (see wrangler.toml `run_worker_first`); every other path is served from
 * the public/ assets binding, including the /4chan/:board SPA shell.
 *
 * Mirrors server.js (Node) behaviour:
 *  - API proxy to a.4cdn.org with 10s edge cache, If-Modified-Since
 *    revalidation and stale-on-error fallback (Cache API = the Node
 *    in-memory Map; Workers have no shared memory / global throttle,
 *    and per-colo caching + the client's 60s/5m poll cadence keeps
 *    upstream load inside 4chan's ~1 req/s rule).
 *  - Media stream-through proxy to i.4cdn.org with Range passthrough
 *    (video seeking). Never buffered.
 *  - Strict route regexes; upstream hostnames are hardcoded, never taken
 *    from request input — this must not become an open proxy.
 *
 * Deploy account is pinned: r1ch4rd@gmail.com only. See ARCHITECTURE.md.
 */
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 masonrychan/0.1';
const API_TTL = 10; // seconds, matches Node TTL_MS

const BOARD_RE = /^[a-z0-9]+$/i;
const THREAD_RE = /^\d+$/;
const MEDIA_RE = /^(\d+)\.([a-z0-9]+)$/i;

function jsonResponse(status, obj, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...(extraHeaders || {}) },
  });
}

// Serve the SPA shell HTML at the requested (board) URL.
// The assets binding answers "/" and "/index.html" with a 307 to the other
// (html_handling), and extensionless board paths with a 307 to "/". Following
// those redirects in the browser would lose the /4chan/:board slug, which the
// frontend reads from location.pathname. So: fetch "/" via the binding; if it
// still redirects, fetch its Location once; return the body with a 200.
async function serveShell(request, url, env) {
  if (!env.ASSETS) return jsonResponse(404, { error: 'not_found' });
  const seen = new Set();
  let target = new URL('/', url.origin).toString();
  for (let hop = 0; hop < 4; hop++) {
    if (seen.has(target)) break;
    seen.add(target);
    const req = new Request(target, { method: request.method, headers: request.headers });
    const res = await env.ASSETS.fetch(req);
    if (res.status !== 307 && res.status !== 308) return res;
    const loc = res.headers.get('location');
    try { await res.body?.cancel(); } catch (_) {}
    if (!loc) break;
    target = new URL(loc, url.origin).toString();
  }
  return jsonResponse(404, { error: 'not_found' });
}

async function proxyApi(request, kind, board, threadNo) {
  const url = new URL(request.url);
  const cache = caches.default;
  // Normalised cache key (origin + pathname, no query): probe query strings
  // must never fragment or poison the shared API cache.
  const cacheKey = new Request(url.origin + url.pathname, { method: 'GET' });
  const hit = await cache.match(cacheKey);
  if (hit) {
    const fetchedAt = Number(hit.headers.get('x-masonry-fetched-at') || 0);
    if (Date.now() - fetchedAt < API_TTL * 1000) {
      const headers = new Headers(hit.headers);
      headers.set('X-Cache', 'HIT');
      return new Response(hit.body, { status: 200, headers });
    }
  }

  const upPath = kind === 'thread'
    ? `/${board}/thread/${threadNo}.json`
    : `/${board}/${kind}.json`;
  // Browser-like header set kept from the Option C probes (2026-12-12):
  // live a.4cdn.org returned 403 with the bare UA and 200 with this set.
  // Redirects are handled manually (below) so fetch() never follows a
  // 4cdn redirect into a different cache/colo behaviour.
  const headers = {
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9',
    'Referer': 'https://boards.4chan.org/',
    'Sec-Fetch-Site': 'same-origin',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
  };
  const lastModified = hit ? hit.headers.get('x-masonry-last-modified') : null;
  if (lastModified) headers['If-Modified-Since'] = lastModified;

  let upstream;
  try {
    upstream = await fetch(`https://a.4cdn.org${upPath}`, { headers, redirect: 'manual', cf: { cacheEverything: false } });
  } catch (e) {
    if (hit) {
      const staleHeaders = new Headers(hit.headers);
      staleHeaders.set('X-Cache', 'STALE');
      return new Response(hit.body, { status: 200, headers: staleHeaders });
    }
    return jsonResponse(502, { error: 'upstream_unreachable' }, { 'X-Cache': 'MISS' });
  }

  if (upstream.status === 304 && hit) {
    const headers = new Headers(hit.headers);
    headers.set('x-masonry-fetched-at', String(Date.now()));
    headers.set('X-Cache', 'HIT');
    const refreshed = new Response(hit.body, { status: 200, headers });
    // Fire-and-forget cache refresh; clone so the returned body is intact.
    const store = refreshed.clone();
    store.headers.set('Cache-Control', `public, s-maxage=${API_TTL}`);
    // ctx.waitUntil is unavailable in this handler signature scope chain —
    // cache.put returns a promise; awaiting is safe (small JSON body).
    await cache.put(cacheKey, store).catch(() => {});
    return refreshed;
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    return jsonResponse(502, { error: 'upstream_redirect', status: upstream.status, location: upstream.headers.get('location') }, { 'X-Cache': 'MISS' });
  }

  if (!upstream.ok) {
    if (hit) {
      const staleHeaders = new Headers(hit.headers);
      staleHeaders.set('X-Cache', 'STALE');
      return new Response(hit.body, { status: 200, headers: staleHeaders });
    }
    return jsonResponse(upstream.status, { error: 'upstream_' + upstream.status }, { 'X-Cache': 'MISS' });
  }

  const body = await upstream.arrayBuffer();
  const lm = upstream.headers.get('last-modified');
  const respHeaders = {
    'Content-Type': 'application/json',
    'Cache-Control': `public, s-maxage=${API_TTL}`,
    'X-Cache': 'MISS',
    'x-masonry-fetched-at': String(Date.now()),
  };
  if (lm) respHeaders['x-masonry-last-modified'] = lm;
  const response = new Response(body, { status: 200, headers: respHeaders });
  await cache.put(cacheKey, response.clone()).catch(() => {});
  return response;
}

async function proxyMedia(request, board, file) {
  const headers = { 'User-Agent': UA };
  const range = request.headers.get('range');
  if (range) headers['Range'] = range;
  let upstream;
  try {
    upstream = await fetch(`https://i.4cdn.org/${board}/${file}`, {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers,
      redirect: 'follow',
    });
  } catch (e) {
    return jsonResponse(502, { error: 'media_upstream_unreachable' });
  }
  const out = new Headers();
  out.set('Cache-Control', 'public, max-age=86400');
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = upstream.headers.get(h);
    if (v) out.set(h, v);
  }
  // Stream-through: upstream.body is a web ReadableStream; passing it
  // directly avoids buffering whole videos in memory.
  return new Response(upstream.body, { status: upstream.status, headers: out });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === '/') {
      return Response.redirect(new URL('/4chan/pol', url.origin).toString(), 302);
    }

    let m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/catalog\.json$/i);
    if (m) return proxyApi(request, 'catalog', m[1].toLowerCase());

    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/threads\.json$/i);
    if (m) return proxyApi(request, 'threads', m[1].toLowerCase());

    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/thread\/(\d+)\.json$/i);
    if (m) return proxyApi(request, 'thread', m[1].toLowerCase(), m[2]);

    m = p.match(/^\/media\/4chan\/([a-z0-9]+)\/(\d+\.[a-z0-9]+)$/i);
    if (m) return proxyMedia(request, m[1].toLowerCase(), m[2]);

    // SPA shell + statics via the assets binding.
    // The assets binding 307-redirects /index.html -> / and any extensionless
    // path that looks like a directory (incl. /4chan/pol) -> /. Intercept the
    // board slug BEFORE delegating and serve the shell body at this URL, so
    // the slug is preserved (frontend reads board(s) from location.pathname;
    // supports both /4chan/pol and rollup /4chan/pol+x+t+g).
    if (/^\/4chan\/[a-z0-9+]+\/?$/i.test(p) || p === '/index.html') {
      return serveShell(request, url, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse(404, { error: 'not_found' });
  },
};
