'use strict';
/**
 * masonrychan frontend — Vue 3 (CDN, no build step).
 *
 * Ported from anychan_ultra_dense_masonry_catalog_redesign.html:
 *  - same 34px telemetry bar, icon sorts, density toggle, thread drawer (preview-only)
 *  - fake CATALOG_DATA / SVG thumbs / simulate-poll REPLACED with live data:
 *      catalog.json via /api proxy  -> cards + stats (created/bumped windows, totals, peak velocity)
 *      threads.json polled (60s high / 5m med) -> diff; catalog refetched only on change
 *  - board popover: mockup's 5 boards, wired to real /4chan/{board} routes
 *  - top-left button: present, drawer intentionally unbuilt (future Favorites)
 *
 * Assumptions (per schema): fields are OMITTED when absent (never null).
 * Only renders: no, sub, com (sanitized), tim/ext/fsize (media), replies, images,
 * time, last_modified, sticky, closed, bumplimit, last_replies[]. No id/country/flags/trip.
 */
const { createApp, ref, reactive, computed, onMounted, onUnmounted, h } = Vue;

const BOARDS = [
  { code: 'pol', name: 'Politically Incorrect' },
  { code: 'g',   name: 'Technology' },
  { code: 'biz', name: 'Business & Finance' },
  { code: 'v',   name: 'Video Games' },
  { code: 'a',   name: 'Anime & Manga' },
];
const WINMAP = { '15m': 900, '30m': 1800, '1h': 3600 };
const POLL_MODES = [
  { id: 'high', label: 'Poll: High (60s)', secs: 60, cls: 'poll-high' },
  { id: 'med',  label: 'Poll: Med (5m)',   secs: 300, cls: 'poll-med' },
  { id: 'off',  label: 'Poll: Off',        secs: 0,  cls: 'poll-off' },
];
const PREFS_KEY = 'cm:prefs:v1';
const HISTORY_KEY = 'cm:history:v1';
const HISTORY_CAP = 300;

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}
function savePrefs(p) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (e) {}
}
function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function saveHistory(h) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(h.slice(0, HISTORY_CAP))); } catch (e) {}
}

const MAX_ROLLUP_BOARDS = 4;
function parseBoardSlug(slug) {
  const parts = String(slug || '').toLowerCase().split('+').map(s => s.replace(/[^a-z0-9]/g, '')).filter(Boolean);
  const unique = [];
  for (const b of parts) {
    if (!unique.includes(b)) unique.push(b);
    if (unique.length >= MAX_ROLLUP_BOARDS) break;
  }
  return unique.length ? unique : ['pol'];
}
function boardsFromPath() {
  const m = location.pathname.match(/^\/4chan\/([a-z0-9+]+)/i);
  return parseBoardSlug(m ? m[1] : 'pol');
}
function fmtAge(unixSec, now) {
  const diff = Math.max(1, now - unixSec);
  if (diff < 60) return diff + 's';
  if (diff < 3600) return Math.floor(diff / 60) + 'm';
  const hrs = Math.floor(diff / 3600), mins = Math.floor((diff % 3600) / 60);
  return mins > 0 ? hrs + 'h' + mins + 'm' : hrs + 'h';
}
function fmtBytes(b) {
  if (!b) return '';
  return b >= 1048576 ? (b / 1048576).toFixed(1) + 'M' : Math.round(b / 1024) + 'K';
}
function fmtK(n) { return n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n); }

