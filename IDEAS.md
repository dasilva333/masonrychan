# Feature Ideas & Architecture Specs — masonrychan

> Scratchpad & engineering specs for three major upcoming features. Each needs
> ad-hoc testing and tuning before integration into `worker.js` / `public/`.
>
> Related docs: [ARCHITECTURE.md](ARCHITECTURE.md) · [ROADMAP.md](ROADMAP.md)

---

## Idea 1 — Topic Classifier & Mute Filters (`/pol/` & friends)

**Goal:** Tag each catalog thread with a clean topic category so noisy themes
(e.g., Ukraine war generals `/uhg/`, `/chug/`) can be muted out of the grid
with one click.

### Proposed Taxonomy (8 buckets + fallback)

| Slug | Label | Examples |
| :--- | :--- | :--- |
| `ukraine-war` | Russia / Ukraine Conflict | `/uhg/`, `/chug/`, frontline updates, Day N generals |
| `geopolitics-mideast` | Middle East & Geopolitics | Regional conflicts, diplomacy, maps, foreign power threads |
| `econ-markets-work` | Economy, Markets & Work | Stock charts, inflation, supply/demand, NEET vs. wages |
| `crime-incidents` | Crime, Justice & Incidents | Shootings, arrests, court cases, police/border incidents |
| `culture-media-figures` | Culture War, Figures & Media | Podcasts, streamers, public figures, internet drama |
| `demographics-ideology` | Demographics, Identity & Ideology | Immigration, race/national identity, political factions |
| `tech-futurism` | Tech, Longevity & Futurism | AI, singularity, life extension, speculative science |
| `meta-shitposts` | Board Meta, Shitposts & Bait | Welcome stickies, reaction-meme bait, off-topic |
| `other` | Unclassified / Other | Confidence-floor fallback — never silently drop threads |

### Two-Tier Classification Pipeline

1. **0 ms Deterministic Fast-Path (Regex/Keywords)**
   - Catches obvious generals before spending any inference call:
     - `/uhg/|/chug/|ukraine|kyiv|putin|zelensky/i` → `ukraine-war`
     - `sticky === 1` → `meta-shitposts`
2. **`jev-1.14` System-1 Classifier (OpenCode Go)**
   - Verified pattern in [`webos-music-radar/app/backend/recognition/system_one.js`](../webos-music-radar/app/backend/recognition/system_one.js):
     - **Endpoint:** `POST https://opencode.ai/inference/go/systemone/v1/systemone`
     - **Model:** `jev-1.14` (free on OpenCode Go)
     - **Auth:** `Authorization: Bearer <OPENCODE_API_KEY>`
     - **Body:** `{ model: 'jev-1.14', state, questions }` using `type: 'choice'`
       with `criteria` for each category slug + a confidence floor (e.g. `0.30`
       → below floor maps to `other`).
   - **Required `state` fields:**
     - `sub` (subject)
     - `filename + ext` (critical — news slugs/dates often live here when
       `sub` and `com` are empty, e.g. `240714-Thomas-Matthew-Crooks-...jpg`)
     - `com` (HTML-stripped OP comment, truncated ~400 chars)

### Caching & UI

- **Cache by `{board}:{no}` in Cloudflare KV:** OP `sub`, `com`, and
  `filename` never change after creation. A board refresh only classifies
  **brand-new** threads (a handful per minute), never re-running all 200.
- **UI:** Minimal mute/filter chips (e.g. in a compact popover or filter strip);
  muted slugs persisted in `localStorage` alongside `cm:prefs:v1`.

### Ad-Hoc Testing Needed Before Integration

- Sample 50 live `/pol/` OPs into `jev-1.14` with `sub + filename + com` and
  tune `criteria` descriptions + confidence floor so meme-template threads
  aren't misclassified by joke titles.

---

## Idea 2 — AI Lens (Modal Research Presets)

**Goal:** An ultra-clean segmented strip inside the thread modal (`AI LENS`)
for on-demand context lookup — decoding "if you know, you know" slang,
fact-checking cropped screenshots, or summarizing 200-reply threads.

### Presets

| Pill | Purpose | Web Search? | Context Fed In |
| :--- | :--- | :--- | :--- |
| **✦ Explain / Lore** | Decode board jargon, faces, filenames, and current-week news hook | Yes | `sub`, `com`, `filename`, `last_replies[]`, `board`, current date |
| **✓ Fact Checker** | Verify cropped tweets/headlines, find original source/date, flag edits | Yes | Same + OP image (when filename is generic like `IMG_9192.jpg`) |
| **🔎 Source Hunter** | Track down original tweet, study, news article, or full video clip | Yes | `filename`, `sub`, `com`, OP image |
| **⚡ Thread Pulse** | Summarize reply camps + surface sources/links dropped in comments | No | Full `a.4cdn.org/{board}/thread/{no}.json` (already proxied in `worker.js`) |

### Upstream Wire Spec (Verified in `airi_dasilva333`)

