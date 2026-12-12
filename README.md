# masonrychan

Ultra-dense masonry catalog client for 4chan.

Port of the `anychan_ultra_dense_masonry_catalog_redesign.html` mockup into a
**standalone webapp** — zero-dependency Node server + Vue 3 frontend, no build
step. Deliberately kept off the Anychan/React/webpack stack: the design is a
purer, denser catalog than anything in that codebase, and a vanilla+Vue shell
carries cleanly to desktop, phone-web, and (later) a packaged TV app.

> **Status:** working local prototype, published at
> [github.com/dasilva333/masonrychan](https://github.com/dasilva333/masonrychan).
> Runs on this Mac, on your LAN phone, and — via a temporary Cloudflare
> quick tunnel — externally. Not deployed permanently yet (see ROADMAP.md);
> TV/webOS packaging is a later phase.
>
> [!IMPORTANT]
> **There IS a backend, and it's load-bearing.** The frontend cannot talk
> to 4chan directly from any non-`boards.4chan.org` origin: `a.4cdn.org`
> only CORS-allows `boards.4chan.org`, and `i.4cdn.org` media is similarly
> restricted. `server.js` proxies both same-origin. So this is **not**
> GitHub-Pages-ready as-is — Pages alone would give you a blank grid.
> Phase 2 in [ROADMAP.md](ROADMAP.md) replaces the Node proxy with a
> Cloudflare Worker, at which point static hosting (Pages/GitHub) works.

---

## What it does

A dense, always-visible telemetry bar over a variable-aspect masonry grid of
live board threads (`/pol/` first, then any board).

- **34px top bar, three zones**
  - *Left:* Viewed History toggle `[B]` · board pill (`/pol/ ▾` → quick
    switcher) · `threads.json` poll countdown.
  - *Center (telemetry):* rolling filtered counts — bumped threads in the
    last **15m / 30m / 1h** (click to filter, click again to clear), **OP/1h**
    (threads created in last hour), totals (`thr / pst / img`), and a rose
    **peak velocity** button (click sorts by velocity).
  - *Right (nameless icon buttons, hover-title only):* search `[/]` · sorts
    (bump · velocity · replies · images · newest) · density toggle
    (ultra ↔ hyper) · **Show Seen / Hide Seen** (eye) · poll cycler
    (green 12s → orange 30s → red Off).
- **Masonry grid** — CSS multi-column layout, 5px gaps, two densities
  (ultra up to 7 cols, hyper up to 9 cols), natural-aspect thumbnails from
  `t.4cdn.org`. Each card shows: `#no`, OP age, time-since-last-bump,
  `📌` sticky / `🔒` closed / `MAX` bump-limit markers, subject, clamped OP
  snippet (4 lines ultra / 3 hyper), `R:` replies, `I:` images, and
  replies-per-minute velocity (rose + top-border when hot, ≥ 3.2/m).
- **Thread modal** — near-fullscreen overlay (`96vw × 96vh`) replacing a
  narrow drawer. 34px header (`/board/ #no · age · R · I · vel/m`), **86vh
  media stage** (`object-fit: contain` — zero crop, scales to fill), headline
  strip with `↓ scroll` cue, full OP body, and `last_replies[]` preview
  below the fold. ‹ Prev / Next › buttons (also `[←]` / `[→]` keys) walk the
  filtered grid. `4chan ↗` opens the canonical thread on boards.4chan.org;
  `Open file ↗` opens the proxied full-size media.
- **Viewed History** — top-left icon (`[B]`) opens a left drawer of every
  thread you've opened: `/{board}/#no`, decoded headline (subject or first
  line), and viewed-ago time. **Newest first**, deduped on re-open,
  **capped at 300**, persisted in `localStorage`. Click an entry to jump
  back in (cross-board entries switch boards first). Footer has **Clear
  history**.
- **Show Seen / Hide Seen** — eye button acts on the Viewed History set:
  *Show* includes everything; *Hide* fully filters seen threads out of the
  grid the instant they're viewed (no dim state — gone until you toggle it
  back on) and they're skipped by Prev/Next. Saved to `localStorage`.

---

## Run it

Requires Node ≥ 18 (stdlib only — no `npm install` needed).

```bash
cd 4chan-masonry   # local folder name; GitHub repo is masonrychan
npm start            # or: node server.js
# open: http://localhost:8789/4chan/pol
```

| Env | Default | Purpose |
|---|---|---|
| `PORT` | `8789` | listen port |
| `HOST` | `0.0.0.0` | bind address (LAN/phone reachable by default) |

- `/` → `302` to `/4chan/pol`.
- Route slug stays in the URL: `/4chan/pol`, `/4chan/g`, `/4chan/biz`…
  The board popover offers **pol · g · biz · v · a** (real routes).
- LAN: `http://<lan-ip>:8789/4chan/pol` from your phone.
- External (temporary, no account): Cloudflare **quick tunnel**
  (`cloudflared tunnel --url http://localhost:8789`) gives a random
  `*.trycloudflare.com` URL while that process + this machine stay awake.
  No auth on it — treat the URL as a secret, don't share it.

---

## How it works

