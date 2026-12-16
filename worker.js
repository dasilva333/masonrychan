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

// --- jev-1.14 System-1 Topic + Vibe Classifier (1 KV key per board) -------
const CLASSIFY_ENDPOINT = 'https://opencode.ai/inference/go/systemone/v1/systemone';
const CLASSIFY_MODEL = 'jev-1.14';
const CLASSIFY_BATCH_LIMIT = 20; // stays well under CF free 50-subrequest limit
const CLASSIFY_CONF_FLOOR = 0.30;

const TOPIC_SCHEMAS = {
  pol: {
    instructions: 'Classify this 4chan /pol/ thread into the single most specific topic below based on subject, filename, OP text, and sample replies. Do NOT treat demographics-religion as a catch-all: only pick it when race, ethnicity, immigration, or religion is actually the core subject.',
    criteria: {
      'ukraine-war': 'Russia-Ukraine war, /uhg/, /chug/, frontlines, Kyiv, Moscow, NATO-Russia war updates.',
      'geopolitics-foreign': 'Middle East, /pig/, Israel/Iran/Gaza, China/Taiwan, foreign affairs, diplomacy, military/war policy, or non-Ukraine global conflicts.',
      'econ-markets-work': 'Economy, stocks, inflation, housing, jobs, wages, NEETs, crypto, tariffs, taxes, cost of living, or government spending.',
      'crime-incidents': 'Breaking crime news, shootings, murders, arrests, trials, police/border incidents, corruption/scandals, public safety.',
      'culture-media-figures': 'Podcasts, streamers, politicians/celebrities/influencers, /ptg/, elections/campaigns, internet drama, movies/TV/music, media commentary.',
      'demographics-religion': 'Specifically race, ethnicity, immigration, demographics, religion/theology, or ethnic/national identity.',
      'tech-science': 'AI, technology, science, medicine/health, longevity, space, computing.',
      'meta-shitposts': 'Board welcome/rules, pure shitposts, vague bait, reaction memes with no concrete topic.',
    },
  },
  x: {
    instructions: 'Classify this 4chan /x/ (Paranormal) thread into the single best-matching topic.',
    criteria: {
      'occult-esoteric': 'Occultism, magic, numerology, demons, soul cleansing, Law of Assumption (/loa/), succubus/tulpas (/succgen/), rituals, New Age.',
      'aliens-ufos': 'UFOs, UAPs, NHI, aliens, extraterrestrials, wormholes, ancient astronauts/pyramids.',
      'conspiracy-psyops': 'Deep-state, false flags, MK-ULTRA, one-world government, /tmw/ predictions, elite conspiracies.',
      'religion-theology': 'God, Bible, heaven/hell, problem of evil, angels, religious apologetics or scripture debate.',
      'cryptids-creepy': 'Cryptids, haunted dolls, disturbing/horrific web finds, ghosts, creepy encounters, weird sightings.',
      'health-fringe': 'Alternative medicine, fringe cures, semen retention (/SRG/), supplements, biohacking.',
      'schizo-meta': 'Board welcome sticky, incoherent/all-caps rambling, /dgg/, /BENG/, general meta or off-topic bait.',
    },
  },
  t: {
    instructions: 'Classify this 4chan /t/ (Torrents) thread into the single best-matching category.',
    criteria: {
      'nsfw-onlyfans': 'Porn, VR porn, OnlyFans/camgirls, imagesets, cosplay (/CG/), erotica, adult video/photo torrents.',
      'movies-tv': 'Movies, TV shows, anime/weeb media, DVD/BD ISOs, sports (/csg/), documentaries, comedy/MDE.',
      'games-roms': 'PC games, romsets, console ISOs, Flash collections, game repacks/patches.',
      'software-apps': 'Cracked software (Adobe/M0nkrus), OS builds, utilities, productivity/creative apps.',
      'books-courses': 'Ebooks, Bibliotheca Alexandrina, language learning, online courses, art classes, text archives.',
      'music-audio': 'Music threads, FLAC/MP3 albums, discographies, audio rips.',
      'torrent-tech': 'Seeding help, private trackers (/ptg/), seedboxes/hardware, VPNs, magnet etiquette, imageboard archives, board sticky.',
    },
  },
  g: {
    instructions: 'Classify this 4chan /g/ (Technology) thread into the single best-matching category.',
    criteria: {
      'ai-ml-diffusion': 'Local LLMs (/lmg/), Stable Diffusion (/sdg/, /adt/, /DE3/), vibe coding (/vcg/), AI game dev (/aigdg/), AI concepts or models.',
      'programming-dev': 'C (/chad/), Rust, Python, Advent of Code (/aocg/), compilers, algorithms, coding books, software engineering.',
      'hardware-devices': 'ThinkPads (/tpg/), laptops, smartphones (/spg/), IEMs/audio (/iemg/), monitors, GPUs/CPUs, homelab hardware.',
      'linux-os-infra': 'Linux distros, self-hosting, Nostr (/nostr/), Cloudflare, networking, private trackers (/ptg/), FOSS.',
      'security-privacy': 'Zero-days, exploits, data collection/surveillance, infosec, encryption, account bans/security.',
      'tech-industry-news': 'Big Tech news, executives (Jensen Huang, Stallman), layoffs, NVIDIA/OpenAI business, tech drama.',
      'meta-shitposts': 'Tech memes, bait one-liners, station pics, off-topic/gelbooru, board meta or shitposts.',
    },
  },
  default: {
    instructions: 'Classify this imageboard thread into the single best-matching topic.',
    criteria: {
      'news-discussion': 'Current events, industry news, or factual developments.',
      'question-help': 'Questions, recommendations, guides, or troubleshooting.',
      'general-hub': 'Recurring general thread or megathread.',
      'debate-opinion': 'Debate, analysis, or opinion commentary.',
      'meta-shitposts': 'Board welcome sticky, memes, bait, or off-topic shitposts.',
    },
  },
};

