# masonrychan — Architecture

> Living document. Update this file in the same commit as any architecture
> change. If code and this doc disagree, the code wins and the doc gets fixed.

- **Status:** Phase 2 (Cloudflare) in progress — Worker + Static Assets
- **Owner account (pin):** `r1ch4rd@gmail.com` (`be20bd1c779b9eb5ea7127d80081c2d5`)
  — deploy **only** to this account. Never deploy to a client account
  (e.g. Philip's). Verify with `wrangler whoami` before every deploy.
- **Subdomain:** `r1ch4rd` → `https://masonrychan.r1ch4rd.workers.dev`
  (confirmed live after first deploy; until then the URL is provisional)
- **Repo:** https://github.com/dasilva333/masonrychan
- **Last verified:** 2026-12-12 — `wrangler dev` parity green (shell/API/
  media). Live deploy verified for shell + media; live JSON proxy blocked
  upstream (see §8a) — API fix pending architecture decision.

---

## 1. System at a glance

```
Browser (Vue 3 CDN, no build)
  │
  ├─ GET /                      → worker redirect /4chan/pol
  ├─ GET /4chan/:board          → public/index.html (SPA shell, slug kept)
  ├─ GET /style.css, /app.js    → public/ static assets
  ├─ GET /api/4chan/:board/catalog.json      ─┐
  ├─ GET /api/4chan/:board/threads.json       ├─► Worker proxy ─► a.4cdn.org
  └─ GET /api/4chan/:board/thread/:no.json   ─┘
  ├─ GET /media/4chan/:board/:file ──────────► Worker proxy/stream ─► i.4cdn.org
  └─ <img thumbnails> ───────────────────────► https://t.4cdn.org (hotlink, no proxy)
```

Two backends exist by design:

| Backend | Entry | Role |
| :--- | :--- | :--- |
| **Cloudflare Worker** (`worker.js`) | `wrangler deploy` / `wrangler dev` | Production + public URL. Serves statics via the assets binding and proxies API/media. |
| **Node server** (`server.js`, port 8789) | `npm start` | Local/LAN dev and fallback. Zero state in common with the Worker. |

The frontend is backend-agnostic: it only ever calls same-origin relative
paths (`/api/...`, `/media/...`). Switching backends changes nothing in
`public/` except cache-bust versions.

## 2. Why a proxy exists at all (load-bearing)

`a.4cdn.org` sends `Access-Control-Allow-Origin: https://boards.4chan.org`
only, and `i.4cdn.org` media is similarly restricted. From any other origin
(localhost, LAN IP, `*.workers.dev`, GitHub Pages) the browser cannot call
4chan directly. The proxy makes all upstream traffic same-origin. This is
also why **GitHub Pages alone cannot host this app** — static hosting without
the proxy yields a blank grid.

## 3. Route contract (must hold on both backends)

| Route | Behaviour |
| :--- | :--- |
| `/` | `302` → `/4chan/pol` |
| `/4chan/:board` | Serve `index.html`; board slug stays in the URL. Board codes: `[a-z0-9]+`, lowercased. |
| `/api/4chan/:board/catalog.json` | Proxy `https://a.4cdn.org/:board/catalog.json` |
| `/api/4chan/:board/threads.json` | Proxy `https://a.4cdn.org/:board/threads.json` |
| `/api/4chan/:board/thread/:no.json` | Proxy `https://a.4cdn.org/:board/thread/:no.json` (server-ready; modal UI still preview-only) |
| `/media/4chan/:board/:file` | Stream `https://i.4cdn.org/:board/:file`; forward `Range`; status/headers passthrough incl. `206` |
| everything else | Static file from `public/`; unknown path → `404` JSON on Node, assets `404` on Worker |

Validation is identical on both: board `/^[a-z0-9]+$/i`, thread `/^\d+$/`,
media file `/^\d+\.[a-z0-9]+$/i`. This keeps the Worker from being an open
proxy to arbitrary hosts. Upstream hostnames (`a.4cdn.org`, `i.4cdn.org`)
are hardcoded — never taken from request input.

## 4. Caching & upstream etiquette

4chan API rules: ≤ ~1 upstream request/second, poll ≥ ~10s. Both backends
respect this differently:

**Node (`server.js`)** — in-process `Map`, 10s TTL per resource,
`If-Modified-Since` revalidation (304 refreshes `fetchedAt`), a global
promise-chain throttle enforcing ≥1s between upstream calls, and
stale-on-error (cached body served on transport failure or non-2xx).

**Worker (`worker.js`)** — Workers are stateless across isolates, so there
is no global throttle and no shared memory. The Cache API
(`caches.default`, keyed by the full request URL) is the equivalent:
responses stored with `s-maxage=10` (edge), `If-Modified-Since` forwarded
upstream when revalidating and `Last-Modified` retained, stale-on-error
falls back to the cached copy. Per-colo caching plus the client's own
60s/5m poll cadence keeps upstream load well inside the rules. Expect
`X-Cache: HIT|MISS|STALE` parity headers on API responses.

**Decision:** no KV/D1 for v1. Cache API is sufficient; revisit only if
cross-colo consistency ever matters.

## 5. Media proxy

Full-size images/video must load same-origin (see §2); card thumbnails
hotlink `t.4cdn.org` and are untouched. Media is **streamed**, never
buffered: `Range` is forwarded so WebM/MP4 seeking returns `206`, and
`Content-Type/Length/Range`, `Accept-Ranges`, `ETag`, `Last-Modified`
pass through. Long videos must not be cut by idle timeouts.

Node history worth remembering: the first media proxy used `fetch`/undici,
which negotiated HTTP/2 with `i.4cdn.org`. Aborting a stream (close modal,
seek) reset the h2 stream and undici surfaced it as an *uncaught*
`ECONNRESET`/`terminated` error that killed the process. Node now uses
`node:https` (HTTP/1.1) with explicit abort teardown, plus a process-level
`uncaughtException` guard. The Worker has no long-lived process to kill —
an aborted client just cancels the subrequest stream.

## 6. Frontend notes

- Vue 3 via CDN, no bundler, no `npm install` needed for the frontend itself.
- Cache busting is manual: bump `?v=N` in `public/index.html` for
  `style.css` and `app.js` together on any frontend change. Node serves
  statics `no-store`; the Worker assets binding serves its own cache
  headers — the `?v=` bump is what guarantees freshness on both.
- Poll modes: high **60s**, medium **5m**, off. Board lives in the URL;
  prefs/history live in per-browser `localStorage`
  (`cm:prefs:v1`, `cm:history:v1`). No backend state, no accounts.
- Identity fields (`id`, `country`, flags, tripcode) are never rendered —
  deliberate, documented in README.

## 7. Cloudflare deployment

```toml
name = "masonrychan"
main = "worker.js"
compatibility_date = "2024-11-01"

[assets]
directory = "./public"
binding = "ASSETS"
run_worker_first = ["/api/*", "/media/*", "/"]
```

- `run_worker_first` ensures `/api/*`, `/media/*`, `/`, `/index.html` and
  `/4chan/*` hit the Worker; all other paths (e.g. `style.css`, `app.js`)
  fall through to the assets binding.
  - **Verified gotcha (2026-12-12):** the assets binding 307-redirects
    `/index.html` → `/` and extensionless board paths (`/4chan/pol`) → `/`
    (`html_handling`, default `auto`). Following those in the browser loses
    the board slug. `worker.js` intercepts `/4chan/:board` and `/index.html`
    and serves the shell body in place (`serveShell` follows the binding's
    redirect internally, returns `200`). Do not "simplify" this back to a
    bare `env.ASSETS.fetch()` without re-testing the slug.
- Deploy: `wrangler deploy` (pinned to the `r1ch4rd@gmail.com` account —
  see header). Dev: `wrangler dev`.
- Free tier is sufficient: 100k Worker requests/day; media is
  stream-through subrequests, not metered by GB. No KV/D1/secrets/domain.

### Pre-deploy checklist

1. `wrangler whoami` shows `r1ch4rd@gmail.com` / account
   `be20bd1c779b9eb5ea7127d80081c2d5`. **Stop if it shows any other account.**
2. `node --check server.js && node --check public/app.js`
3. Parity suite (§8) green against `wrangler dev`, then again against the
   deployed `*.workers.dev` URL.
4. Commit before deploy (rollback snapshot), deploy, verify, push.

## 8. Parity suite (Node ↔ Worker)

Run against `http://localhost:8789` (Node) and the Worker URL:

```bash
curl -s -o /dev/null -w '%{http_code}\n' $BASE/4chan/pol                 # 200, masonrychan title
curl -s -o /dev/null -w '%{http_code}\n' $BASE/api/4chan/pol/threads.json  # 200 JSON
curl -s -D- -o/dev/null $BASE/api/4chan/pol/catalog.json | grep -i x-cache # MISS then HIT
curl -s -o /dev/null -w '%{http_code}\n' -H 'Range: bytes=0-1023' \
  $BASE/media/4chan/pol/<tim>.webm                                       # 206
curl -s $BASE/app.js | grep 'Poll: High'                                  # 60s / Med 5m
# abort a media stream mid-flight, then confirm the backend still answers 200
```

Any mismatch is a migration bug to fix in `worker.js` — not a doc tweak.

### 8a. Known live blocker: `a.4cdn.org` 403s Worker egress (2026-12-12)

Live `https://masonrychan.r1ch4rd.workers.dev` parity (version
`9177f915`): shell `200`, media proxy `200`, but **all** JSON boards
(`pol/g/biz/v/a` catalog + threads) return `{"error":"upstream_403"}`.
`wrangler dev` (local runtime, home-IP egress) passes the same requests
with `200`, and direct `curl` from this Mac gets `200` for any UA
(including empty). A deployed browser-UA variant also got `403`, so this
is **not** a UA-string problem — 4chan's Cloudflare is rejecting
Cloudflare-Worker egress (IP/TLS fingerprint) on `a.4cdn.org`.
`i.4cdn.org` media is **not** blocked.

| Option | What | Trade-off |
| :--- | :--- | :--- |
| **A (recommended interim)** | Worker serves shell+media; frontend API base points at the Mac Node proxy behind the quick tunnel | Works today; Mac + tunnel must stay up; URL churns on tunnel restart |
| B | Self-host JSON fetch on a non-Cloudflare host (VPS/HF/etc.), Worker proxies to it | Always-on; new host to run/secure |
| C | Keep probing CF fetch tweaks (headers/colo) | Low odds; evidence says egress-blocked, not header-blocked |

Decision pending from owner. Node `server.js` on `:8789` + tunnel remain
the working JSON path until one is picked. Do not mark Phase 2 complete
until live API parity (§8) passes.

## 9. Migration log

- **2026-12-12 — Phase 2 started.** Architecture approved: single Worker +
  Static Assets on the `r1ch4rd` account (explicitly *not* any client
  account). `worker.js` + `wrangler.toml` added; frontend untouched.
  Open items: confirm `a.4cdn.org` accepts Worker egress, confirm the
  `/4chan/:board` assets fallback mechanism, deploy + parity-verify.
- **2026-12-12 — Local parity green (`wrangler dev` :8790).** Upstream
  `a.4cdn.org` accepts Worker-runtime fetches; API `X-Cache MISS→HIT`
  (Cache API, `s-maxage=10`); media `Range → 206` and abort-survival match
  Node. Assets `html_handling` 307 gotcha found and fixed in `serveShell`
  (see §7).
- **2026-12-12 — Deployed to r1ch4rd account** (`masonrychan.r1ch4rd.workers.dev`,
  versions `a6852c31` → UA test `e71df288` → reverted `9177f915`).
  Live shell/media `200`; live JSON `403` on all boards (see §8a).
  Browser-UA variant did not help — egress fingerprint block, not UA.
  Awaiting owner decision on Option A/B/C before calling Phase 2 done.
- **Node-era crashes (context):** media proxy `fetch`→`node:https`
  (`4cac435`); JSON proxy `fetch`→`node:https` + process guard
  (`f40899b`); poll cadence 12s/30s→60s/5m (`69543eb`). Full history in
  `git log` and README "Decisions worth remembering".

## 10. Non-goals / future

- webOS TV packaging (Phase 3 in ROADMAP.md) will consume this same API
  contract — from the LAN Node server or this Worker. It hosts no backend
  of its own.
- Full-thread modal fetch, exact Δreplies velocity, posting: feature
  backlog in ROADMAP.md Phase 4. None of these change the proxy contract.