```
Browser (Vue 3, CDN) ──► zero-dep Node server ──► a.4cdn.org (JSON)
                        │                      └─► i.4cdn.org (media, proxied)
                        └─ localStorage: cm:prefs:v1 · cm:history:v1
```

### Server (`server.js`)
Stdlib `node:http` only — no Express, no deps.

- Static `public/` with `Cache-Control: no-store` (page bumps `?v=N`
  to bust stale bundles; both files bump together).
- **API proxy** `/api/4chan/:board/{catalog,threads}.json` and
  `.../thread/:no.json`: server-side cache (10s TTL), `If-Modified-Since`
  revalidation (304-friendly), global **1 req/s** upstream throttle
  (per 4chan API rules), stale-on-error fallback.
- **Media proxy** `/media/4chan/:board/:file` streams `i.4cdn.org` with
  `Range` passthrough (video seeking). Same-origin means `i.4cdn.org`'s
  `Access-Control-Allow-Origin: https://boards.4chan.org` restriction
  never breaks images/GIFs/video in the modal. Stream errors are guarded
  so a client abort can never crash the process.
- Binds `0.0.0.0:8789` by default.

### Frontend (`public/app.js`, `public/style.css`, `public/index.html`)
Vue 3 via CDN (`vue.global.prod.js`), **no build step**.

- **Data:** `catalog.json` → grid + stats; `threads.json` polled at the
  selected interval (12s high / 30s med / off). A
  `no:last_modified:replies` stamp diff gates catalog refetches — poll
  is cheap, catalog only reloads on change.
- **Stats:** bumped ≤15m/30m/1h via `last_modified`, OPs created ≤1h via
  `time`, totals from `replies`/`images` sums, peak = max replies/min.
  Velocity is `replies ÷ age-minutes`; "hot" at ≥ 3.2/m.
- **Media handling:** drawer renders `<video controls autoplay muted loop
  playsinline>` for `.webm`/`.mp4`, `<img>` otherwise, both via the
  same-origin media proxy. Card thumbnails hotlink `t.4cdn.org` directly.
- **Text safety:** `com` is sanitized through an allowlist
  (`b/i/em/strong/br`, `a.quotelink` with `#p\d+` hrefs only,
  `span.greentext`, `p`) — everything else unwraps to text. Subjects
  (HTML-escaped by the API, e.g. `What&#039;s…`) are entity-decoded via
  `headlineOf()` before render.
- **Persistence (`localStorage`)**
  - `cm:prefs:v1` — poll mode, sort, density, `showSeen`. Survives
    refresh (board lives in the URL; window/search filters are
    session-only by design).
  - `cm:history:v1` — viewed entries `{board, no, headline, viewedAt}`,
    newest-first, deduped, capped at 300.
- Optional/board-specific fields are **never rendered** (poster `id`,
  `country`, `board_flag`, `trip`) — by deliberate design choice.

---

## Files

```
4chan-masonry/                (local folder; repo: masonrychan)
├── server.js            zero-dep Node stdlib server (static + proxies)
├── package.json         { "start": "node server.js" }, no dependencies
├── README.md            this file
├── ROADMAP.md           name rationale + Cloudflare/webOS phases
└── public/
    ├── index.html       shell — Vue 3 CDN, fonts, ?v=N cache busting
    ├── app.js           telemetry bar, masonry, modal, history, seen filter
    └── style.css        design tokens + layout (ported from the mockup)
```

---

## Decisions worth remembering

- **Own codebase, not Anychan.** Anychan (850 npm packages, `yarn link`-ed
  companion repos, webpack/ts-node) broke instantly on Node 26
  (`assert { type:'json' }` removed) and would need gutting to fit this
  design. The clone at `../anychan/` is reference-only.
- **Zero-dep server over Express.** The server only serves statics and
  proxies two shapes of upstream URL; a framework buys nothing.
- **Vue 3 CDN, no build.** Reactivity without the webpack tax.
- **Same-origin media proxy.** `i.4cdn.org` only CORS-allows
  `boards.4chan.org`; proxying is what makes full-size media work on
  `localhost`, LAN, and the tunnel alike.
- **Density over readability** — clamped snippets, 5px masonry gaps,
  nameless filters, unlabelled stats. Greentext/quotelinks preserved;
  identity metadata (IDs, flags, countries, trips) intentionally omitted.
- **Hide Seen means gone.** No dim/grey state — filtered out entirely;
  recovered only by toggling Show Seen (or via Viewed History).

---

## Not yet / future

- [ ] **Full thread fetch** in the modal — `/api/4chan/:board/thread/:no.json`
      is wired server-side; the modal currently shows catalog preview only.
- [ ] **Exact post velocity** — true "posts in last 15m" needs `Δreplies`
      diffing across `threads.json` polls (bar stats are currently
      bumped-thread counts + preview samples).
- [ ] **Posting / replying** — read-only by design so far.
- [ ] **TV/webOS packaging** — later phase. The proxy pattern carries
      over (same as Music Radar); CSS will need a Chrome-79 pass
      (no `inset`, no flex `gap`, no modern units in shipped style).
      Remote/D-pad navigation in the masonry grid is unsolved anywhere.
- [ ] **Permanent hosting** — quick tunnels are throwaway; a named
      Cloudflare tunnel + domain comes when this graduates from prototype.