const VIBE_POL = {
  type: 'choice',
  instructions: 'Classify the primary function/tone of this /pol/ thread. Choose news-report whenever OP links or screenshots a real news article, poll, or current event—even if OP adds an angry or sarcastic remark.',
  criteria: {
    'news-report': 'Sharing a news article, headline, video clip, poll, arrest, or live event update (even with angry commentary).',
    'debate-question': 'Asking a policy, historical, economic, religious, or ideological question to spark discussion.',
    'conspiracy-schizo': 'Deep-state, controlled-opposition, psyop, esoteric, or conspiracy framing.',
    'rant-doom': 'Pure venting, personal/societal doomerism, or hostility with no news report or concrete question.',
    'shitpost-bait': 'Ironic bait, absurdist humor, meme-posting, or trolling.',
  },
};

const VIBE_GENERAL = {
  type: 'choice',
  instructions: 'Classify the primary function/tone of this thread.',
  criteria: {
    'request-help': 'Asking for recommendations, help, seeders, books, or troubleshooting.',
    'general-hub': 'Recurring general thread (/lmg/, /ptg/, /sdg/, /SRG/, collection/megathread).',
    'news-release': 'Sharing breaking news, zero-day, release, or link/magnet drop.',
    'discussion-rant': 'Opinion, debate, venting, or schizo/conspiracy speculation.',
    'shitpost-bait': 'Meme, trolling, ironic bait, or reaction image.',
  },
};

function stripHtml(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&#039;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function fastPathClassify(board, t) {
  if (t.sticky) {
    if (board === 'x') return { topic: 'schizo-meta', conf: 1, vibe: 'general-hub' };
    if (board === 't') return { topic: 'torrent-tech', conf: 1, vibe: 'general-hub' };
    return { topic: 'meta-shitposts', conf: 1, vibe: board === 'pol' ? 'debate-question' : 'general-hub' };
  }
  if (board === 'pol') {
    const hay = `${t.sub || ''} ${t.filename || ''} ${stripHtml(t.com || '')}`;
    if (/\/(uhg|chug|ruhg)\/|ukraine\s+happening|comfy\s+happening\s+in\s+ukraine/i.test(hay)) {
      return { topic: 'ukraine-war', conf: 1, vibe: 'news-report' };
    }
  }
  return null;
}

function buildClassifyState(board, t) {
  const parts = [`[BOARD] /${board}/`];
  if (t.sub) parts.push(`[SUBJECT] ${stripHtml(t.sub)}`);
  if (t.filename) parts.push(`[FILENAME] ${t.filename}${t.ext || ''}`);
  const com = stripHtml(t.com || '');
  if (com) parts.push(`[OP] ${com.slice(0, 500)}`);
  const replies = (t.last_replies || [])
    .slice(0, 3)
    .map(r => stripHtml(r.com || '').slice(0, 160))
    .filter(Boolean);
  if (replies.length) {
    parts.push(`[SAMPLE_REPLIES]\n${replies.map((r, i) => `${i + 1}. ${r}`).join('\n')}`);
  }
  return parts.join('\n');
}

