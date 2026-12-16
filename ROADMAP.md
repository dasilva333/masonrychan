# Roadmap — masonrychan

> **Name: `masonrychan`** ✅ decided and published to
> [github.com/dasilva333/masonrychan](https://github.com/dasilva333/masonrychan).
> Fixed on the `-chan` suffix (the whole family of imageboards).
>
> **Naming rule:** name after the invariant, not the surface/board/slang.
> Masonry grid is the keystone design that survives every surface (desktop,
> phone, TV) — and `masonrychan` carries the Freemasons double-meaning
> `/pol/` will appreciate. `couchchan`/`tvchan` name a device, `polchan`
> names one board, `basedchan`/`kekchan` name a meme of the moment —
> all of those can change; the masonry wall won't. GitHub repo renames are
> also free/redirected, so this pick is reversible.
>
> Runner-ups considered: couchchan · chanwall · gridchan · densechan ·
> basedchan · kekchan · polchan · boardchan · tvchan · reactchan.

## Where we are (v0.1, published)

- Zero-dep Node server (`server.js`) + Vue 3 CDN frontend (`public/`), no build.
- Live masonry catalog (`/4chan/{board}`), telemetry bar, thread modal,
  Viewed History (300 cap), Show/Hide Seen, persisted prefs.
- **Backend is load-bearing:** it proxies `a.4cdn.org` JSON (CORS only
  allows `boards.4chan.org`) and `i.4cdn.org` media (same-origin +
  Range/seeking). The frontend alone cannot talk to 4chan from any other
  origin — this is why GitHub Pages *by itself* will not work (see Phase 2).

## Phase 1 — Name & publish (immediate)

- [x] Pick the name: **masonrychan** — invariant (masonry grid) over surface
      (`couchchan`) or board (`polchan`); Freemason double-meaning on /pol/.
- [x] Create the GitHub repo under that name; add remote; push `main`.
      → https://github.com/dasilva333/masonrychan
- [x] Rename `README.md` title + `package.json` name to match (local folder
      stays `4chan-masonry/` for now; rename anytime, GitHub is unaffected).
- [ ] No GitHub Pages yet — repo is code hosting only until Phase 2 lands.
      (GitHub Pages alone cannot work: there is no backend to proxy CORS
      from, see Phase 2.)

## Phase 2 — Cloudflare backend (unlocks real hosting) ✅ DONE 2026-12-12

Goal: replace the Node proxy with a Cloudflare Worker so the static
frontend can live anywhere (GitHub Pages, Cloudflare Pages, anywhere).

- [x] Single Worker + Static Assets (`worker.js` + `wrangler.toml`) on the
      **r1ch4rd** account — https://masonrychan.r1ch4rd.workers.dev
      (full contract + parity suite: `ARCHITECTURE.md`).
- [x] Worker routes mirroring `server.js`:
  - `GET /api/4chan/:board/catalog.json` · `threads.json` · `thread/:no.json`
  - `GET /media/4chan/:board/:file` (Range passthrough for video)
  - Edge cache TTL ~10s + `If-Modified-Since` revalidation; per-colo Cache
    API absorbs cross-user traffic (no global throttle possible stateless).
- [x] Frontend unchanged — same-origin paths work on both backends; no
      `API_BASE` indirection needed with the single-deploy shape.
- [x] Live parity verified: shell, API (MISS→HIT), media Range 206/abort.
      (First live deploy hit an `a.4cdn.org` 403 on JSON; Option C probes
      fixed it — see ARCHITECTURE.md §8a. Options A/B retired.)
- Node `server.js` retained as local/LAN dev fallback only.

## Phase 3 — webOS TV app ("webos-chan", future variant)

Packaged webOS app reusing this frontend; talks to the LAN proxy
(same pattern as Music Radar) or the Cloudflare backend.

Interaction model (the whole point):

- **Yellow focus ring** on the first post at launch; D-pad moves it.
- **Spatial navigation** across the masonry grid — geometry-based nearest
  neighbour (CSS columns are column-major; plain tab order won't cut it).
- **OK** opens the focused thread modal.
- **Up/Down** scrolls the modal/page; **Back** returns to the grid
  (preserving grid scroll + focus position).
- Left/Right at grid edges wraps or hits the header controls; header
  reachable by scrolling up / dedicated key.

Constraints (webOS 5 / Chrome 79 — see repo `AGENTS.md`):

- No `inset`, no flexbox `gap`, no `aspect-ratio`, no `:has()`, no
  `100dvh`, no JS newer than Chrome 79 in shipped code.
- Test on the LG CX hardware early; desktop-Chrome-clean ≠ TV-clean.
- Package as `.ipk`; `handlesRelaunch: false` + explicit
  `webOSRelaunch` listener per repo rules. (Name for this variant:
  `webos-chan` is free as a *package/repo* name even though the main app is
  `masonrychan`, and the webOS package would talk to the LAN Node proxy or
  the Phase 2 Worker — it does **not** host its own backend.)

## Phase 4 — Feature backlog

*(Detailed engineering specs for the top three upcoming features live in
[IDEAS.md](IDEAS.md).)*

- [ ] **Topic classifier & mute filters** (`jev-1.14` System-1 + fast rules) — see [IDEAS.md](IDEAS.md#idea-1--topic-classifier--mute-filters-pol--friends).
- [ ] **AI Lens modal presets** (`deepseek-v4.1-flash` + `web_search_20260209`) — Explain, Fact Checker, Source Hunter, Thread Pulse — see [IDEAS.md](IDEAS.md#idea-2--ai-lens-modal-research-presets).
- [ ] **Multi-board URL rollup** (`/4chan/pol+x+t+g`, max 4 boards) — see [IDEAS.md](IDEAS.md#idea-3--multi-board-rollup-via-url-hacking-4chanpolxtg).
- [ ] Full-thread fetch in modal (`thread/:no.json` already proxied
      server-side; modal currently shows catalog preview only).
- [ ] Exact post velocity — `Δreplies` diffing across `threads.json`
      polls for true "posts in last 15m/30m/1h" (bar is bumped-counts today).
- [ ] Posting / replying (read-only so far; needs captcha handling on 4chan side).
- [ ] Favorites/Saved drawer — the top-left button's original destiny;
      Viewed History currently lives there.
- [ ] Board list from `boards.json` instead of the hardcoded 5-board pill.
- [ ] History/prefs sync across devices (today: per-browser localStorage).
- [ ] Named Cloudflare tunnel + custom domain to retire the quick tunnel.
