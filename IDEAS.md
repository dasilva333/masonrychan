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

### Validated `/pol/` Taxonomy (8 topics + 5 vibes, tested on 201 live threads)

Empirically tuned with `jev-1.14` (201/201 OK in ~6.9s, `p50 ~173ms`,
0 disagreements with regex fast-path). A generic `politics-gov` bucket was
tested and intentionally dropped — it acted as a tautological catch-all on
`/pol/`, whereas removing it scattered those threads cleanly into their
specific topics:

| Slug | Label | Share (201-thread test) | Examples |
| :--- | :--- | ---: | :--- |
| `demographics-religion` | Demographics, Race & Religion | 28.9% | Race, ethnicity, immigration, theology, identity debates |
| `meta-shitposts` | Board Meta, Shitposts & Bait | 16.9% | Stickies, vague 1-liner bait, reaction memes |
| `culture-media-figures` | Culture, Figures & Elections | 15.9% | `/ptg/` Trump general, elections, podcasts, influencers, media |
| `crime-incidents` | Crime, Justice & Incidents | 13.9% | Shootings, arrests, trials, police/border incidents |
| `geopolitics-foreign` | Geopolitics & Foreign Policy | 7.0% | Middle East (`/pig/`), China/Taiwan, Congress/military policy |
| `econ-markets-work` | Economy, Markets & Work | 7.0% | Stocks, inflation, housing, jobs, NEETs, taxes |
| `tech-science` | Tech, Health & Science | 7.0% | AI, science, medicine, longevity, space, computing |
| `ukraine-war` | Russia / Ukraine Conflict | 3.5% | `/uhg/`, `/chug/`, frontlines, Kyiv, Moscow |
| `other` | Unclassified / Other | *(floor)* | Confidence `< 0.30` fallback — never silently drop threads |

**Second head (`vibe`, evaluated in the same single `jev-1.14` call):**
`rant-doom` (31.3%) · `shitpost-bait` (22.9%) · `news-report` (19.9%) ·
`debate-question` (12.9%) · `conspiracy-schizo` (12.9%). Framing `vibe` by
post function kept news-sharing threads out of `rant-doom`.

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
       for both `topic` and `vibe` heads + a `0.30` confidence floor on
       `topic` (below floor maps to `other`).
   - **Required `state` fields:**
     - `[BOARD]` (e.g. `/pol/`)
     - `[SUBJECT]` (`sub`)
     - `[FILENAME]` (`filename + ext` — critical when `sub`/`com` are sparse)
     - `[OP]` (HTML-stripped `com`, truncated ~500 chars)
     - `[SAMPLE_REPLIES]` (first 3 `last_replies[]` stripped, ~160 chars each)

### Caching & UI

- **Cache by `{board}:{no}` in Cloudflare KV:** OP `sub`, `com`, and
  `filename` never change after creation. When `replies >= 2` (or
  `topicConf >= 0.50`), lock permanently; if cached at `0–1` replies with
  `< 0.50` confidence, allow one re-classification once `replies >= 2`.
- **UI:** Minimal mute/filter chips (e.g. in a compact popover or filter strip)
  + optional `vibe` badge; muted slugs persisted in `localStorage` (`cm:prefs:v1`).

### Validated `/x/`, `/t/`, `/g/` Taxonomies (452 live threads, 100% OK)

Tested on the remaining rollup boards (`p50 ~173–199 ms`, `< 0.30` fallback
rate ~0.7%–3.3%):

- **`/x/` (151 threads):** `occult-esoteric` (36.4%) · `religion-theology`
  (18.5%) · `conspiracy-psyops` (15.9%) · `schizo-meta` (9.9%) ·
  `cryptids-creepy` (7.9%) · `aliens-ufos` (7.9%) · `health-fringe` (3.3%)
- **`/t/` (150 threads):** `movies-tv` (31.3%) · `nsfw-onlyfans` (30.0%) ·
  `books-courses` (12.0%) · `torrent-tech` (11.3%) · `games-roms` (7.3%) ·
  `music-audio` (6.0%) · `software-apps` (2.0%)
- **`/g/` (151 threads):** `ai-ml-diffusion` (25.8%) · `meta-shitposts`
  (25.2%) · `tech-industry-news` (13.2%) · `linux-os-infra` (9.9%) ·
  `hardware-devices` (9.9%) · `programming-dev` (7.9%) · `security-privacy`
  (7.9%)