async function classifyThreadJev(board, t, apiKey) {
  const topicSchema = TOPIC_SCHEMAS[board] || TOPIC_SCHEMAS.default;
  const vibeSchema = board === 'pol' ? VIBE_POL : VIBE_GENERAL;
  const state = buildClassifyState(board, t);
  const res = await fetch(CLASSIFY_ENDPOINT, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'x-opencode-session': `masonrychan-classify-${board}`,
    },
    body: JSON.stringify({
      model: CLASSIFY_MODEL,
      state,
      questions: {
        topic: { type: 'choice', ...topicSchema },
        vibe: vibeSchema,
      },
    }),
  });
  if (!res.ok) return null;
  const json = await res.json();
  const top = json.answers?.topic || {};
  const vib = json.answers?.vibe || {};
  const conf = typeof top.confidence === 'number' ? +top.confidence.toFixed(3) : 0;
  const topic = (top.choice && conf >= CLASSIFY_CONF_FLOOR) ? top.choice : 'other';
  return {
    topic,
    conf,
    vibe: vib.choice || '',
  };
}

async function handleClassify(request, url, board, env) {
  if (!env.CLASSIFY_KV) {
    return jsonResponse(200, { board, classified: {}, pending: 0, note: 'kv_not_bound' }, { 'Cache-Control': 'no-store' });
  }
  // Reuse the 10s-cached catalog proxy so we never double-hit a.4cdn.org.
  const catReq = new Request(new URL(`/api/4chan/${board}/catalog.json`, url.origin), { method: 'GET' });
  const catRes = await proxyApi(catReq, 'catalog', board);
  if (!catRes.ok) {
    return jsonResponse(catRes.status, { board, error: 'catalog_unavailable', classified: {}, pending: 0 }, { 'Cache-Control': 'no-store' });
  }
  const pages = await catRes.json();
  const threads = [];
  for (const pg of pages) for (const t of pg.threads || []) threads.push(t);
  const liveIds = new Set(threads.map(t => String(t.no)));

  const kvKey = `classify:v1:${board}`;
  const stored = (await env.CLASSIFY_KV.get(kvKey, 'json').catch(() => null)) || {};
  const map = {};
  // Prune dead threads in memory; written back only when new entries arrive (saves KV writes).
  for (const [id, entry] of Object.entries(stored)) {
    if (liveIds.has(id) && entry && entry.topic) map[id] = entry;
  }

  let dirty = false;
  const toQuery = [];
  for (const t of threads) {
    const id = String(t.no);
    const existing = map[id];
    const replies = t.replies || 0;
    if (existing) {
      if (existing.locked) continue;
      if (replies < 2) continue; // wait for >=2 replies before 1-time retry
    }
    const fp = fastPathClassify(board, t);
    if (fp) {
      map[id] = { topic: fp.topic, conf: fp.conf, vibe: fp.vibe, locked: true, ts: Date.now() };
      dirty = true;
      continue;
    }
    toQuery.push({ t, hadExisting: Boolean(existing) });
  }

  const batch = env.OPENCODE_API_KEY ? toQuery.slice(0, CLASSIFY_BATCH_LIMIT) : [];
  const pending = Math.max(0, toQuery.length - batch.length);

  if (batch.length > 0) {
    let cursor = 0;
    const workers = Math.min(2, batch.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= batch.length) break;
        const { t, hadExisting } = batch[idx];
        const out = await classifyThreadJev(board, t, env.OPENCODE_API_KEY).catch(() => null);
        if (out) {
          map[String(t.no)] = {
            topic: out.topic,
            conf: out.conf,
            vibe: out.vibe,
            locked: (t.replies || 0) >= 2 || out.conf >= 0.50 || hadExisting,
            ts: Date.now(),
          };
          dirty = true;
        }
        if (cursor < batch.length) await new Promise(r => setTimeout(r, 120));
      }
    }));
  }

  if (dirty) {
    await env.CLASSIFY_KV.put(kvKey, JSON.stringify(map)).catch(() => {});
  }

  return jsonResponse(200, {
    board,
    total: threads.length,
    classified: map,
    batchDone: batch.length,
    pending,
  }, { 'Cache-Control': 'no-store' });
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

    m = p.match(/^\/api\/4chan\/([a-z0-9]+)\/classify\.json$/i);
    if (m) return handleClassify(request, url, m[1].toLowerCase(), env);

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