// --- com sanitizer: allowlist only (b, i, br, a.quotelink, span.greentext, p) ---
function sanitizeCom(htmlStr) {
  if (!htmlStr) return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = String(htmlStr);
  const walk = (node) => {
    [...node.childNodes].forEach((child) => {
      if (child.nodeType === 3) return; // text
      if (child.nodeType !== 1) { child.remove(); return; }
      const tag = child.tagName.toLowerCase();
      const cls = child.getAttribute('class') || '';
      const keep =
        (tag === 'b' || tag === 'i' || tag === 'em' || tag === 'strong' || tag === 'br') ||
        (tag === 'a' && cls.includes('quotelink')) ||
        (tag === 'span' && cls === 'greentext') ||
        tag === 'p';
      if (!keep) { walk(child); child.replaceWith(...child.childNodes); return; }
      // strip all attrs except quotelink href/class
      [...child.attributes].forEach((a) => {
        if (!(tag === 'a' && (a.name === 'class' || a.name === 'href'))) child.removeAttribute(a.name);
      });
      if (tag === 'a') {
        const href = child.getAttribute('href') || '';
        if (!/^#p\d+$/.test(href)) child.removeAttribute('href'); else child.setAttribute('class', 'quotelink');
      }
      if (tag === 'span') child.setAttribute('class', 'greentext');
      walk(child);
    });
  };
  walk(tpl.content);
  return tpl.innerHTML;
}
/** innerHTML binding helper (v-html equivalent with sanitized input) */
const SafeHtml = {
  props: ['html'],
  render() { return h('div', { innerHTML: sanitizeCom(this.html) }); },
};

function threadBoard(t, fallback) { return (t && t._board) || fallback || 'pol'; }
function thumbUrl(board, t) { const b = threadBoard(t, board); return t.tim ? `https://t.4cdn.org/${b}/${t.tim}s.jpg` : ''; }
function fullUrl(board, t) { const b = threadBoard(t, board); return t.tim ? `/media/4chan/${b}/${t.tim}${t.ext}` : ''; }
function threadUrl(board, t) { const b = threadBoard(t, board); return `https://boards.4chan.org/${b}/thread/${t.no}`; }
function isVideo(t) { return t.ext && ['.webm', '.mp4'].includes(String(t.ext).toLowerCase()); }
function headlineOf(t) {
  const html2text = (s) => {
    const tmp = document.createElement('div');
    tmp.innerHTML = String(s || '');
    return (tmp.textContent || '').trim();
  };
  if (t.sub) return html2text(t.sub);
  const txt = html2text(String(t.com || '').replace(/<br\s*\/?>/gi, ' '));
  return txt || `Thread #${t.no}`;
}

createApp({
  components: { SafeHtml },
  setup() {
    const boards = ref(boardsFromPath());
    const board = computed(() => boards.value[0] || 'pol');
    const boardSlug = computed(() => boards.value.join('+'));
    const isMultiBoard = computed(() => boards.value.length > 1);
    const boardObj = computed(() => {
      if (isMultiBoard.value) return { code: boardSlug.value, name: `${boards.value.length} boards` };
      return BOARDS.find(b => b.code === board.value) || { code: board.value, name: board.value };
    });
    const threads = ref([]);
    const now = ref(0);            // anchor = max last_modified (matches mockup semantics, live)
    const loading = ref(true);
    const error = ref('');
    const prefs = loadPrefs();
    const pollModeIdx = ref(Math.max(0, POLL_MODES.findIndex(m => m.id === prefs.pollMode)));
    const pollMode = computed(() => POLL_MODES[pollModeIdx.value]);
    const pollLeft = ref(POLL_MODES[0].secs);
    const boardCatalogs = {};      // b -> thread[]
    const boardStamps = {};        // b -> threads.json stamp

    const state = reactive({
      sort: prefs.sort || 'bump', timeWindow: null, searchQuery: '',
      density: prefs.density || 'ultra', searchOpen: false,
      showSeen: prefs.showSeen !== false,
      mutedTopics: Array.isArray(prefs.mutedTopics) ? prefs.mutedTopics.slice() : [],
    });
    const showBoards = ref(false);
    const showTopics = ref(false);
    const showHistory = ref(false);
    const classifications = reactive({}); // `${board}:${no}` -> { topic, conf, vibe }
    const classifyPending = ref(0);
    let bootEpoch = 0;
    const history = ref(loadHistory());
    const selected = ref(null);    // thread for drawer
    const gridTick = ref(0);
    function bumpGridTick() { gridTick.value += 1; }

    function persistPrefs() {
      savePrefs({
        pollMode: POLL_MODES[pollModeIdx.value].id,
        sort: state.sort,
        density: state.density,
        showSeen: state.showSeen,
        mutedTopics: state.mutedTopics,
      });
    }

    function recordHistory(t) {
      if (!t || !t.no) return;
      const b = threadBoard(t, board.value);
      const headline = headlineOf(t);
      history.value = [
        { no: t.no, board: b, headline, viewedAt: Date.now() },
        ...history.value.filter(h => !(h.no === t.no && h.board === b)),
      ].slice(0, HISTORY_CAP);
      saveHistory(history.value);
    }
    function setSort(s) { state.sort = s; persistPrefs(); }

    const stats = computed(() => {
      const n = now.value || Math.floor(Date.now() / 1000);
      const c = { m15: 0, m30: 0, h1: 0, newThr1h: 0, totalThreads: threads.value.length, totalPosts: 0, totalImgs: 0, peakRate: '0.0/m' };
      let peak = 0;
      for (const t of threads.value) {
        const bumpAge = n - (t.last_modified || 0);
        if (bumpAge <= 900) c.m15++;
        if (bumpAge <= 1800) c.m30++;
        if (bumpAge <= 3600) c.h1++;
        if (n - (t.time || 0) <= 3600) c.newThr1h++;
        c.totalPosts += t.replies || 0;
        c.totalImgs += t.images || 0;
        const v = velocity(t, n);
        if (v > peak) peak = v;
      }
      c.peakRate = peak.toFixed(1) + '/m';
      c.totalPostsTxt = fmtK(c.totalPosts);
      c.totalImgsTxt = fmtK(c.totalImgs);
      return c;
    });

    function velocity(t, at) {
      const ageMins = Math.max(1, ((at || now.value) - t.time) / 60);
      return +((t.replies || 0) / ageMins).toFixed(1);
    }

    // returns a NEW Set every access — fired whenever history changes so
    // Vue re-runs the computed filters below when a thread is viewed.
    const seenSet = computed(() => {
      void history.value.length; // touch to subscribe to changes
      void history.value[0]?.viewedAt; // newest marker so unshift alone invalidates
      return new Set(history.value.map(h => `${h.board}:${h.no}`));
    });

    function clsOf(t) { return t ? classifications[`${threadBoard(t, board.value)}:${t.no}`] || null : null; }

    const topicCounts = computed(() => {
      void gridTick.value;
      const counts = {};
      for (const t of threads.value) {
        const c = clsOf(t);
        if (c && c.topic) counts[c.topic] = (counts[c.topic] || 0) + 1;
      }
      // Also surface muted slugs even if count dropped to 0 on a board switch
      for (const m of state.mutedTopics) {
        if (!(m in counts)) counts[m] = 0;
      }
      return Object.entries(counts)
        .map(([slug, count]) => ({ slug, count, muted: state.mutedTopics.includes(slug) }))
        .sort((a, b) => b.count - a.count || a.slug.localeCompare(b.slug));
    });

    const filtered = computed(() => {
      void gridTick.value;
      const n = now.value || Math.floor(Date.now() / 1000);
      const win = state.timeWindow ? WINMAP[state.timeWindow] : null;
      const q = state.searchQuery.trim().toLowerCase();
      let list = threads.value.filter(t => {
        const tb = threadBoard(t, board.value);
        if (!state.showSeen && seenSet.value.has(`${tb}:${t.no}`)) return false;
        const c = classifications[`${tb}:${t.no}`];
        if (c && state.mutedTopics.length && state.mutedTopics.includes(c.topic)) return false;
        if (win && (n - t.last_modified) > win) return false;
        if (q && !(`${tb} ${t.no} ${t.sub || ''} ${t.com || ''}`.toLowerCase().includes(q))) return false;
        return true;
      });
      list = list.slice().sort((a, b) => {
        if (state.sort === 'bump') {
          if (a.sticky && !b.sticky) return -1;
          if (!a.sticky && b.sticky) return 1;
          return b.last_modified - a.last_modified;
        }
        if (state.sort === 'velocity') return velocity(b, n) - velocity(a, n);
        if (state.sort === 'replies') return b.replies - a.replies;
        if (state.sort === 'images') return b.images - a.images;
        if (state.sort === 'newest') return b.time - a.time;
        return 0;
      });
      return list;
    });
    const filterActive = computed(() => !!(state.timeWindow || state.searchQuery.trim() || !state.showSeen || state.mutedTopics.length));
    function isSeen(t) { return seenSet.value.has(`${threadBoard(t, board.value)}:${t.no}`); }

    async function fetchJson(url) {
      const r = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(url + ' -> ' + r.status);
      return r.json();
    }

    function rebuildThreads() {
      const flat = [];
      for (const b of boards.value) {
        const list = boardCatalogs[b];
        if (list) for (const t of list) flat.push(t);
      }
      threads.value = flat;
      now.value = flat.reduce((mx, t) => Math.max(mx, t.last_modified || 0), 0) || Math.floor(Date.now() / 1000);
      if (selected.value) {
        const sb = threadBoard(selected.value, board.value);
        selected.value = flat.find(t => t.no === selected.value.no && threadBoard(t, board.value) === sb) || selected.value;
      }
    }

    async function loadBoardCatalog(b) {
      const pages = await fetchJson(`/api/4chan/${b}/catalog.json`);
      const list = [];
      for (const pg of pages) {
        for (const t of pg.threads || []) {
          t._board = b;
          list.push(t);
        }
      }
      boardCatalogs[b] = list;
    }

    function threadsStamp(pages) {
      const s = [];
      for (const pg of pages) for (const t of pg.threads || []) s.push(`${t.no}:${t.last_modified}:${t.replies}`);
      return s.join(',');
    }

    async function loadBoardClassifications(b, epoch) {
      let loops = 0;
      while (epoch === bootEpoch && loops < 15) {
        loops++;
        let res;
        try {
          res = await fetchJson(`/api/4chan/${b}/classify.json`);
        } catch (e) { break; }
        if (epoch !== bootEpoch) break;
        const map = res && res.classified;
        if (map && typeof map === 'object') {
          for (const [no, entry] of Object.entries(map)) {
            classifications[`${b}:${no}`] = entry;
          }
          bumpGridTick();
        }
        const pend = Number(res && res.pending) || 0;
        classifyPending.value = pend;
        if (pend <= 0 || !res.batchDone) break;
      }
    }

    async function pollOnce() {
      const epoch = bootEpoch;
      const active = boards.value.slice();
      const errs = [];
      const refreshed = [];
      await Promise.all(active.map(async (b) => {
        try {
          const pages = await fetchJson(`/api/4chan/${b}/threads.json`);
          const stamp = threadsStamp(pages);
          if (stamp !== boardStamps[b]) {
            boardStamps[b] = stamp;
            await loadBoardCatalog(b);
            refreshed.push(b);
          }
        } catch (e) { errs.push(`/${b}/: ${e.message}`); }
      }));
      if (refreshed.length) {
        rebuildThreads();
        for (const b of refreshed) void loadBoardClassifications(b, epoch);
      }
      error.value = errs.length ? 'poll failed: ' + errs.join('; ') : '';
    }

    let tickTimer = null;
    function startPolling() {
      stopPolling();
      if (!pollMode.value.secs) { pollLeft.value = 0; return; }
      pollLeft.value = pollMode.value.secs;
      tickTimer = setInterval(async () => {
        if (!pollMode.value.secs) return;
        pollLeft.value -= 1;
        if (pollLeft.value <= 0) { pollLeft.value = pollMode.value.secs; await pollOnce(); }
      }, 1000);
    }
    function stopPolling() { if (tickTimer) clearInterval(tickTimer); tickTimer = null; }
    function cyclePollMode() {
      pollModeIdx.value = (pollModeIdx.value + 1) % POLL_MODES.length;
      persistPrefs();
      startPolling();
    }

    async function boot() {
      const epoch = ++bootEpoch;
      stopPolling();
      loading.value = true; error.value = '';
      selected.value = null; showBoards.value = false; showTopics.value = false; showHistory.value = false;
      state.timeWindow = null; state.searchQuery = ''; state.searchOpen = false;
      classifyPending.value = 0;
      const canonical = `/4chan/${boardSlug.value}`;
      if (location.pathname !== canonical) history.replaceState({}, '', canonical);
      for (const k of Object.keys(boardCatalogs)) delete boardCatalogs[k];
      for (const k of Object.keys(boardStamps)) delete boardStamps[k];
      const active = boards.value.slice();
      const errs = [];
      await Promise.all(active.map(async (b) => {
        try {
          const tp = await fetchJson(`/api/4chan/${b}/threads.json`).catch(() => []);
          boardStamps[b] = Array.isArray(tp) ? threadsStamp(tp) : '';
          await loadBoardCatalog(b);
        } catch (e) { errs.push(`/${b}/: ${e.message}`); }
      }));
      rebuildThreads();
      error.value = errs.length ? errs.join('; ') : '';
      loading.value = false;
      startPolling();
      for (const b of active) void loadBoardClassifications(b, epoch);
    }

    function switchBoard(code) {
      const next = parseBoardSlug(code);
      const nextSlug = next.join('+');
      if (nextSlug === boardSlug.value) { showBoards.value = false; return; }
      history.pushState({}, '', `/4chan/${nextSlug}`);
      boards.value = next;
      boot();
    }
    function onPopState() {
      const next = boardsFromPath();
      if (next.join('+') !== boardSlug.value) {
        boards.value = next;
        boot();
      }
    }
    function toggleWindow(w) { state.timeWindow = state.timeWindow === w ? null : w; }
    function toggleSearch() {
      state.searchOpen = !state.searchOpen;
      if (state.searchOpen) setTimeout(() => document.getElementById('searchInput')?.focus(), 30);
    }
    function clearSearch() { state.searchQuery = ''; }
    function toggleSeen() { state.showSeen = !state.showSeen; persistPrefs(); }
    function toggleMuteTopic(slug) {
      const idx = state.mutedTopics.indexOf(slug);
      if (idx >= 0) state.mutedTopics.splice(idx, 1);
      else state.mutedTopics.push(slug);
      persistPrefs();
    }
    function clearMutedTopics() { state.mutedTopics = []; persistPrefs(); }
    function resetFilters() { state.timeWindow = null; state.searchQuery = ''; state.showSeen = true; state.mutedTopics = []; persistPrefs(); }
    function setSort(s) { state.sort = s; persistPrefs(); }
    function toggleDensity() { state.density = state.density === 'ultra' ? 'hyper' : 'ultra'; persistPrefs(); }
    function openThread(t) {
      selected.value = t;
      recordHistory(t);
      // nudge reactivity for the grid filter path when Hide Seen is active
      bumpGridTick();
      setTimeout(() => { const el = document.getElementById('sheetScroll'); if (el) el.scrollTop = 0; }, 0);
    }
    function closeThread() { selected.value = null; }
    const selectedIdx = computed(() => {
      if (!selected.value) return -1;
      const sb = threadBoard(selected.value, board.value);
      return filtered.value.findIndex(t => t.no === selected.value.no && threadBoard(t, board.value) === sb);
    });
    const hasPrev = computed(() => selectedIdx.value > 0);
    const hasNext = computed(() => selectedIdx.value >= 0 && selectedIdx.value < filtered.value.length - 1);
    function stepThread(delta) {
      const idx = selectedIdx.value + delta;
      if (idx >= 0 && idx < filtered.value.length) openThread(filtered.value[idx]);
    }
    // --- touch gestures on the thread modal (custom, no Hammer) ----------
    // Swipe down -> close, swipe left -> next, swipe right -> prev.
    // Horizontal swipes work anywhere in the modal (incl. over media).
    // Down-swipe only fires at the top of the scroll area, so normal
    // scrolling/tapping/video controls are untouched. No visual changes.
    const touchStart = ref(null);
    function onModalTouchStart(e) {
      if (!e.touches || e.touches.length !== 1) { touchStart.value = null; return; }
      const t = e.touches[0];
      touchStart.value = { x: t.clientX, y: t.clientY, time: Date.now() };
    }
    function onModalTouchEnd(e) {
      const s = touchStart.value;
      touchStart.value = null;
      if (!s || !selected.value) return;
      const end = (e.changedTouches && e.changedTouches[0]) || null;
      if (!end) return;
      const dx = end.clientX - s.x;
      const dy = end.clientY - s.y;
      const adx = Math.abs(dx), ady = Math.abs(dy);
      const dt = Date.now() - s.time;
      // Ignore control taps/drags: header buttons, links, video controls.
      const target = e.target;
      if (target && target.closest && target.closest('button, a, video, input, textarea, select')) return;
      // Horizontal: prev/next anywhere (dominant axis, decisive swipe).
      if (adx >= 60 && adx >= ady * 1.6 && dt <= 800) {
        if (dx < 0) stepThread(1); else stepThread(-1);
        return;
      }
      // Vertical down: close only when already at the top (scrollTop ~0)
      // and moving decisively downward — otherwise it's just scrolling.
      if (dy >= 70 && ady >= adx * 1.6 && dt <= 800) {
        const scroller = document.getElementById('sheetScroll');
        if (scroller && scroller.scrollTop <= 4) closeThread();
      }
    }
    function onModalTouchCancel() { touchStart.value = null; }
    function toggleHistory() { showHistory.value = !showHistory.value; }
    function isHot(t) { return velocity(t) >= 3.2; }
    function vel(t) { return velocity(t); }
    function age(t) { return fmtAge(t.time, now.value); }
    function bumpAge(t) { return fmtAge(t.last_modified, now.value); }
    function replyAge(r) { return fmtAge(r.time, now.value); }

    function onKey(e) {
      const input = document.getElementById('searchInput');
      const typing = document.activeElement === input;
      if (e.key === 'Escape') { closeThread(); showBoards.value = false; showTopics.value = false; showHistory.value = false; }
      else if (selected.value && !typing && e.key === 'ArrowLeft') { e.preventDefault(); stepThread(-1); }
      else if (selected.value && !typing && e.key === 'ArrowRight') { e.preventDefault(); stepThread(1); }
      else if (e.key === '/' && !typing) { e.preventDefault(); if (!state.searchOpen) toggleSearch(); }
      else if ((e.key === 'b' || e.key === 'B') && !typing) { e.preventDefault(); toggleHistory(); }
    }
    function onDocClick() {
      showBoards.value = false;
      showTopics.value = false;
    }
    function onPopClick(e) { e.stopPropagation(); }
    function openHistory(h) {
      const live = threads.value.find(t => t.no === h.no && threadBoard(t, board.value) === h.board);
      if (live) { showHistory.value = false; openThread(live); }
      else {
        // cross-board hop: keep history but switch board, thread may 404
        showHistory.value = false;
        if (!boards.value.includes(h.board)) switchBoard(h.board);
      }
    }
    function clearHistory() { history.value = []; saveHistory([]); }
    function historyAgo(h) { return fmtAge(Math.floor(h.viewedAt / 1000), now.value || Math.floor(Date.now() / 1000)); }

    onMounted(() => {
      boot();
      document.addEventListener('keydown', onKey);
      document.addEventListener('click', onDocClick);
      window.addEventListener('popstate', onPopState);
    });
    onUnmounted(() => {
      stopPolling();
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onDocClick);
      window.removeEventListener('popstate', onPopState);
    });

    return {
      board, boards, boardSlug, isMultiBoard, boardObj, BOARDS, threads, now, loading, error, pollMode, pollLeft, stats,
      state, filtered, filterActive, showBoards, showTopics, topicCounts, classifyPending, clsOf, selected,
      fmtBytes, threadBoard: (t) => threadBoard(t, board.value),
      thumbUrl: (t) => thumbUrl(board.value, t), fullUrl: (t) => fullUrl(board.value, t),
      threadUrl: (t) => threadUrl(board.value, t),
      isVideo, isHot, vel, age, bumpAge, replyAge,
      switchBoard, toggleWindow, toggleSearch, clearSearch, resetFilters,
      setSort, toggleDensity, openThread, closeThread, cyclePollMode, toggleSeen, isSeen,
      toggleMuteTopic, clearMutedTopics,
      hasPrev, hasNext, stepThread, headlineOf,
      onModalTouchStart, onModalTouchEnd, onModalTouchCancel,
      showHistory, history, toggleHistory, openHistory, clearHistory, historyAgo, onPopClick,
    };
  },
  template: `
  <div>
    <header class="topbar">
      <div class="zone">
        <button class="icon-btn" :class="{active: showHistory}" data-tip-left="Viewed History [B]" aria-label="Viewed History" @click.stop="toggleHistory">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
        </button>
        <div style="position:relative">
          <button class="board-pill" @click.stop="showBoards = !showBoards">
            <span class="live-dot" style="width:6px;height:6px;border-radius:50%;background:#34d399;display:inline-block"></span>
            <span class="board-code font-mono-num">/{{ boardObj.code }}/</span>
            <span class="board-title">{{ boardObj.name }}</span>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#9ca3af" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
          </button>
          <div v-if="showBoards" class="popover" @click.stop>
            <div class="popover-head font-mono-num"><span>Switch Board</span><span>a.4cdn.org</span></div>
            <button v-for="b in BOARDS" :key="b.code" class="board-opt" :class="{cur: !isMultiBoard && b.code===board}" @click="switchBoard(b.code)">
              <span><span class="font-mono-num" :style="{fontWeight:700, color: (!isMultiBoard && b.code===board) ? '#34d399' : '#9ca3af'}">/{{b.code}}/</span> {{b.name}}</span>
            </button>
          </div>
        </div>
        <div class="poll-pill font-mono-num">threads.json <b>{{ pollMode.secs ? pollLeft + 's' : 'OFF' }}</b></div>
      </div>

      <div class="zone telemetry font-mono-num" style="flex:1;justify-content:center">
        <div class="win-group" title="Filter threads active within time window">
          <span class="text-gray-500 win-lab" style="color:#6b7280">NEW</span>
          <button class="window-pill" :class="{on: state.timeWindow==='15m'}" @click="toggleWindow('15m')">15m:<span class="v15">+{{stats.m15}}</span></button>
          <span class="sep">·</span>
          <button class="window-pill" :class="{on: state.timeWindow==='30m'}" @click="toggleWindow('30m')">30m:<span class="v30">+{{stats.m30}}</span></button>
          <span class="sep">·</span>
          <button class="window-pill" :class="{on: state.timeWindow==='1h'}" @click="toggleWindow('1h')">1h:<span class="v1h">+{{stats.h1}}</span></button>
        </div>
        <div class="op1h">OP/1h: <strong>+{{stats.newThr1h}}</strong></div>
        <span class="sep" style="display:none">|</span>
        <div class="totals"><span><strong>{{stats.totalThreads}}</strong> thr</span><span><strong>{{stats.totalPostsTxt}}</strong> pst</span><span><strong>{{stats.totalImgsTxt}}</strong> img</span></div>
        <button class="peak-btn font-mono-num" title="Jump to highest velocity thread" @click="setSort('velocity')"><span>▲</span><strong>{{stats.peakRate}}</strong></button>
      </div>

      <div class="zone">
        <div class="search-wrap" :class="{open: state.searchOpen}">
          <input id="searchInput" type="text" placeholder="Filter..." v-model="state.searchQuery" />
          <button class="clear-btn" @click="clearSearch">✕</button>
        </div>
        <button class="icon-btn" data-tip="Search [/]" aria-label="Search" @click="toggleSearch">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        </button>
        <div class="vdiv"></div>
        <button class="icon-btn sort-btn" :class="{active: state.sort==='bump'}" data-tip="Bump Order" @click="setSort('bump')" aria-label="Sort by Bump Order">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 11 12 6 7 11"/><polyline points="17 18 12 13 7 18"/></svg>
        </button>
        <button class="icon-btn sort-btn" :class="{active: state.sort==='velocity'}" data-tip="Hot Velocity" @click="setSort('velocity')" aria-label="Sort by Velocity">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg>
        </button>
        <button class="icon-btn sort-btn" :class="{active: state.sort==='replies'}" data-tip="Top Replies" @click="setSort('replies')" aria-label="Sort by Replies">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        </button>
        <button class="icon-btn sort-btn" :class="{active: state.sort==='images'}" data-tip="Top Images" @click="setSort('images')" aria-label="Sort by Images">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>
        </button>
        <button class="icon-btn sort-btn" :class="{active: state.sort==='newest'}" data-tip="Newest OP" @click="setSort('newest')" aria-label="Sort by Newest">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 15"/></svg>
        </button>
        <div class="vdiv"></div>
        <button class="icon-btn" :class="{active: state.density==='hyper'}" :data-tip="state.density==='hyper' ? 'Ultra-Dense Grid' : 'Hyper-Dense Grid'" @click="toggleDensity()" aria-label="Toggle Grid Density">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="4" height="4"/><rect x="10" y="3" width="4" height="4"/><rect x="17" y="3" width="4" height="4"/><rect x="3" y="10" width="4" height="4"/><rect x="10" y="10" width="4" height="4"/><rect x="17" y="10" width="4" height="4"/><rect x="3" y="17" width="4" height="4"/><rect x="10" y="17" width="4" height="4"/><rect x="17" y="17" width="4" height="4"/></svg>
        </button>
        <div style="position:relative">
          <button class="icon-btn topic-toggle" :class="{active: showTopics, off: state.mutedTopics.length > 0}" :data-tip="state.mutedTopics.length ? 'Topics (' + state.mutedTopics.length + ' muted)' : 'Mute Topics'" aria-label="Mute Topics" @click.stop="showTopics = !showTopics; showBoards = false">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>
          </button>
          <div v-if="showTopics" class="popover topics-pop" @click.stop>
            <div class="popover-head font-mono-num">
              <span>Mute Topics</span>
              <span>{{ classifyPending ? 'tagging…' : 'jev-1.14' }}</span>
            </div>
            <div v-if="!topicCounts.length" class="empty-note" style="padding:6px 8px">classifying…</div>
            <button v-for="tc in topicCounts" :key="tc.slug" class="board-opt" :class="{muted: tc.muted}" @click="toggleMuteTopic(tc.slug)">
              <span class="font-mono-num">{{ tc.slug }}</span>
              <span class="font-mono-num" style="color:#6b7280">{{ tc.muted ? 'muted' : tc.count }}</span>
            </button>
            <div v-if="state.mutedTopics.length" class="drawer-foot" style="padding:4px 8px">
              <button class="reset-btn" @click="clearMutedTopics">Unmute all</button>
            </div>
          </div>
        </div>
        <button class="icon-btn seen-toggle" :class="{off: !state.showSeen}" :data-tip="state.showSeen ? 'Hide Seen' : 'Show Seen'" :aria-label="state.showSeen ? 'Hide Seen' : 'Show Seen'" @click="toggleSeen()">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/><line v-if="!state.showSeen" x1="4" y1="4" x2="20" y2="20" stroke-width="2.5"/></svg>
        </button>
        <button class="icon-btn" :class="pollMode.cls" :data-tip="pollMode.label" aria-label="Cycle polling interval" @click="cyclePollMode">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
        </button>
      </div>
    </header>

    <div v-if="filterActive" class="filter-strip font-mono-num">
      <div><span class="lab">FILTER:</span>
        <span class="filter-chip">{{ [state.timeWindow ? 'Active ≤ '+state.timeWindow : '', state.searchQuery.trim() ? '"' + state.searchQuery.trim() + '"' : '', !state.showSeen ? 'Hide Seen' : '', state.mutedTopics.length ? 'Muted: ' + state.mutedTopics.join(', ') : ''].filter(Boolean).join(' + ') }}</span>
        <span class="filter-count">Showing {{filtered.length}} / {{threads.length}} threads</span>
      </div>
      <button class="reset-btn" @click="resetFilters">Reset</button>
    </div>

    <div v-if="loading" class="status-bar">loading /{{boardObj.code}}/ catalog…</div>
    <div v-else-if="error && !threads.length" class="status-bar err">{{error}}</div>

    <main :class="['masonry-grid', state.density==='hyper' ? 'density-hyper' : 'density-ultra']">
      <article v-for="t in filtered" :key="(t._board || board) + ':' + t.no"
        class="masonry-item" :class="{'hot-thread': isHot(t), 'sticky-thread': !!t.sticky}"
        @click="openThread(t)">
        <div class="card-top font-mono-num">
          <div class="l">
            <span v-if="t.sticky" title="Sticky">📌</span>
            <span v-if="t.closed" title="Closed">🔒</span>
            <span v-if="t.bumplimit" class="flag-max" title="Bump Limit">MAX</span>
            <span v-if="isMultiBoard" class="card-board">/{{t._board}}/</span>
            <span class="thread-no">#{{t.no}}</span>
          </div>
          <div class="r">
            <span title="OP Age">op:{{age(t)}}</span>
            <span class="bump-age" title="Last Bump">↻{{bumpAge(t)}}</span>
          </div>
        </div>

        <div v-if="t.tim && t.ext && !t.filedeleted" class="thumb-wrap" :style="{aspectRatio: (t.tn_w||250)+' / '+(t.tn_h||160)}">
          <img :src="thumbUrl(t)" loading="lazy" alt="" referrerpolicy="no-referrer" />
          <div v-if="isVideo(t)" class="play-badge"><i>▶</i></div>
          <div class="thumb-meta font-mono-num">
            <span :class="isVideo(t) ? 'ext-vid' : 'ext-img'">{{ String(t.ext).replace('.','').toUpperCase() }}</span>
            <span class="fs">{{ fmtBytes(t.fsize) }}</span>
          </div>
        </div>
        <div v-else-if="t.tim && t.filedeleted" class="thumb-fallback" :style="{height:'56px'}">file deleted</div>

        <div class="card-body">
          <h3 v-if="t.sub" class="subject">{{ headlineOf(t) }}</h3>
          <safe-html v-if="t.com" :html="t.com" class="op-snippet card-op"></safe-html>
        </div>

        <div class="card-foot font-mono-num">
          <div class="l">
            <span><span class="lab">R:</span>{{t.replies}}</span>
            <span><span class="lab">I:</span>{{t.images}}</span>
            <span v-if="clsOf(t)" class="card-topic" :title="clsOf(t).vibe ? clsOf(t).vibe + ' (' + clsOf(t).conf + ')' : ''">{{clsOf(t).topic}}</span>
          </div>
          <span class="v" :class="{hot: isHot(t)}">{{vel(t)}}/m</span>
        </div>
      </article>
    </main>
    <div v-if="!loading && !filtered.length && !error" class="status-bar">no threads match</div>
    <div v-else-if="error" class="status-bar err">{{error}} (showing last good catalog)</div>

    <div v-if="showHistory" class="drawer-backdrop" @click="showHistory = false">
      <aside class="left-drawer" @click.stop>
        <div class="drawer-head font-mono-num">
          <span>VIEWED HISTORY</span>
          <span style="color:#6b7280">{{history.length}}/300</span>
        </div>
        <div class="drawer-list">
          <div v-if="!history.length" class="empty-note">Nothing viewed yet — open a thread and it lands here.</div>
          <button v-for="h in history" :key="h.board + ':' + h.no" class="hist-row" @click="openHistory(h)">
            <span class="hist-no font-mono-num">/{{h.board}}/#{{h.no}}</span>
            <span class="hist-head">{{h.headline}}</span>
            <span class="hist-when font-mono-num">{{historyAgo(h)}} ago</span>
          </button>
        </div>
        <div class="drawer-foot">
          <button class="reset-btn" @click="clearHistory">Clear history</button>
        </div>
      </aside>
    </div>

    <div v-if="selected" class="backdrop" @click="closeThread">
      <div class="thread-modal" @click.stop @touchstart.passive="onModalTouchStart" @touchend="onModalTouchEnd" @touchcancel="onModalTouchCancel">
        <div class="sheet-head font-mono-num">
          <div class="l">
            <span class="bcode">/{{threadBoard(selected)}}/</span>
            <span style="color:#d1d5db">#{{selected.no}}</span>
            <span class="meta-dim">· {{age(selected)}} ago · R:<strong>{{selected.replies}}</strong> · I:<strong>{{selected.images}}</strong></span>
            <span class="vel-badge">{{vel(selected)}}/m</span>
          </div>
          <div class="r">
            <button class="nav-btn" :disabled="!hasPrev" @click="stepThread(-1)" title="Previous thread [←]">‹ Prev</button>
            <button class="nav-btn" :disabled="!hasNext" @click="stepThread(1)" title="Next thread [→]">Next ›</button>
            <a class="orig-btn" :href="threadUrl(selected)" target="_blank" rel="noopener noreferrer" title="Open original thread on 4chan">4chan ↗</a>
            <button class="icon-btn" @click="closeThread" aria-label="Close">✕</button>
          </div>
        </div>
        <div id="sheetScroll" class="sheet-scroll">
          <div v-if="selected.tim && selected.ext && !selected.filedeleted" class="op-media-stage">
            <video v-if="isVideo(selected)" :key="selected.tim" :src="fullUrl(selected)" controls autoplay muted loop playsinline></video>
            <img v-else :key="selected.tim" :src="fullUrl(selected)" alt="" />
            <div class="op-media-chip font-mono-num">
              <span>{{ selected.filename || selected.tim }}{{ selected.ext }} · {{ fmtBytes(selected.fsize) }}</span>
              <a :href="fullUrl(selected)" target="_blank" rel="noopener noreferrer">Open file ↗</a>
            </div>
          </div>
          <div class="headline-strip">
            <h2>{{ headlineOf(selected) }}</h2>
            <span class="scroll-cue font-mono-num">↓ scroll ({{selected.replies}} replies)</span>
          </div>
          <div class="sheet-discussion">
            <div class="op-box">
              <div class="op-meta font-mono-num">
                <span>OP #{{selected.no}} · Created {{age(selected)}} ago</span>
                <span>R: <strong>{{selected.replies}}</strong> · I: <strong>{{selected.images}}</strong></span>
              </div>
              <safe-html :html="selected.com || ''" class="op-text"></safe-html>
            </div>
            <div>
              <div class="section-lab font-mono-num">catalog.json → last_replies[] ({{selected.last_replies ? selected.last_replies.length : 0}} sampled)</div>
              <template v-if="selected.last_replies && selected.last_replies.length">
                <div v-for="r in selected.last_replies" :key="r.no" class="reply-box" style="margin-top:6px">
                  <div class="reply-head font-mono-num"><span class="no">No.{{r.no}}</span><span>{{replyAge(r)}} ago</span></div>
                  <safe-html :html="r.com || ''" class="reply-text"></safe-html>
                </div>
              </template>
              <div v-else class="empty-note">No preview replies cached in catalog.json — fetch thread/{{selected.no}}.json for full {{selected.replies}} replies.</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>`
}).mount('#app');