From [`airi_dasilva333/packages/stage-ui/src/stores/llm.ts`](file:///Users/richardpinedo/Projects.nosync/airi/airi_dasilva333/packages/stage-ui/src/stores/llm.ts#L517-L585):

- **Endpoint:** `POST https://opencode.ai/zen/go/v1/messages` (Anthropic Messages format)
- **Headers:**
  - `x-api-key: <OPENCODE_API_KEY>` (stored via `wrangler secret put`)
  - `anthropic-version: 2023-06-01`
  - `x-opencode-session: masonrychan-<id>`
  - `Content-Type: application/json`
- **Body:**
  ```json
  {
    "model": "deepseek-v4.1-flash",
    "max_tokens": 64000,
    "messages": [{ "role": "user", "content": "..." }],
    "tools": [{ "type": "web_search_20260209", "name": "web_search" }]
  }
  ```
  - `max_tokens` is **strictly required** by this endpoint (omitting it returns HTTP `400`).
- **Response parsing:**
  - Read `data.content[]`: take `type === 'text'` blocks (skipping pre-search
    preamble via `textBlocks.slice(1)` when multi-hop) and extract citations
    from `type === 'web_search_tool_result'` blocks (`item.title`, `item.url`).

### Caching & UI

- **Cache:** `{board}:{no}:{preset}` in Cloudflare KV (long TTL for Explain /
  Fact Checker / Source Hunter; short TTL ~3m or manual `Refetch` button for
  Thread Pulse).
- **UI:** Single compact segmented pill strip below OP actions; clicking a
  pill expands an inline collapsible result card above `↓ SCROLL FOR DISCUSSION & REPLIES`.

### Ad-Hoc Testing Needed Before Integration

- Verify whether `https://opencode.ai/zen/go/v1/messages` with
  `deepseek-v4.1-flash` accepts Anthropic image blocks (or needs
  `deepseek-v4-flash-vision-exp` / OCR pre-pass) for `IMG_9192.jpg` screenshots.
- Tune prompt + structured output format (Status / Source & Context / Key
  Fact Check / Verdict) so answers stay scannable on mobile.

---

## Idea 3 — Multi-Board Rollup via URL Hacking (`/4chan/pol+x+t+g`)

**Goal:** Combine up to **4 boards** into one unified masonry stream simply by
joining board codes with `+` in the URL:

```
https://masonrychan.r1ch4rd.workers.dev/4chan/pol+x
https://masonrychan.r1ch4rd.workers.dev/4chan/pol+x+t+g
```

### URL & Route Contract

- **Slug format:** `/4chan/:boards` where `:boards` matches
  `^[a-z0-9]+(\+[a-z0-9]+){0,3}$` (case-insensitive, deduplicated, **hard cap
  of 4 boards** to bound upstream fan-out).
- **Routing updates needed:**
  - `worker.js` SPA shell check: `/^\/4chan\/[a-z0-9+]+\/?$/i`
  - `server.js` SPA fallback: same regex
  - `public/app.js` `boardFromPath()`: parse `+`-delimited array, dedupe,
    slice to max 4, default `['pol']`.

### Data & Frontend Changes

1. **Parallel fetch:** On boot/poll, fetch `/api/4chan/{b}/threads.json` and
   `/api/4chan/{b}/catalog.json` in parallel for each active board `b` (up to 4).
   Each board still hits its own 10s edge-cached API route.
2. **Thread board tagging (`t._board`):**
   - Tag every thread with `t._board = b` on ingest.
   - Vue `v-for :key` **must** change from `t.no` to `t._board + ':' + t.no`
     (thread IDs are per-board and can collide across boards).
   - `thumbUrl(t)`, `fullUrl(t)`, `threadUrl(t)`, `recordHistory(t)`, and
     `seenSet` must all use `t._board` instead of a single global `board.value`.
3. **Subtle board badge in rollup mode:**
   - When `boards.length > 1`, show a small `/{t._board}/` tag in each card's
     `card-top` and modal `sheet-head` so you can tell `/pol/`, `/x/`, `/t/`,
     and `/g/` apart.
4. **Telemetry & Sorting:**
   - `stats` aggregates across all loaded threads automatically.
   - `bump`, `newest`, `replies`, `images` merge naturally; note that high-traffic
     boards like `/pol/` will dominate pure `velocity` or `15m` windows over
     slower boards like `/x/` or `/t/`. Optional future polish: per-board quick
     toggle chips in the filter strip.
5. **Board Pill:**
   - Display `/pol+x+t+g/` in the top-left pill; popover can allow checking up
     to 4 boards (or clicking one to jump to single-board mode).

### Ad-Hoc Testing Needed Before Integration

- Test `server.js` cold-cache load with 4 boards (its 1 req/s upstream throttle
  serializes 4 cold catalog fetches to ~4s; `worker.js` runs them in parallel).
- Verify swipe prev/next, Viewed History cross-board jumps, and Hide Seen
  all key cleanly off `${t._board}:${t.no}` in multi-board mode.