**Production rate-limit finding (2026-12-15):** firing ~450 requests back-to-back
at concurrency 6 tripped OpenCode Go **HTTP 429** after ~165 requests. At
concurrency 2 with 180 ms spacing + exponential 429 backoff, all 452 threads
completed cleanly. The Worker **must** enforce a small cold-miss concurrency
cap + KV caching so `/4chan/pol+x+t+g` cold loads never burst into 429s.

---

## Idea 2 — AI Lens (Modal Research Presets)

**Goal:** An ultra-clean segmented strip inside the thread modal (`AI LENS`)
for on-demand context lookup — decoding "if you know, you know" slang,
fact-checking cropped screenshots, or summarizing 200-reply threads.

### Presets (MVP = 2, Backlog = 3)

**Phase 1 MVP (build & tune first):**

| Pill | Purpose | Web Search? | Context Fed In |
| :--- | :--- | :--- | :--- |
| **✦ Explain / Lore** | Decode board jargon, cryptic 1-word titles (`"Apologize"`), faces/filenames, and current-week news hook | Yes (`web_search_20260209`) | `sub`, `com`, `filename + ext`, `last_replies[]` (top 3–5), `board`, current date |
| **✓ Fact Checker** | Verify cropped tweets/Truths, `"BREAKING"` headlines, charts, and ragebait screenshots; find primary source/date and flag edits/satire | Yes (`web_search_20260209`) | Same + OP image (critical when filename is generic like `IMG_9192.jpg`) |

**Phase 2 Backlog (document & add once MVP is solid):**

| Pill | Purpose | Web Search? | Context Fed In |
| :--- | :--- | :--- | :--- |
| **⚡ Thread Pulse** | Summarize main reply camps (`60% bait, 25% ...`), best counter-arguments, and links dropped in 200+ reply threads | No | Full `a.4cdn.org/{board}/thread/{no}.json` (already proxied in `worker.js`) |
| **⚖ Steelman / Both Sides** | Strip slurs/shitposting to lay out the strongest real-world argument for and against OP's thesis | Optional | `sub`, `com`, `filename`, top replies |
| **🔎 Source Hunter** | Track down the original tweet, news article, study, or full video clip behind uncredited media | Yes | OP image + `filename + ext`, `sub`, `com` |

### Upstream Wire Spec (Verified in Experiment B3 — $0 OpenRouter, 2.5s–9.4s)

- **Important finding (2026-12-15):** OpenCode Go's `/zen/go/v1/messages`
  ignores Anthropic's server-side `type: 'web_search_20260209'` tool
  (0/3 runs executed search). However, standard Anthropic **`tool_use` +
  `tool_result`** works reliably on OpenCode Go, and **`deepseek-v4.1-flash-fast`**
  with `thinking: { type: 'disabled' }` is both **multimodal** and fast.
- **Winning Architecture (Experiment B3):** Bounded **max 5-step agentic loop**
  between OpenCode Go (`deepseek-v4.1-flash-fast`) and **`mcp.exa.ai`**
  (`web_search_exa`, zero API key):
  - **LLM Endpoint:** `POST https://opencode.ai/zen/go/v1/messages`
  - **Model:** `deepseek-v4.1-flash-fast` with `"thinking": { "type": "disabled" }`
  - **Headers:** `x-api-key: <OPENCODE_API_KEY>`, `anthropic-version: 2023-06-01`, `x-opencode-session`, `Content-Type: application/json`
  - **Tool:** Custom `web_search` (`input_schema: { query, num_results }`)
    executed via `POST https://mcp.exa.ai/mcp?tools=web_search_exa` (~250–560 ms/search).
  - **Measured benchmarks (all 3 passed in 17s total):**
    - `#547843572` (AfD): **9.4s** (3 steps, 4 searches) — caught Dec 8, 2026 Saxony-Anhalt vote + Elbit/Mohring context
    - `#547843942` (Crooks filename): **4.7s** (3 steps, 4 searches) — caught Dec 14, 2026 Judicial Watch 423-page release
    - `#547842426` (Trump `IMG_9192.jpg`): **2.5s** (2 steps, 2 searches) — read image + returned `Verified Real Post (With Context)` + Nov 30 Kudlow op-ed + CNBC poll
  - *(OpenRouter `openrouter:web_search` also works 3/3 in 7.7s–17.2s as an optional fallback, but OpenCode Go + Exa keeps LLM spend on the flat OpenCode Go plan.)*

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
