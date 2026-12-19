// State, actions and the root of the page.
//
//   store (one object) --render--> components --call--> actions --change--> store
//
// Server data arrives through /api/state and the "changed" events; our own
// changes are shown at once (lib/optimistic.js) and dropped again if the server
// refuses them.

import { html, render, useEffect, useMemo, useReducer } from './vendor/htm-preact.js';
import { api, sendMutation } from './api.js';
import { backoffMs, createStore, mergeTimeline } from './lib/store.js';
import { applyMutations, newFolderIds } from './lib/optimistic.js';
import { canMoveFolder, cleanFolderName, placeFolder, descendantIds, folderPathLabel, ownFolderIds } from './lib/folders.js';
import {
  boardColumns, buildContext, canOpenHere, cleanTicketId, dropStageOrder, dueReminderIds, filterThreads, folderCounts, isSettled, metaOf,
  farSettle, groupThreads, listRows, machineCounts, projectBreakdown, projectCounts, priorityFor, remindAtMs, settleBy, settleWhere, settledToggleApplies, starredThreads, isStarred, sortDirection, sortThreads, t3Owned, topStageOrder, viewCounts,
} from './lib/threads.js';
import { whenLabel } from './lib/time.js';
import { QUADRANTS, quadrantPatch } from './lib/priority.js';
import { busyTyping } from './lib/typing.js';
import { watchTitlebarColour } from './lib/titlebar.js';
import { openOutside, watchOutsideLinks } from './lib/links.js';
import { noteError, watchScreenshotDrops } from './lib/bugReport.js';
import { refusalText } from './lib/refusal.js';
import * as stackOps from './lib/stack.js';
import { HASH_DEFAULTS, buildHash, parseHash, placeKey } from './lib/hash.js';
import { pruneIds, rangeBetween, stepColumn, stepId, toggleId } from './lib/selection.js';
import { PHONE_QUERY, hashThread, historyStep, isPhone, phoneFromSearch, phonePlaceKey } from './lib/phone.js';
import { AppCtx } from './components/context.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { Shell } from './components/Shell.js';
import { dnd } from './components/dnd.js';

// ---------- view state kept in this browser ----------

const UI_KEY = 't3board.ui.v1';
const THEME_KEY = 't3board.theme';
const THEMES = ['system', 'light', 'dark'];

const DEFAULT_UI = {
  view: { type: 'smart', id: 'open' },
  mode: 'list',
  groupBy: 'status',
  sort: 'activity',
  sortDir: null,
  // Sections in the list. "machine" shows nothing extra while there is one computer.
  listGroup: 'machine',
  collapsedGroups: {},
  showSettled: false,
  projectIds: [],
  railWidth: 260,
  panelWidth: 420,
  panelOpen: true,
  collapsedFolders: [],
  starredFolded: false,
  collapsedColumns: { 'status:done': true },
};

function readStored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStored(key, value) {
  try { localStorage.setItem(key, value); } catch { /* private mode: the page still works */ }
}

function loadUi() {
  try {
    const saved = JSON.parse(readStored(UI_KEY) || '{}');
    return { ...DEFAULT_UI, ...(saved && typeof saved === 'object' ? saved : {}) };
  } catch {
    return { ...DEFAULT_UI };
  }
}

function initialTheme() {
  const fromUrl = new URLSearchParams(window.location.search).get('theme');
  if (THEMES.includes(fromUrl)) return fromUrl;
  const saved = readStored(THEME_KEY);
  return THEMES.includes(saved) ? saved : 'system';
}

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  else delete root.dataset.theme;
}

const HASH_KEYS = ['view', 'mode', 'groupBy', 'sort', 'sortDir', 'listGroup', 'showSettled'];

function pick(source, keys) {
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
}

// A link with a hash says exactly what to show (what it leaves out is the default);
// a bare link shows what this browser had last.
function uiFromHash(hash) {
  if (String(hash).length < 2) return {};
  return pick({ ...HASH_DEFAULTS, ...parseHash(hash) }, HASH_KEYS);
}

const fromHash = parseHash(window.location.hash);
const startUi = { ...loadUi(), ...uiFromHash(window.location.hash) };
if (fromHash.threadId) startUi.panelOpen = true;

// ---------- the last data, kept in this browser ----------
// So a reload draws the page as it was at once (sidebar, counts, tags, NOW) instead of drawing defaults and then
// jumping when the server answers. Replaced by the server's answer within moments; dropped when the board is locked.
const LAST_STATE_KEY = 't3board.lastState';
const LAST_STATE_MAX_AGE = 3 * 24 * 3600 * 1000;

function readLastState() {
  try {
    const saved = JSON.parse(readStored(LAST_STATE_KEY) || 'null');
    const fresh = saved && Number.isFinite(saved.savedAt) && Date.now() - saved.savedAt < LAST_STATE_MAX_AGE;
    const shaped = fresh && saved.data && Array.isArray(saved.data.threads) && saved.data.board && typeof saved.data.board === 'object';
    return shaped ? saved.data : null;
  } catch {
    return null;
  }
}

let lastStateTimer = null;
let lastStateSavedAt = 0;
function keepLastState() {
  if (lastStateTimer) return;
  // At most every 30 seconds, and never during the first render.
  const wait = Math.max(2000, 30000 - (Date.now() - lastStateSavedAt));
  lastStateTimer = setTimeout(() => {
    lastStateTimer = null;
    const data = store.get().data;
    if (!data || !store.get().stateOk) return;
    lastStateSavedAt = Date.now();
    try { localStorage.setItem(LAST_STATE_KEY, JSON.stringify({ savedAt: lastStateSavedAt, data })); } catch { /* full or blocked: the page still works */ }
  }, wait);
}

// Right before a reload or closing the tab: save what is on screen now, so the next start shows the same statuses.
function saveLastStateNow() {
  clearTimeout(lastStateTimer);
  lastStateTimer = null;
  const s = store.get();
  if (!s.data || !s.stateOk) return;
  lastStateSavedAt = Date.now();
  try { localStorage.setItem(LAST_STATE_KEY, JSON.stringify({ savedAt: lastStateSavedAt, data: s.data })); } catch { /* full or blocked */ }
}
window.addEventListener('pagehide', saveLastStateNow);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveLastStateNow(); });

function forgetLastState() {
  try { localStorage.removeItem(LAST_STATE_KEY); } catch { /* blocked: nothing kept */ }
}

const lastState = readLastState();

const NARROW_PX = 1200;
function isNarrow() {
  return typeof window !== 'undefined' && window.innerWidth < NARROW_PX;
}

// The phone layout (lib/phone.js; theme.js already set `html.is-phone` before the first paint).
const phoneAtStart = isPhone(window.matchMedia.bind(window), window.location.search);

const store = createStore({
  // Where the owner is in the history of places visited: step `index` of `max` (see "back and forward").
  nav: { index: 0, max: 0 },
  data: lastState,
  serverBoard: lastState?.board ?? null,
  pending: [],
  conn: 'connecting',
  stateOk: true,
  loadError: null,
  lastOkAt: null,
  now: Date.now(),
  ui: startUi,
  theme: initialTheme(),
  query: fromHash.query ?? '',
  search: null,
  selectedId: fromHash.threadId ?? null,
  selection: fromHash.threadId ? [fromHash.threadId] : [],
  anchorId: fromHash.threadId ?? null,
  detail: null,
  popover: null,
  toasts: [],
  folderEdit: null,
  stageEdit: null,
  refreshing: false,
  // Ids being settled or unsettled right now (in T3 Code, or on the board for Claude Code chats).
  organizing: [],
  noteFocus: 0,
  // A narrow window (half a screen): a click does not open the session panel; Enter or Show details
  // opens it over the list (`peek`), and narrowing the window hides it again.
  narrow: isNarrow() || phoneAtStart,
  peek: false,
  // A phone (see "Phone layout"): its own shell, sheets and session page. Never saved: the device decides.
  phone: phoneAtStart,
  // On a phone: the More screen (the left bar, full screen) is open; select mode (a tap ticks a session).
  more: false,
  selecting: false,
  // Bumped whenever the selected session should be scrolled into view (a link counts).
  revealTick: fromHash.threadId ? 1 : 0,
});

// Values worked out during the last render, for actions that need them (list order, context).
let derived = { ctx: buildContext({}), orderedIds: [], columnIds: [], columns: [] };

function setUi(patch) {
  store.set((s) => ({ ui: { ...s.ui, ...patch } }));
  writeStored(UI_KEY, JSON.stringify(store.get().ui));
  syncHash();
}

// ---------- back and forward ----------
// Every place visited (a view, list or board) is a step in the browser's own history, so its Back and
// Forward (and ⌘[ / ⌘]) work, and so do the two arrows next to the name. Each step carries its number,
// which tells the arrows whether there is anywhere to go.

const NAV_MAX_KEY = 't3board.navMax';
let lastPlace = null;

function readNavMax(index) {
  try { return Math.max(index, Number(sessionStorage.getItem(NAV_MAX_KEY)) || 0); } catch { return index; }
}

function setNav(index, max) {
  try { sessionStorage.setItem(NAV_MAX_KEY, String(max)); } catch { /* no storage: the arrows still work in this page */ }
  store.set({ nav: { index, max } });
}

// The session in the address, and the place for Back and Forward. On a phone the session page is a place
// of its own (see "Phone layout"), so opening it is a step and Back closes it.
function hashThreadOf(s) {
  return hashThread({ phone: s.phone, pageOpen: panelVisible(s), panelOpen: s.ui.panelOpen, selectedId: s.selectedId });
}

function placeOf(s) {
  return s.phone ? phonePlaceKey(placeKey(s.ui), panelVisible(s), s.selectedId) : placeKey(s.ui);
}

// A step's history state: its number, and on a phone whether it is a session page.
function stepState(s, index) {
  return s.phone && panelVisible(s) ? { t3nav: index, t3panel: true } : { t3nav: index };
}

function initNav() {
  const index = Number.isInteger(window.history.state?.t3nav) ? window.history.state.t3nav : 0;
  // The step the page starts on gets its full address (a bare link shows what this browser had last,
  // and Back must be able to return to exactly that).
  const s = store.get();
  // A phone opened on a session's link (or reloaded on its page): the page shows, and Back closes it
  // instead of leaving the board. The step under it is the same address without the session.
  if (s.phone && fromHash.threadId) {
    store.set({ peek: true });
    const shown = store.get();
    const url = (threadId) => `${window.location.pathname}${window.location.search}${buildHash({ ...shown.ui, query: shown.query, threadId })}`;
    if (window.history.state?.t3panel) {
      window.history.replaceState({ t3nav: index, t3panel: true }, '', url(shown.selectedId));
      lastPlace = placeOf(shown);
      setNav(index, readNavMax(index));
      return;
    }
    window.history.replaceState({ t3nav: index }, '', url(null));
    window.history.pushState({ t3nav: index + 1, t3panel: true }, '', url(shown.selectedId));
    lastPlace = placeOf(shown);
    setNav(index + 1, index + 1);
    return;
  }
  const hash = buildHash({ ...s.ui, query: s.query, threadId: hashThreadOf(s) });
  window.history.replaceState(stepState(s, index), '', `${window.location.pathname}${window.location.search}${hash}`);
  lastPlace = placeOf(s);
  setNav(index, readNavMax(index));
}

function syncHash() {
  const s = store.get();
  const hash = buildHash({ ...s.ui, query: s.query, threadId: hashThreadOf(s) });
  const place = placeOf(s);
  const moved = historyStep(lastPlace, place) === 'push';
  const changed = lastPlace !== place;
  lastPlace = place;
  if (hash === window.location.hash && !moved && !changed) return;
  const url = `${window.location.pathname}${window.location.search}${hash}`;
  if (moved) {
    // A new place: a new step. Whatever was ahead of this step is gone, as in any browser.
    const index = s.nav.index + 1;
    window.history.pushState(stepState(s, index), '', url);
    setNav(index, index);
    return;
  }
  window.history.replaceState(stepState(s, s.nav.index), '', url);
}

function goBack() {
  if (store.get().nav.index > 0) window.history.back();
}

function goForward() {
  const { index, max } = store.get().nav;
  if (index < max) window.history.forward();
}

// The browser moved to another step (its Back or Forward, our arrows, or an address typed by hand).
function onHistoryStep() {
  const known = window.history.state?.t3nav;
  let { index, max } = store.get().nav;
  if (Number.isInteger(known)) index = known;
  else {
    // A step the browser made itself (an address edited by hand): number it.
    index += 1;
    max = index;
    window.history.replaceState({ t3nav: index }, '');
  }
  const next = parseHash(window.location.hash);
  // Every step carries its whole address, so what it leaves out is the default (an empty one is "Open").
  const ui = pick({ ...HASH_DEFAULTS, ...next }, HASH_KEYS);
  store.set((s) => ({
    ui: { ...s.ui, ...ui, ...(next.threadId ? { panelOpen: true } : {}) },
    query: next.query ?? '',
    ...(next.threadId ? { selectedId: next.threadId, selection: [next.threadId], anchorId: next.threadId } : {}),
    // A phone: the session page is on the steps that name a session (the back swipe closes it, Forward reopens it);
    // a step also closes the More screen and any sheet.
    ...(s.phone ? { peek: Boolean(next.threadId), more: false, popover: null, ...(next.threadId ? { selecting: false } : {}) } : {}),
  }));
  lastPlace = placeOf(store.get());
  setNav(index, Math.max(max, index));
  writeStored(UI_KEY, JSON.stringify(store.get().ui));
}

// ---------- toasts and popovers ----------

let toastSeq = 0;

// ⌘Z: everything that offered Undo, newest last (the same undo the toast's button runs).
const UNDO_KEEP = 30;
const undoStack = [];

function undoLast() {
  const step = undoStack.pop();
  if (!step) { toast({ text: 'Nothing to undo' }); return; }
  for (const item of store.get().toasts) if (item.action?.run === step.run) dismissToast(item.id);
  step.run();
  toast({ text: `Undone: ${step.text}` });
}

function toast({ text, kind = 'info', action = null, ttl }) {
  const id = ++toastSeq;
  if (kind === 'error') noteError(text);
  if (action?.label === 'Undo' && typeof action.run === 'function') {
    // The button and ⌘Z share one undo; whichever comes first takes it off the stack.
    const step = { text, run: action.run, used: false };
    const run = action.run;
    action = { ...action, run: () => { const at = undoStack.indexOf(step); if (at !== -1) undoStack.splice(at, 1); if (!step.used) { step.used = true; run(); } } };
    step.run = action.run;
    undoStack.push(step);
    if (undoStack.length > UNDO_KEEP) undoStack.shift();
  }
  store.set((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, kind, action }] }));
  setTimeout(() => dismissToast(id), ttl ?? (action ? 9000 : kind === 'error' ? 7000 : 4000));
  return id;
}

function dismissToast(id) {
  store.set((s) => ({ toasts: s.toasts.filter((item) => item.id !== id) }));
}

let lastPopoverClose = { key: null, at: 0 };

// A click on the button that opened a popover first closes it (outside click) and
// would then open it again; `key` lets that second open be skipped.
function openPopover(spec) {
  if (spec.key && spec.key === lastPopoverClose.key && Date.now() - lastPopoverClose.at < 250) return;
  // The keyboard list has nothing for a phone.
  if (spec.kind === 'help' && store.get().phone) return;
  store.set({ popover: spec });
}

// A list that opens when the pointer rests on its chip and closes when it leaves both.
// It never replaces a menu the owner opened by a click.
let hoverOpenTimer = null;
let hoverCloseTimer = null;

function hoverOpen(spec) {
  // A phone has no hover: its emulated mouseenter would open cards that stick. Taps reach them instead.
  if (store.get().phone) return;
  clearTimeout(hoverCloseTimer);
  clearTimeout(hoverOpenTimer);
  hoverOpenTimer = setTimeout(() => {
    const open = store.get().popover;
    if (dnd.current || (open && !open.hover) || open?.key === spec.key) return;
    store.set({ popover: { ...spec, hover: true } });
  }, 140);
}

function hoverKeep() {
  clearTimeout(hoverCloseTimer);
}

function hoverLeave(key) {
  clearTimeout(hoverOpenTimer);
  clearTimeout(hoverCloseTimer);
  hoverCloseTimer = setTimeout(() => {
    const open = store.get().popover;
    if (open?.hover && open.key === key) store.set({ popover: null });
  }, 280);
}

function closePopover() {
  const open = store.get().popover;
  if (!open) return;
  lastPopoverClose = { key: open.key ?? null, at: Date.now() };
  store.set({ popover: null });
}

// ---------- loading ----------

let boardEpoch = 0;
let loadingState = null;
let reloadWanted = false;

function looksLikeBoard(value) {
  return Boolean(value) && Array.isArray(value.folders) && Array.isArray(value.stages);
}

// ---------- a tab left open reloads itself when the board's page was updated ----------

let loadedPageVersion = null;
let reloadOffered = false;
let reloadRetry = null;
const RELOADED_KEY = 't3board.reloadedAt';

function checkPageVersion(version) {
  if (!version) return;
  if (loadedPageVersion === null) { loadedPageVersion = version; return; }
  if (version === loadedPageVersion) return;
  // Nothing is lost by a reload: the view, the selection and all data are in the link, this browser or the board.
  // Not while the owner is typing or has a menu open, and not twice in a row (then a button is offered).
  // Also with an empty field that was opened to be filled in: a new tag's name must not vanish in a reload.
  const typing = busyTyping(document.activeElement) || Boolean(store.get().folderEdit || store.get().stageEdit);
  let recently = false;
  try { recently = Date.now() - Number(sessionStorage.getItem(RELOADED_KEY) || 0) < 30000; } catch { /* no storage: reload anyway */ }
  if (!typing && !store.get().popover && !dnd.current && !recently) {
    try { sessionStorage.setItem(RELOADED_KEY, String(Date.now())); } catch { /* fine */ }
    window.location.reload();
    return;
  }
  // Look again shortly: once the typing is done or the menu is closed, the reload happens by itself.
  clearTimeout(reloadRetry);
  reloadRetry = setTimeout(() => checkPageVersion(version), 5000);
  if (reloadOffered) return;
  reloadOffered = true;
  toast({ text: 'The board was updated. Reload to get the new version.', ttl: 3600000, action: { label: 'Reload', run: () => window.location.reload() } });
}

function applyState(data, boardIsCurrent) {
  checkPageVersion(data.pageVersion);
  const s = store.get();
  const known = new Set((data.threads ?? []).map((thread) => thread.id));
  const selectedId = s.selectedId !== null && known.has(s.selectedId) ? s.selectedId : null;
  store.set({
    data,
    serverBoard: boardIsCurrent || !s.serverBoard ? data.board : s.serverBoard,
    stateOk: true,
    loadError: null,
    lastOkAt: Date.now(),
    now: Date.now(),
    selectedId,
    selection: pruneIds(s.selection, known),
  });
  keepLastState();
}

function loadState() {
  if (loadingState) {
    reloadWanted = true;
    return loadingState;
  }
  const epoch = boardEpoch;
  loadingState = api.state()
    .then((data) => applyState(data, epoch === boardEpoch), (err) => {
      // A browser without the key must not keep showing what it saw before.
      if (err.message === 'locked') { forgetLastState(); store.set({ stateOk: false, loadError: err.message, data: null, serverBoard: null }); return; }
      store.set({ stateOk: false, loadError: err.message });
    })
    .finally(() => {
      loadingState = null;
      if (reloadWanted || epoch !== boardEpoch) {
        reloadWanted = false;
        loadState();
      }
    });
  return loadingState;
}

let detailSeq = 0;

async function loadDetail(id, { quiet = false } = {}) {
  const seq = ++detailSeq;
  if (!id) {
    store.set({ detail: null });
    return;
  }
  const before = store.get().detail;
  const same = before?.id === id;
  if (!same) store.set({ detail: { id, data: null, loading: true, error: null, noEarlier: false, loadingEarlier: false } });
  else if (!quiet) store.set({ detail: { ...before, loading: true } });
  try {
    const data = await api.thread(id);
    if (seq !== detailSeq) return;
    const shown = store.get().detail;
    const incoming = data.timeline ?? [];
    // Keep pages loaded with "Load earlier"; everything from the fresh window on is replaced.
    const earlier = shown?.id === id && shown.data && incoming.length
      ? shown.data.timeline.filter((item) => item.ordinal < incoming[0].ordinal)
      : [];
    store.set({ detail: { ...shown, id, data: { ...data, timeline: mergeTimeline(earlier, incoming) }, loading: false, error: null } });
  } catch (err) {
    if (seq !== detailSeq) return;
    store.set({ detail: { ...store.get().detail, id, loading: false, error: err.message } });
  }
}

async function loadEarlier() {
  const detail = store.get().detail;
  const first = detail?.data?.timeline?.[0];
  if (!first || detail.loadingEarlier) return;
  store.set({ detail: { ...detail, loadingEarlier: true } });
  try {
    const page = await api.thread(detail.id, first.ordinal);
    const now = store.get().detail;
    if (now?.id !== detail.id || !now.data) return;
    // Another Mac did not answer for the older page: that is not the start of the conversation.
    if (page?.elsewhereError) throw new Error(page.elsewhereError);
    const items = (page.timeline ?? []).filter((item) => item.ordinal < first.ordinal);
    store.set({
      detail: {
        ...now, loadingEarlier: false, noEarlier: items.length === 0,
        data: { ...now.data, timeline: mergeTimeline(items, now.data.timeline) },
      },
    });
  } catch (err) {
    const now = store.get().detail;
    if (now?.id === detail.id) store.set({ detail: { ...now, loadingEarlier: false } });
    toast({ kind: 'error', text: `Could not load earlier messages: ${err.message}` });
  }
}

// ---------- live updates ----------

let events = null;
let attempt = 0;
let retryTimer = null;
let refreshTimer = null;
let refreshDeferred = false;

function refreshAll() {
  // New data while a card is being dragged would move the ground under it; wait for the drop.
  if (dnd.current) {
    refreshDeferred = true;
    return;
  }
  loadState();
  const s = store.get();
  if (s.ui.panelOpen && s.selectedId) loadDetail(s.selectedId, { quiet: true });
}

function scheduleRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refreshAll, 300);
}

function connect() {
  clearTimeout(retryTimer);
  try {
    events = api.events();
  } catch {
    scheduleReconnect();
    return;
  }
  events.onopen = () => {
    const wasDown = attempt > 0;
    attempt = 0;
    store.set({ conn: 'live' });
    if (wasDown) refreshAll();
  };
  events.addEventListener('changed', scheduleRefresh);
  events.onerror = () => {
    events.close();
    store.set({ conn: 'reconnecting' });
    scheduleReconnect();
  };
}

function scheduleReconnect() {
  retryTimer = setTimeout(() => {
    loadState();
    connect();
  }, backoffMs(attempt));
  attempt += 1;
}

// ---------- our own changes ----------

let mutationSeq = 0;

function mutate(mutation, failText = 'Could not save') {
  const pendingItem = { ...mutation, seq: ++mutationSeq, at: new Date().toISOString() };
  store.set((s) => ({ pending: [...s.pending, pendingItem] }));
  const drop = (extra = {}) => store.set((s) => ({ pending: s.pending.filter((item) => item !== pendingItem), ...extra }));
  return sendMutation(pendingItem).then((board) => {
    boardEpoch += 1;
    if (looksLikeBoard(board)) drop({ serverBoard: board });
    else { drop(); loadState(); }
    return board;
  }, (err) => {
    drop();
    toast({ kind: 'error', text: `${failText}: ${err.message}` });
    return null;
  });
}

function patchThreads(ids, patch, failText) {
  if (ids.length === 0) return Promise.resolve(null);
  return mutate({ type: 'threads.patch', ids, patch }, failText);
}

function countLabel(ids) {
  if (ids.length !== 1) return `${ids.length} sessions`;
  const title = derived.ctx.threadsById.get(ids[0])?.title ?? 'Session';
  return `“${title.length > 40 ? `${title.slice(0, 40)}…` : title}”`;
}

// Undo for a change over many threads: put each back to the value it had.
function undoByPrevious(ids, field) {
  const groups = new Map();
  for (const id of ids) {
    const before = derived.ctx.board.threads[id]?.[field] ?? (field === 'hidden' ? false : null);
    groups.set(before, [...(groups.get(before) ?? []), id]);
  }
  return () => {
    for (const [value, group] of groups) patchThreads(group, { [field]: value }, 'Could not undo');
  };
}

// ---------- tags (stored as folders: a tag can have subtags, a session can carry several) ----------

function shownTags(id) {
  return derived.ctx.foldersOf.get(id) ?? [];
}

function ownTags(id) {
  return ownFolderIds(derived.ctx.board.threads[id]);
}

function tagName(folderId) {
  return folderPathLabel(folderId, derived.ctx.tree) || 'the tag';
}

// Undo for tag changes: give each session back the list it had.
function undoTags(ids) {
  const groups = new Map();
  for (const id of ids) {
    const before = ownTags(id);
    const key = JSON.stringify(before);
    groups.set(key, { folderIds: before, ids: [...(groups.get(key)?.ids ?? []), id] });
  }
  return () => {
    for (const group of groups.values()) patchThreads(group.ids, { folderIds: group.folderIds }, 'Could not undo');
  };
}

// `quiet`: no toast, for the picker, where the tick itself shows what happened and unticking undoes it.
function tagToast(jobs, text, undo, quiet = false) {
  Promise.all(jobs).then((boards) => {
    if (!quiet && boards.some(Boolean)) toast({ text, action: { label: 'Undo', run: undo } });
  });
}

function addTag(ids, folderId, { quiet = false } = {}) {
  const changed = ids.filter((id) => !shownTags(id).includes(folderId));
  if (changed.length === 0) return;
  const undo = undoTags(changed);
  // A fork that only shows its source's tags keeps them when it gets one of its own.
  const inherits = changed.filter((id) => ownTags(id).length === 0 && shownTags(id).length > 0);
  const plain = changed.filter((id) => !inherits.includes(id));
  tagToast([
    patchThreads(plain, { addFolderIds: [folderId] }, 'Could not add the tag'),
    ...inherits.map((id) => patchThreads([id], { folderIds: [...shownTags(id), folderId] }, 'Could not add the tag')),
  ], `Tagged ${countLabel(changed)} with ${tagName(folderId)}`, undo, quiet);
}

function removeTag(ids, folderId, { quiet = false } = {}) {
  const changed = ids.filter((id) => shownTags(id).includes(folderId));
  if (changed.length === 0) return;
  const undo = undoTags(changed);
  const inherits = changed.filter((id) => !ownTags(id).includes(folderId));
  const plain = changed.filter((id) => !inherits.includes(id));
  tagToast([
    patchThreads(plain, { removeFolderIds: [folderId] }, 'Could not remove the tag'),
    ...inherits.map((id) => patchThreads([id], { folderIds: shownTags(id).filter((item) => item !== folderId) }, 'Could not remove the tag')),
  ], `Removed ${tagName(folderId)} from ${countLabel(changed)}`, undo, quiet);
}

/** Adds the tag, or takes it away when every one of the sessions has it already. */
function toggleTag(ids, folderId, options) {
  if (ids.every((id) => shownTags(id).includes(folderId))) removeTag(ids, folderId, options);
  else addTag(ids, folderId, options);
}

function clearTags(ids) {
  const changed = ids.filter((id) => shownTags(id).length > 0);
  if (changed.length === 0) return;
  const undo = undoTags(changed);
  tagToast([patchThreads(changed, { folderIds: [] }, 'Could not remove the tags')], `Removed all tags from ${countLabel(changed)}`, undo);
}

/**
 * A card dragged between tag columns of the board: out of everything under the column it came
 * from, into the column it lands on. Other tags stay. `toId` null is the "No tag" column.
 */
function moveTag(ids, fromId, toId) {
  if (toId === null) { clearTags(ids); return; }
  if (fromId == null) { addTag(ids, toId); return; }
  if (fromId === toId) return;
  const undo = undoTags(ids);
  const leaving = [...descendantIds(fromId, derived.ctx.tree)];
  tagToast([patchThreads(ids, { removeFolderIds: leaving, addFolderIds: [toId] }, 'Could not move')],
    `Moved ${countLabel(ids)} to ${tagName(toId)}`, undo);
}

function setStage(ids, stageId) {
  const stageOrder = stageId === null ? null : topStageOrder(stageId, ids, derived.ctx);
  patchThreads(ids, { stage: stageId, stageOrder }, 'Could not set the stage');
}

function dropOnStage(ids, stageId, beforeId, columnThreads) {
  const stageOrder = dropStageOrder(columnThreads, ids, beforeId, derived.ctx);
  patchThreads(ids, { stage: stageId, stageOrder }, 'Could not move the card');
}

function setHidden(ids, hidden) {
  const undo = undoByPrevious(ids, 'hidden');
  const next = hidden ? neighbourOf(ids) : null;
  patchThreads(ids, { hidden }, hidden ? 'Could not hide' : 'Could not unhide').then((board) => {
    if (board) toast({ text: `${hidden ? 'Hid' : 'Unhid'} ${countLabel(ids)}`, action: { label: 'Undo', run: undo } });
  });
  if (hidden) leaveIfGone(ids, 'hidden', next);
}

// ---------- settle (T3 Code's own for its sessions; the board's own mark for Claude Code chats) ----------

// ---------- pin and unpin in T3 Code (its own thread.pin / thread.unpin, like settle) ----------

async function setPinned(ids, pinned) {
  if (ids.length === 0) return;
  try {
    const result = await api.organize(ids, pinned ? 'pin' : 'unpin');
    await loadState();
    const done = result?.done ?? [];
    if (done.length) toast({ text: `${pinned ? 'Pinned' : 'Unpinned'} ${countLabel(done)} in T3 Code`, action: { label: 'Undo', run: () => setPinned(done, !pinned) } });
    if (result?.failed?.length) toast({ kind: 'error', text: refusalText(pinned ? 'pin' : 'unpin', result.failed, result.reasons), ttl: 12000 });
  } catch (err) {
    toast({ kind: 'error', text: `Could not ${pinned ? 'pin' : 'unpin'}: ${err.message}` });
  }
}

// ---------- messages to agents (through T3 Code's own `t3 thread send`) ----------

async function sendToAgents(ids, message) {
  const text = String(message ?? '').trim();
  if (!text || ids.length === 0) return false;
  try {
    const result = await api.send(ids, text);
    const done = result?.done?.length ?? 0;
    const failed = result?.failed?.length ?? 0;
    if (done) toast({ text: `Sent to ${done === ids.length ? countLabel(ids) : `${done} of ${ids.length} sessions`}. A busy one gets it as its next turn.` });
    if (failed) toast({ kind: 'error', text: `T3 Code did not take it for ${failed === 1 ? 'one session' : `${failed} sessions`}` });
    setTimeout(() => loadState(), 3000);
    return done > 0;
  } catch (err) {
    toast({ kind: 'error', text: `Could not send: ${err.message}` });
    return false;
  }
}

// A new T3 Code session for a to-do or ticket on Today, tied to it at once (through `t3 thread start`).
async function startSessionForTask(taskId, { projectId, message, title, base, provider, model }) {
  try {
    const result = await api.start({ projectId, message, title, base: base || undefined, provider: provider || undefined, model: model || undefined });
    if (!result?.threadId) throw new Error('T3 Code did not say which session it started');
    saveStack(stackOps.linkTask(currentStack(), taskId, result.threadId), { text: null });
    toast({ text: base ? `Session started in a new worktree from ${base}, tied to the task` : 'Session started, tied to the task' });
    await loadState();
    setTimeout(() => loadState(), 3000);
    return true;
  } catch (err) {
    toast({ kind: 'error', text: `Could not start a session: ${err.message}` });
    return false;
  }
}

async function setAutoTitles(enabled) {
  try {
    await api.setAutoTitles(enabled);
    await loadState();
    toast({ text: enabled ? 'New titles after the 3rd run: on' : 'New titles after the 3rd run: off' });
  } catch (err) {
    toast({ kind: 'error', text: `Could not change it: ${err.message}` });
  }
}

async function catchUpTitles() {
  try {
    const result = await api.catchUpTitles();
    toast({ text: result.done ? `T3 Code is writing ${result.done} new titles; they show up over the next minute${result.left ? ` (${result.left} more wait)` : ''}` : 'Nothing to retitle' });
    setTimeout(() => loadState(), 5000);
    setTimeout(() => loadState(), 20000);
    setTimeout(() => loadState(), 60000);
  } catch (err) {
    toast({ kind: 'error', text: `Could not ask for new titles: ${err.message}` });
  }
}

function savePrompts(items) {
  return mutate({ type: 'prompts.set', items }, 'Could not save the list');
}

// ---------- rename (in T3 Code itself, like settle) ----------

async function renameSession(id, title) {
  const before = derived.ctx.threadsById.get(id)?.title ?? '';
  try {
    const result = await api.organize([id], 'rename', { title });
    await loadState();
    if (result?.done?.includes(id)) toast({ text: `Renamed to “${title.length > 50 ? `${title.slice(0, 50)}…` : title}”`, action: before ? { label: 'Undo', run: () => renameSession(id, before) } : null });
    else toast({ kind: 'error', text: 'T3 Code did not rename it' });
  } catch (err) {
    toast({ kind: 'error', text: `Could not rename: ${err.message}` });
  }
}

// T3 Code writes the new title itself; it may take a few seconds to show up.
async function retitleSessions(ids) {
  if (ids.length === 0) return;
  try {
    const result = await api.organize(ids, 'retitle');
    const done = result?.done?.length ?? 0;
    toast({ text: done ? `T3 Code is writing ${done === 1 ? 'a new title' : `${done} new titles`}; it shows up in a few seconds` : 'T3 Code did not take it' , kind: done ? 'info' : 'error' });
    setTimeout(() => loadState(), 4000);
    setTimeout(() => loadState(), 12000);
  } catch (err) {
    toast({ kind: 'error', text: `Could not ask for a new title: ${err.message}` });
  }
}

// A session that was just settled or hidden leaves the list it was in; its panel closes with it,
// unless the view shows such sessions (the Settled or Hidden view, or the "Settled" switch for settled ones).
// The session next to the one being acted on, as the list stood before: the one below, else the one above.
function neighbourOf(ids) {
  const s = store.get();
  const gone = new Set(ids);
  const order = derived.orderedIds ?? [];
  const at = order.indexOf(s.selectedId);
  if (at === -1) return null;
  for (let i = at + 1; i < order.length; i += 1) if (!gone.has(order[i])) return order[i];
  for (let i = at - 1; i >= 0; i -= 1) if (!gone.has(order[i])) return order[i];
  return null;
}

// A session that was just settled or hidden leaves the list it was in: the one next to it (found before the
// change, `next`) takes its place, panel and all, so the arrows carry on from there. Nothing happens when
// the view still shows such sessions (the Settled or Hidden view, or the "Settled" switch for settled ones).
function leaveIfGone(ids, why, next = null) {
  const s = store.get();
  const view = s.ui.view;
  const stillShown = view.type === 'smart' && view.id === why
    || (why === 'settled' && (s.ui.showSettled || (view.type === 'smart' && view.id === 'today')));
  if (stillShown) return;
  const gone = new Set(ids);
  if (s.selectedId && gone.has(s.selectedId)) {
    if (next && derived.ctx.threadsById.has(next)) {
      store.set((st) => ({ selectedId: next, selection: [next], anchorId: next, revealTick: st.revealTick + 1 }));
      syncHash();
    } else {
      store.set({ selectedId: null, selection: s.selection.filter((id) => !gone.has(id)) });
      closePanel();
    }
  } else if (s.selection.some((id) => gone.has(id))) {
    store.set({ selection: s.selection.filter((id) => !gone.has(id)) });
  }
}

async function organize(ids, action, { undoable = true } = {}) {
  if (ids.length === 0) return;
  const label = countLabel(ids);
  // Found now, while the list still has the sessions in it.
  const next = action === 'settle' || action === 'unsettle' ? neighbourOf(ids) : null;
  // " in T3 Code", " on the board" (Claude Code chats: the board keeps the mark) or nothing for both.
  const where = settleWhere(ids.map((id) => derived.ctx.threadsById.get(id)));
  store.set((s) => ({ organizing: [...new Set([...s.organizing, ...ids])] }));
  try {
    const result = await api.organize(ids, action);
    const done = Array.isArray(result?.done) ? result.done : [];
    const failed = Array.isArray(result?.failed) ? result.failed : [];
    await loadState();
    if (action === 'settle') leaveIfGone(done, 'settled', next);
    // Unsettled in the Settled view: it leaves that list too.
    else if (store.get().ui.view.type === 'smart' && store.get().ui.view.id === 'settled') leaveIfGone(done, 'unsettled', next);
    if (done.length > 0) {
      const back = action === 'settle' ? 'unsettle' : 'settle';
      toast({
        text: `${action === 'settle' ? 'Settled' : 'Unsettled'} ${done.length === ids.length ? label : `${done.length} of ${ids.length} sessions`}${where}`,
        action: undoable ? { label: 'Undo', run: () => organize(done, back, { undoable: false }) } : null,
      });
    }
    if (failed.length > 0) {
      toast({ kind: 'error', text: refusalText(action, failed, result?.reasons), ttl: 12000 });
    }
  } catch (err) {
    toast({ kind: 'error', text: `Could not ${action}: ${err.message}` });
  } finally {
    store.set((s) => ({ organizing: s.organizing.filter((id) => !ids.includes(id)) }));
  }
}

/** Settles the sessions, or unsettles them when every one is settled already. */
function toggleSettle(ids) {
  // A second press while the first is still on its way would undo it.
  const busy = store.get().organizing;
  const wanted = ids.filter((id) => !busy.includes(id)).map((id) => derived.ctx.threadsById.get(id)).filter(Boolean);
  // T3 Code sessions are settled by the T3 Code on this computer; a Claude Code chat (any Mac's) by the board's own
  // mark; a T3 Code session on another computer by that computer's sender (settleBy). One whose computer cannot
  // settle now (no sender, quiet, T3 Code down there: farSettle) is left out, and the page says why. The buttons are
  // greyed out with that reason already; this is for the key `e` on a mixed selection.
  const machines = store.get().data?.machines;
  const blocked = wanted.filter((thread) => settleBy(thread) === 'far' && !farSettle(thread, machines).ok);
  const threads = wanted.filter((thread) => settleBy(thread) !== null && !blocked.includes(thread));
  if (blocked.length > 0) toast({ text: farSettle(blocked[0], machines).why, ttl: 8000 });
  if (threads.length === 0) return;
  const allSettled = threads.every((thread) => isSettled(thread));
  const targets = threads.filter((thread) => isSettled(thread) === allSettled).map((thread) => thread.id);
  organize(targets, allSettled ? 'unsettle' : 'settle');
}

// ---------- priority: importance, urgent, deadline ----------

const PRIORITY_DEFAULTS = { importance: 0, urgent: false, dueAt: null };

// `patch` holds any of importance (0–3), urgent (true/false), dueAt (ms, ISO or null).
function setPriority(ids, patch, { quiet = false, text = null } = {}) {
  const clean = { ...patch };
  if (clean.dueAt != null) clean.dueAt = new Date(clean.dueAt).toISOString();
  const fields = Object.keys(clean);
  const groups = new Map();
  for (const id of ids) {
    const entry = derived.ctx.board.threads[id] ?? {};
    const before = Object.fromEntries(fields.map((field) => [field, entry[field] ?? PRIORITY_DEFAULTS[field]]));
    const key = JSON.stringify(before);
    groups.set(key, { before, ids: [...(groups.get(key)?.ids ?? []), id] });
  }
  const undo = () => { for (const group of groups.values()) patchThreads(group.ids, group.before, 'Could not undo'); };
  return patchThreads(ids, clean, 'Could not save the priority').then((board) => {
    if (board && !quiet) toast({ text: text ?? `Priority saved for ${countLabel(ids)}`, action: { label: 'Undo', run: undo } });
    return board;
  });
}

// A card dropped on one of the four boxes gets what that box asks for.
function dropOnQuadrant(ids, quadrantId) {
  const box = QUADRANTS.find((item) => item.id === quadrantId);
  if (!box) return;
  const groups = new Map();
  const undoGroups = new Map();
  let stuck = 0;
  for (const id of ids) {
    const entry = derived.ctx.board.threads[id] ?? {};
    const change = quadrantPatch(entry, quadrantId, store.get().now);
    if (!change) continue;
    if (change.stuck) stuck += 1;
    if (Object.keys(change.patch).length === 0) continue;
    const key = JSON.stringify(change.patch);
    groups.set(key, { patch: change.patch, ids: [...(groups.get(key)?.ids ?? []), id] });
    const before = Object.fromEntries(Object.keys(change.patch).map((field) => [field, entry[field] ?? PRIORITY_DEFAULTS[field]]));
    const undoKey = JSON.stringify(before);
    undoGroups.set(undoKey, { before, ids: [...(undoGroups.get(undoKey)?.ids ?? []), id] });
  }
  const why = stuck > 0 ? ` ${stuck === 1 ? 'One stays' : `${stuck} stay`} urgent: the deadline is close.` : '';
  if (groups.size === 0) {
    if (stuck > 0) toast({ text: `Still urgent: the deadline is close. Move the deadline to change that.` });
    return;
  }
  const undo = () => { for (const group of undoGroups.values()) patchThreads(group.ids, group.before, 'Could not undo'); };
  Promise.all([...groups.values()].map((group) => patchThreads(group.ids, group.patch, 'Could not save the priority'))).then((boards) => {
    if (boards.some(Boolean)) toast({ text: `${countLabel(ids)}: ${box.hint.toLowerCase()}.${why}`, action: { label: 'Undo', run: undo } });
  });
}

function openPriorityPicker() {
  const s = store.get();
  if (s.selectedId) openPopover({ kind: 'priority', anchor: anchorForSelected(), ids: actingIds(s.selectedId) });
}

// ---------- stars (the board's own, kept above every view) ----------

function setStarred(ids, on) {
  const undo = undoByPrevious(ids, 'starredAt');
  const fresh = on ? ids.filter((id) => !derived.ctx.board.threads[id]?.starredAt) : ids;
  if (fresh.length === 0) return;
  // One millisecond apart, so sessions starred together keep the order they had.
  const base = Date.now();
  const groups = on ? fresh.map((id, index) => [[id], new Date(base + index).toISOString()]) : [[fresh, null]];
  Promise.all(groups.map(([group, starredAt]) => patchThreads(group, { starredAt }, on ? 'Could not star' : 'Could not take the star off'))).then((boards) => {
    if (boards.some((board) => !board)) return;
    toast({ text: on ? `Starred ${countLabel(fresh)}` : `Star taken off ${countLabel(fresh)}`, action: { label: 'Undo', run: undo } });
  });
}

function toggleStar(ids) {
  setStarred(ids, !ids.every((id) => derived.ctx.board.threads[id]?.starredAt));
}

// ---------- reminders ----------

const NOTIFIED_KEY = 't3board.reminders.notified';

function askToNotify() {
  try {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission();
  } catch { /* no notifications in this browser: the page still shows the reminder */ }
}

function setReminder(ids, at) {
  const remindAt = at == null ? null : new Date(at).toISOString();
  const undo = undoByPrevious(ids, 'remindAt');
  patchThreads(ids, { remindAt }, 'Could not save the reminder').then((board) => {
    if (!board) return;
    const text = remindAt === null
      ? `Reminder cleared for ${countLabel(ids)}`
      : `Reminder for ${countLabel(ids)}: ${whenLabel(remindAt)}`;
    toast({ text, action: { label: 'Undo', run: undo } });
  });
  if (remindAt !== null) askToNotify();
}

function readNotified() {
  try {
    const saved = JSON.parse(readStored(NOTIFIED_KEY) || '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

// What was announced already, also kept in memory for browsers that block storage.
let notifiedMemory = null;

// Says once per reminder (and per browser) that its time has come.
function announceDueReminders() {
  const ctx = derived.ctx;
  if (!store.get().data) return;
  notifiedMemory = { ...readNotified(), ...(notifiedMemory ?? {}) };
  const before = JSON.stringify(notifiedMemory);
  // Forget an entry only when its session is loaded and its reminder was changed or cleared:
  // a load without that session (a hidden one, a bad read) must not make it ring again.
  for (const id of Object.keys(notifiedMemory)) {
    if (ctx.threadsById.has(id) && (ctx.board.threads[id]?.remindAt ?? null) !== notifiedMemory[id]) delete notifiedMemory[id];
  }
  const fresh = [];
  for (const id of dueReminderIds(ctx)) {
    const at = ctx.board.threads[id]?.remindAt;
    if (notifiedMemory[id] === at) continue;
    notifiedMemory[id] = at;
    fresh.push(id);
  }
  if (JSON.stringify(notifiedMemory) !== before) writeStored(NOTIFIED_KEY, JSON.stringify(notifiedMemory));
  if (fresh.length === 0) return;
  for (const id of fresh.slice(0, 3)) {
    const title = ctx.threadsById.get(id)?.title || 'Untitled session';
    toast({ kind: 'reminder', text: `Time to check: ${title}`, ttl: 60000, action: { label: 'Show', run: () => reveal(id) } });
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        const note = new Notification('Time to check a session', { body: title, tag: `t3board-${id}` });
        note.onclick = () => { window.focus(); reveal(id); note.close(); };
      }
    } catch { /* the toast above is enough */ }
  }
  if (fresh.length > 3) toast({ kind: 'reminder', text: `${fresh.length - 3} more reminders are due`, action: { label: 'Show', run: () => setView({ type: 'smart', id: 'reminders' }) } });
}

function setNextAction(id, text) {
  const next = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 500) || null;
  const before = derived.ctx.board.threads[id]?.nextAction ?? null;
  if (next !== before) patchThreads([id], { nextAction: next }, 'Could not save the next action');
}

function manualTickets(id) {
  return derived.ctx.board.threads[id]?.tickets ?? [];
}

function attachTicket(id, raw) {
  const ticketId = cleanTicketId(raw);
  if (!ticketId) {
    toast({ kind: 'error', text: 'A ticket id looks like ABC-123' });
    return false;
  }
  if (!manualTickets(id).includes(ticketId)) {
    patchThreads([id], { tickets: [...manualTickets(id), ticketId] }, 'Could not attach the ticket');
  }
  return true;
}

function detachTicket(id, ticketId) {
  patchThreads([id], { tickets: manualTickets(id).filter((item) => item !== ticketId) }, 'Could not remove the ticket');
}

async function createFolder(rawName, parentId = null) {
  const name = cleanFolderName(rawName);
  if (!name) {
    toast({ kind: 'error', text: 'A tag name needs 1 to 64 characters' });
    return null;
  }
  const before = derived.ctx.board;
  const board = await mutate({ type: 'folder.create', tempId: `tmp_folder_${mutationSeq + 1}`, name, parentId }, 'Could not add the tag');
  if (!board) return null;
  if (parentId !== null) expandFolder(parentId);
  return newFolderIds(before, board)[0] ?? null;
}

function renameFolder(id, rawName) {
  const name = cleanFolderName(rawName);
  if (!name) toast({ kind: 'error', text: 'A tag name needs 1 to 64 characters' });
  else mutate({ type: 'folder.update', id, patch: { name } }, 'Could not rename the tag');
}

// A tag dropped above, below or inside another (see placeFolder).
function placeTag(id, targetId, where) {
  const place = placeFolder(derived.ctx.tree, id, targetId, where);
  if (!place.ok) { toast({ kind: 'error', text: place.reason }); return; }
  const patch = { parentId: place.parentId, ...(place.order !== undefined ? { order: place.order } : {}) };
  mutate({ type: 'folder.update', id, patch }, 'Could not move the tag');
  if (where === 'inside') expandFolder(targetId);
}

function moveFolder(id, parentId) {
  const node = derived.ctx.tree.byId.get(id);
  if (!node || node.parentId === parentId) return;
  const allowed = canMoveFolder(derived.ctx.tree, id, parentId);
  if (!allowed.ok) {
    toast({ kind: 'error', text: allowed.reason });
    return;
  }
  mutate({ type: 'folder.update', id, patch: { parentId } }, 'Could not move the tag');
  if (parentId !== null) expandFolder(parentId);
}

function deleteFolder(id) {
  const folder = derived.ctx.tree.byId.get(id)?.folder;
  if (!folder) return;
  const s = store.get();
  if (s.ui.view.type === 'folder' && s.ui.view.id === id) setUi({ view: DEFAULT_UI.view });
  mutate({ type: 'folder.delete', id }, 'Could not delete the tag').then((board) => {
    if (!board) return;
    toast({
      text: `Deleted tag “${folder.name}”. Its sessions moved up one level.`,
      action: { label: 'Undo', run: () => mutate({ type: 'folder.restore', id }, 'Could not restore the tag') },
    });
  });
}

function expandFolder(id) {
  const collapsed = store.get().ui.collapsedFolders;
  if (collapsed.includes(id)) setUi({ collapsedFolders: collapsed.filter((item) => item !== id) });
}

function setStages(stages) {
  return mutate({ type: 'stages.set', stages }, 'Could not change the columns');
}

function stageList() {
  return derived.ctx.board.stages.map((stage) => ({ id: stage.id, name: stage.name }));
}

function addStage(rawName) {
  const name = String(rawName ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (name) setStages([...stageList(), { name }]);
}

function renameStage(id, rawName) {
  const name = String(rawName ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (name) setStages(stageList().map((stage) => (stage.id === id ? { ...stage, name } : stage)));
}

function removeStage(id) {
  const stages = stageList();
  const gone = stages.find((stage) => stage.id === id);
  if (!gone) return;
  setStages(stages.filter((stage) => stage.id !== id)).then((board) => {
    if (board) toast({ text: `Removed column “${gone.name}”. Its cards went back to Inbox.` });
  });
}

/** Moves a stage column so it sits before `beforeId` (null = last). */
function moveStage(id, beforeId) {
  const stages = stageList();
  const moving = stages.find((stage) => stage.id === id);
  if (!moving || id === beforeId) return;
  const rest = stages.filter((stage) => stage.id !== id);
  const index = beforeId === null ? rest.length : rest.findIndex((stage) => stage.id === beforeId);
  rest.splice(index === -1 ? rest.length : index, 0, moving);
  if (rest.some((stage, i) => stage.id !== stages[i].id)) setStages(rest);
}

function stepStage(id, delta) {
  const stages = stageList();
  const from = stages.findIndex((stage) => stage.id === id);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= stages.length) return;
  [stages[from], stages[to]] = [stages[to], stages[from]];
  setStages(stages);
}

function addNote(threadId, text) {
  const clean = String(text ?? '').trim();
  if (!clean) return Promise.resolve(null);
  return mutate({ type: 'note.add', tempId: `tmp_note_${mutationSeq + 1}`, threadId, text: clean }, 'Could not save the note');
}

function updateNote(id, patch) {
  return mutate({ type: 'note.update', id, patch }, 'Could not save the note');
}

function deleteNote(id) {
  return mutate({ type: 'note.delete', id }, 'Could not delete the note');
}

async function refresh() {
  if (store.get().refreshing) return;
  store.set({ refreshing: true });
  try {
    await api.refresh();
    await loadState();
  } catch (err) {
    toast({ kind: 'error', text: `Refresh failed: ${err.message}` });
  } finally {
    store.set({ refreshing: false });
  }
}

// ---------- view and selection ----------

function setView(view) {
  store.set({ selection: store.get().selectedId ? [store.get().selectedId] : [] });
  // A phone: picking a view, tag, project or computer in More closes More (and leaves select mode).
  if (store.get().phone) store.set({ more: false, selecting: false });
  setUi({ view });
}

function setQuery(query) {
  store.set({ query });
  syncHash();
}

let searchSeq = 0;

async function runSearch() {
  const q = store.get().query.trim();
  if (!q) {
    store.set({ search: null });
    return;
  }
  const seq = ++searchSeq;
  store.set({ search: { q, loading: true, hits: [], error: null } });
  try {
    const hits = await api.search(q);
    if (seq === searchSeq) store.set({ search: { q, loading: false, hits: Array.isArray(hits) ? hits : [], error: null } });
  } catch (err) {
    if (seq === searchSeq) store.set({ search: { q, loading: false, hits: [], error: err.message } });
  }
}

function closeSearch() {
  searchSeq += 1;
  if (store.get().search) store.set({ search: null });
}

function select(id, { toggle = false, range = false, open = true } = {}) {
  const s = store.get();
  let selection = [id];
  let selectedId = id;
  let anchorId = id;
  if (range && s.anchorId !== null) {
    selection = rangeBetween(derived.orderedIds, s.anchorId, id);
    anchorId = s.anchorId;
  } else if (toggle) {
    const base = s.selection.length ? s.selection : (s.selectedId ? [s.selectedId] : []);
    selection = toggleId(base, id);
    selectedId = selection.includes(id) ? id : (selection[selection.length - 1] ?? null);
  }
  store.set({ selection, selectedId, anchorId });
  if (open && !toggle && !range && !s.ui.panelOpen && !s.narrow) setUi({ panelOpen: true });
  else syncHash();
}

/** Opens a session wherever it is: used by search hits and links. */
function reveal(id) {
  const s = store.get();
  if (!derived.orderedIds.includes(id)) {
    store.set({ query: '' });
    setUi({ view: DEFAULT_UI.view, projectIds: [], showSettled: true });
  }
  store.set({ selection: [id], selectedId: id, anchorId: id, revealTick: s.revealTick + 1 });
  showPanel();
}

function clearSelection() {
  const s = store.get();
  store.set({ selection: s.selectedId ? [s.selectedId] : [] });
}

function moveSelection(delta) {
  const s = store.get();
  const id = stepId(derived.orderedIds, s.selectedId, delta);
  if (id === null) return;
  store.set({ selection: [id], selectedId: id, anchorId: id, revealTick: s.revealTick + 1 });
  syncHash();
}

function moveSelectionAcross(delta) {
  const s = store.get();
  const id = stepColumn(derived.columnIds, s.selectedId, delta);
  if (id === null) return;
  store.set({ selection: [id], selectedId: id, anchorId: id, revealTick: s.revealTick + 1 });
  syncHash();
}

// ---------- the Today stack ----------

function currentStack() {
  return derived.ctx.board.stack ?? [];
}

// `undo(stack)` turns the stack as it is when Undo is pressed back: only this one change is undone,
// so an old Undo never wipes what was done after it.
function saveStack(items, { text = null, undo = null } = {}) {
  return mutate({ type: 'stack.set', items }, 'Could not save the Today stack').then((board) => {
    if (board && text) {
      toast({ text, action: undo ? { label: 'Undo', run: () => mutate({ type: 'stack.set', items: undo(currentStack()) }, 'Could not undo') } : null });
    }
    return board;
  });
}

const task = (fields) => ({ id: stackOps.newTaskId(), text: null, threadId: null, ticketId: null, doneAt: null, ...fields });

function addSessionsToToday(ids, beforeId = null, { parentId = null } = {}) {
  if (ids.length === 0) return;
  const before = new Set(currentStack().map((item) => item.id));
  const next = stackOps.addTasks(currentStack(), ids.map((threadId) => task({ kind: 'thread', threadId })), beforeId, { parentId });
  const added = next.filter((item) => !before.has(item.id)).map((item) => item.id);
  if (added.length === 0) { toast({ text: ids.length > 1 ? 'Already on Today' : `${countLabel(ids)} is already on Today` }); return; }
  saveStack(next, { text: `Added ${countLabel(ids)} to Today`, undo: (stack) => stack.filter((item) => !added.includes(item.id)) });
}

function addTicketToToday(ticketId, beforeId = null, { parentId = null } = {}) {
  const before = new Set(currentStack().map((item) => item.id));
  const next = stackOps.addTasks(currentStack(), [task({ kind: 'ticket', ticketId })], beforeId, { parentId });
  // A phone adds from the Pool tab, away from the stack: say so, with Undo, so the owner can stay in the pool.
  if (!store.get().phone) { saveStack(next); return; }
  const added = next.filter((item) => !before.has(item.id)).map((item) => item.id);
  saveStack(next, added.length ? { text: `Added ${ticketId} to Today`, undo: (stack) => stack.filter((item) => !added.includes(item.id)) } : {});
}

// A line of text; a ticket id on its own ("ABC-123") becomes a ticket task.
function addTodo(text, beforeId = null) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!words) return;
  const ticketId = cleanTicketId(words);
  saveStack(stackOps.addTasks(currentStack(), [ticketId ? task({ kind: 'ticket', ticketId }) : task({ kind: 'todo', text: words.slice(0, 300) })], beforeId));
}

function moveTaskTo(id, beforeId) {
  saveStack(stackOps.moveTask(currentStack(), id, beforeId));
}

// Undo of a tick or a removal puts the whole stack back as it was (subtasks included); tasks added since stay.
function restore(before) {
  return (stack) => {
    const known = new Set(before.map((item) => item.id));
    return [...before, ...stack.filter((item) => !known.has(item.id))];
  };
}

function finishTask(id, done = true) {
  const before = currentStack();
  const item = before.find((other) => other.id === id);
  if (!item) return;
  const under = stackOps.stackTree(before).kids.get(id)?.filter((kid) => !kid.doneAt).length ?? 0;
  saveStack(stackOps.setTaskDone(before, id, done ? new Date().toISOString() : null), {
    text: done ? (under ? `Done, with ${under} subtask${under > 1 ? 's' : ''}` : 'Done. On to the next one') : null,
    undo: restore(before),
  });
}

function removeTaskFromToday(id) {
  const before = currentStack();
  if (!before.some((item) => item.id === id)) return;
  saveStack(stackOps.removeTask(before, id), { text: 'Taken off Today', undo: restore(before) });
}

// A subtask under `parentId`: a line of text, or a ticket id on its own.
function addSubtask(parentId, text) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!words) return;
  const ticketId = cleanTicketId(words);
  const item = ticketId ? task({ kind: 'ticket', ticketId }) : task({ kind: 'todo', text: words.slice(0, 300) });
  const next = stackOps.addTasks(currentStack(), [item], null, { parentId });
  if (next.length === currentStack().length) { toast({ text: `${ticketId} is already on Today` }); return; }
  // An open parent shows its new subtask.
  if ((store.get().ui.stackFolded ?? []).includes(parentId)) toggleTaskFold(parentId);
  saveStack(next);
}

// A task dragged onto another one becomes its last subtask.
function nestTaskUnder(id, parentId) {
  const before = currentStack();
  const next = stackOps.nestTask(before, id, parentId);
  if (next.find((item) => item.id === id)?.parentId !== parentId) return;
  if ((store.get().ui.stackFolded ?? []).includes(parentId)) toggleTaskFold(parentId);
  saveStack(next, { text: 'Now a subtask', undo: restore(before) });
}

function indentTask(id) {
  const next = stackOps.indentTask(currentStack(), id);
  const moved = next.find((item) => item.id === id)?.parentId;
  if (moved === currentStack().find((item) => item.id === id)?.parentId) return;
  if ((store.get().ui.stackFolded ?? []).includes(moved)) toggleTaskFold(moved);
  saveStack(next);
}

function outdentTask(id) {
  saveStack(stackOps.outdentTask(currentStack(), id));
}

function toggleTaskFold(id) {
  const folded = store.get().ui.stackFolded ?? [];
  setUi({ stackFolded: folded.includes(id) ? folded.filter((other) => other !== id) : [...folded, id].slice(-200) });
}

function renameTask(id, text) {
  saveStack(stackOps.setTaskText(currentStack(), id, text));
}

// One step up (-1) or down (+1) among its open siblings, with its subtasks.
function stepTask(id, step) {
  const before = currentStack();
  const next = stackOps.stepTask(before, id, step);
  if (next.map((item) => item.id).join() === before.map((item) => item.id).join()) return;
  saveStack(next);
}

function linkTaskTo(id, threadId) {
  saveStack(stackOps.linkTask(currentStack(), id, threadId), { text: threadId ? 'Tied to the session' : null });
}

// ---------- what a click on a session does (Settings → "Click on a session") ----------

const CLICK_ACTIONS = ['both', 't3', 'panel'];

function clickSession(thread, { cmd = false } = {}) {
  // A phone: a tap opens the session page (never T3 Code, which is on the Mac); in select mode it ticks.
  if (store.get().phone) {
    if (store.get().selecting) { toggleSelected(thread.id); return; }
    select(thread.id, { open: false });
    showPanel();
    return;
  }
  const chosen = CLICK_ACTIONS.includes(store.get().ui.clickAction) ? store.get().ui.clickAction : 'both';
  // Cmd-click does the other thing: only the panel, or (when a click already only shows the panel) T3 Code too.
  const action = cmd ? (chosen === 'panel' ? 'both' : 'panel') : chosen;
  if (action === 't3') {
    select(thread.id, { open: false });
    closePanel();
  } else {
    select(thread.id);
  }
  if (action !== 'panel') openInT3(thread);
}

// A double-click opens the session in T3 Code, or a Claude Code one in the Claude app (Settings → "Double-click on a session" can turn it off).
// When the click before it already opened T3 Code, it is not opened a second time.
function doubleClickSession(thread) {
  if (store.get().phone) return;
  const ui = store.get().ui;
  if (ui.dblAction === 'none') return;
  const click = CLICK_ACTIONS.includes(ui.clickAction) ? ui.clickAction : 'both';
  if (click !== 'panel') return;
  openInT3(thread);
}

function showPanel() {
  store.set({ peek: true });
  setUi({ panelOpen: true });
}

function closePanel() {
  // A phone: the session page is a step of its own, so closing it goes back (popstate clears `peek`).
  // Opened without a step of its own (it should not happen): it closes in place, adding no step.
  if (store.get().phone) {
    if (window.history.state?.t3panel) { window.history.back(); return; }
    store.set({ peek: false });
    syncHash();
    return;
  }
  // Narrow: only the overlay closes, so the panel is still there when the window is wide again.
  if (store.get().narrow && store.get().ui.panelOpen) store.set({ peek: false });
  else setUi({ panelOpen: false });
}

/** Whether the session panel is on screen (open, a session chosen, and not hidden by a narrow window). */
function panelVisible(s) {
  return Boolean(s.ui.panelOpen && s.selectedId && (!s.narrow || s.peek));
}

if (typeof window !== 'undefined') {
  window.addEventListener('resize', () => {
    // A phone keeps the narrow rules whatever its width (the keyboard and turning it resize the window).
    const narrow = isNarrow() || store.get().phone;
    if (narrow !== store.get().narrow) store.set({ narrow, peek: false });
  });
}

/** "Copy resume command": a Claude Code session's `cd '<folder>' && claude --resume <id>` goes on the clipboard (for a terminal). */
async function copyResume(thread) {
  const command = thread?.claude?.resume;
  if (!command) return;
  try {
    await navigator.clipboard.writeText(command);
    toast({ text: 'Copied: paste it in Terminal to continue this session' });
  } catch {
    toast({ kind: 'error', text: `Could not copy. The command is: ${command}` });
  }
}

// Opens the session where it lives: T3 Code (t3code://), or the Claude app for a Claude Code one (claude://resume).
// Every way of opening goes through here (click, double-click, o, Today, the pool, the Now strip).
function openInT3(thread) {
  // T3 Code and the Claude app run on the Mac: a phone never follows their links, on any path.
  if (store.get().phone) return;
  if (!thread?.openUrl) return;
  // A Claude Code chat that lives on another Mac than the one this page is on: claude:// would open it on the
  // wrong Mac (or nowhere). Show it here instead, with the way to continue it there.
  if (!canOpenHere(thread, store.get().data?.viewer, false)) {
    if (thread.id) {
      select(thread.id);
      showPanel();
    }
    const where = thread.machine?.name || 'another Mac';
    toast({
      text: `Lives on ${where}: Copy resume command, then paste it in Terminal there`,
      action: thread.claude?.resume ? { label: 'Copy resume command', run: () => copyResume(thread) } : undefined,
    });
    return;
  }
  // A custom-scheme link: following it hands the thread to the desktop app and leaves this page as it is.
  const link = document.createElement('a');
  link.href = thread.openUrl;
  link.rel = 'noopener';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** Settings → "Stop showing": the board forgets another Mac's Claude Code chats (its token and what it sent). */
async function stopSender(machine) {
  try {
    await api.removeSender(machine.id);
    toast({ text: `${machine.name} no longer shows its Claude Code chats here. To show them again, copy a new command.` });
    loadState();
  } catch (err) {
    toast({ kind: 'error', text: `Could not stop showing ${machine.name}: ${err.message}` });
  }
}

/** The ids an action on `id` applies to: the whole selection when `id` is part of it. */
function actingIds(id) {
  const selection = store.get().selection;
  return selection.length > 1 && selection.includes(id) ? selection : [id];
}

// ---------- the phone: More, select mode, a long press ----------

/** Select mode: a tap adds a session to the selection or takes it out (the open session is left alone). */
function toggleSelected(id) {
  store.set((s) => ({ selection: toggleId(s.selection, id) }));
}

function startSelecting(ids = []) {
  store.set({ selecting: true, selection: ids, popover: null });
}

function stopSelecting() {
  store.set({ selecting: false, selection: [] });
}

/** A long press on a row or card: the session menu as a sheet (in select mode it ticks, like a tap). */
function pressSession(thread, column = null) {
  if (store.get().selecting) { toggleSelected(thread.id); return; }
  select(thread.id, { open: false });
  openPopover({ kind: 'thread-menu', id: thread.id, key: `long-${thread.id}`, column });
}

// With the keyboard up a sheet sits on top of it: `--kb` is the keyboard's height, `--vvh` the visible height.
let keyboardWatched = false;
function watchKeyboard() {
  const vv = window.visualViewport;
  if (keyboardWatched || !vv) return;
  keyboardWatched = true;
  const root = document.documentElement;
  const sync = () => {
    const kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty('--kb', `${Math.round(kb)}px`);
    root.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
  };
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  sync();
}

// A phone turning into something else (or back): only the real query, never when `?phone=` forces it.
function watchPhone() {
  if (phoneFromSearch(window.location.search) !== null || !window.matchMedia) return;
  try {
    window.matchMedia(PHONE_QUERY).addEventListener('change', (event) => {
      store.set({ phone: event.matches, narrow: isNarrow() || event.matches, peek: false, more: false, selecting: false, popover: null });
      document.documentElement.classList.toggle('is-phone', event.matches);
      if (event.matches) watchKeyboard();
    });
  } catch { /* an old browser: the layout chosen at start stays */ }
}

function setTheme(theme) {
  store.set({ theme });
  writeStored(THEME_KEY, theme);
  applyTheme(theme);
}

function toggleFolderCollapsed(id) {
  const collapsed = store.get().ui.collapsedFolders;
  setUi({ collapsedFolders: collapsed.includes(id) ? collapsed.filter((item) => item !== id) : [...collapsed, id] });
}

function toggleColumn(key) {
  const collapsed = { ...store.get().ui.collapsedColumns };
  collapsed[key] = !collapsed[key];
  setUi({ collapsedColumns: collapsed });
}

function toggleProject(id) {
  const ids = store.get().ui.projectIds;
  setUi({ projectIds: ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id] });
}

// Turns the order around; the sort's own direction is stored as "none", so links stay short.
function flipSort() {
  const ui = store.get().ui;
  const next = sortDirection(ui.sort, ui.sortDir) === 'asc' ? 'desc' : 'asc';
  setUi({ sortDir: next === sortDirection(ui.sort, null) ? null : next });
}

const actions = {
  setUi, setView, setQuery, runSearch, closeSearch, setTheme,
  setMode: (mode) => setUi({ mode }),
  setGroupBy: (groupBy) => setUi({ groupBy }),
  setSort: (sort) => setUi({ sort, sortDir: null }),
  setListGroup: (listGroup) => setUi({ listGroup }),
  toggleGroup: (key) => {
    const ui = store.get().ui;
    const id = `${ui.listGroup ?? 'machine'}:${key}`;
    const collapsedGroups = { ...(ui.collapsedGroups ?? {}) };
    if (collapsedGroups[id]) delete collapsedGroups[id];
    else collapsedGroups[id] = true;
    setUi({ collapsedGroups });
  },
  // A click on a column head: sort by it, or turn the order around when it is the sort already.
  sortBy: (sort) => {
    const ui = store.get().ui;
    if (ui.sort !== sort) setUi({ sort, sortDir: null });
    else flipSort();
  },
  flipSort,
  toggleSettle, setReminder, setPriority, dropOnQuadrant,
  entryOf: (id) => derived.ctx.board.threads[id] ?? null,
  remindAtOf: (id) => derived.ctx.board.threads[id]?.remindAt ?? null,
  toggleSettled: () => setUi({ showSettled: !store.get().ui.showSettled }),
  toggleProject,
  clearProjects: () => setUi({ projectIds: [] }),
  toggleFolderCollapsed, toggleColumn,
  select, reveal, clearSelection, moveSelection, closePanel, openInT3, copyResume, stopSender, openOutside, actingIds, clickSession, doubleClickSession, renameSession, retitleSessions, setPinned, setStarred, toggleStar, sendToAgents, savePrompts, setAutoTitles, catchUpTitles,
  addSessionsToToday, addTicketToToday, addTodo, moveTaskTo, finishTask, removeTaskFromToday, linkTaskTo, addSubtask, nestTaskUnder, indentTask, outdentTask, toggleTaskFold, startSessionForTask, renameTask, stepTask,
  openPanel: showPanel,
  focusNote: () => { showPanel(); store.set((s) => ({ noteFocus: s.noteFocus + 1 })); },
  addTag, removeTag, toggleTag, clearTags, moveTag, setStage, dropOnStage, setHidden, setNextAction, attachTicket, detachTicket,
  createFolder, renameFolder, moveFolder, placeTag, deleteFolder,
  setFolderColor: (id, color) => mutate({ type: 'folder.update', id, patch: { color } }, 'Could not change the colour'),
  // icon: null = guess from the name, 'none' = no emoji, else the chosen emoji.
  setFolderIcon: (id, icon) => mutate({ type: 'folder.update', id, patch: { icon } }, 'Could not change the emoji'),
  editFolder: (folderEdit) => store.set({ folderEdit }),
  editStage: (stageEdit) => store.set({ stageEdit }),
  addStage, renameStage, removeStage, moveStage, stepStage,
  firstStageId: () => derived.ctx.board.stages[0]?.id ?? null,
  addNote, updateNote, deleteNote,
  refresh, loadEarlier,
  retryDetail: () => loadDetail(store.get().selectedId),
  goBack, goForward,
  openPopover, closePopover, hoverOpen, hoverKeep, hoverLeave, toast, dismissToast,
  // The phone (see "Phone layout").
  isPhone: () => store.get().phone,
  setMore: (more) => store.set({ more: Boolean(more) }),
  startSelecting, stopSelecting, toggleSelected, pressSession,
  selectAll: () => store.set({ selection: [...derived.orderedIds] }),
  clearSelected: () => store.set({ selection: [] }),
};

// ---------- keyboard ----------

let chord = null;

function isTyping(target) {
  if (!target || !target.tagName) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

function anchorForSelected() {
  const s = store.get();
  const el = s.selectedId ? document.querySelector(`[data-thread="${CSS.escape(s.selectedId)}"]`) : null;
  const rect = el?.getBoundingClientRect();
  return rect ? { x: rect.left + 120, y: rect.bottom + 2, top: rect.top } : { x: window.innerWidth / 2 - 130, y: 120 };
}

function onEscape() {
  const s = store.get();
  if (s.popover) closePopover();
  else if (s.phone && s.more) store.set({ more: false });
  else if (s.search) closeSearch();
  else if (s.folderEdit || s.stageEdit) store.set({ folderEdit: null, stageEdit: null });
  else if (s.phone && s.selecting) stopSelecting();
  else if (s.selection.length > 1) clearSelection();
  else if (panelVisible(s)) closePanel();
}

function openTagPicker() {
  const s = store.get();
  if (s.selectedId) openPopover({ kind: 'folders', anchor: anchorForSelected(), ids: actingIds(s.selectedId) });
}

const KEYS = {
  j: () => moveSelection(1),
  ArrowDown: () => moveSelection(1),
  k: () => moveSelection(-1),
  ArrowUp: () => moveSelection(-1),
  ArrowLeft: () => store.get().ui.mode === 'board' && moveSelectionAcross(-1),
  ArrowRight: () => store.get().ui.mode === 'board' && moveSelectionAcross(1),
  Enter: () => store.get().selectedId && showPanel(),
  o: () => openInT3(derived.ctx.threadsById.get(store.get().selectedId)),
  '/': () => document.getElementById('search-input')?.focus(),
  m: () => openTagPicker(),
  t: () => openTagPicker(),
  n: () => store.get().selectedId && actions.focusNote(),
  e: () => {
    const s = store.get();
    // Only for a session that is on screen: one that just left the list must not be flipped back by a second press.
    if (s.selectedId && derived.orderedIds.includes(s.selectedId)) toggleSettle(actingIds(s.selectedId));
  },
  p: () => openPriorityPicker(),
  s: () => { const s = store.get(); if (s.selectedId) toggleStar(actingIds(s.selectedId)); },
  a: () => {
    const s = store.get();
    const thread = derived.ctx.threadsById.get(s.selectedId);
    if (!thread) return;
    // As in the menu: every session acted on must be T3 Code's and on this Mac (a Claude Code one in the selection blocks Send).
    const ids = actingIds(thread.id);
    const sessions = ids.map((id) => derived.ctx.threadsById.get(id));
    if (sessions.every((one) => one && one.machine?.local !== false && t3Owned(one))) openPopover({ kind: 'send', anchor: anchorForSelected(), ids });
  },
  F2: () => {
    const s = store.get();
    const thread = derived.ctx.threadsById.get(s.selectedId);
    if (thread && !t3Owned(thread)) toast({ text: 'A Claude Code chat: rename it in Claude Code (only Settle works here)' });
    else if (thread && thread.machine?.local !== false) openPopover({ kind: 'rename', anchor: anchorForSelected(), id: thread.id });
  },
  w: () => { const s = store.get(); if (s.selectedId) addSessionsToToday(actingIds(s.selectedId)); },
  r: () => {
    const s = store.get();
    if (s.selectedId) openPopover({ kind: 'remind', anchor: anchorForSelected(), ids: actingIds(s.selectedId) });
  },
  '?': () => openPopover({ kind: 'help', anchor: { x: window.innerWidth / 2 - 180, y: 90 } }),
};

function onKeyDown(event) {
  if (event.key === 'Escape') {
    if (isTyping(event.target)) event.target.blur();
    onEscape();
    return;
  }
  // While a menu or picker is open the keys belong to it.
  if (store.get().popover) return;
  // ⌘[ and ⌘] (Ctrl on other systems): back and forward, as in T3 Code. Browsers do this themselves too.
  // ⌘Z (Ctrl+Z elsewhere): undo the last change that offered Undo. In a text field it undoes typing, as usual.
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'z' && !isTyping(event.target)) {
    event.preventDefault();
    undoLast();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.key === '[' || event.key === ']') && !isTyping(event.target)) {
    event.preventDefault();
    if (event.key === '[') goBack(); else goForward();
    return;
  }
  if (isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
  if (chord === 'g') {
    chord = null;
    if (event.key === 'l') setUi({ mode: 'list' });
    if (event.key === 'b') setUi({ mode: 'board' });
    return;
  }
  if (event.key === 'g') {
    chord = 'g';
    setTimeout(() => { chord = null; }, 1200);
    return;
  }
  const run = KEYS[event.key];
  if (!run) return;
  // Enter on a focused button or link keeps its normal meaning.
  if (event.key === 'Enter' && event.target?.closest?.('button, a, [role="button"]')) return;
  event.preventDefault();
  run();
}

// ---------- root ----------

const NO_PROJECTS = [];
const NO_GROUPS = {};

function useDerived(s) {
  const board = useMemo(() => applyMutations(s.serverBoard, s.pending), [s.serverBoard, s.pending]);
  const tagEmoji = s.ui.tagEmoji !== false;
  // Urgency depends on the time (a deadline comes closer); a minute is fine enough.
  const minute = Math.floor(s.now / 60000) * 60000;
  const ctx = useMemo(() => buildContext({ threads: s.data?.threads, projects: s.data?.projects, board, tagEmoji, now: minute }), [s.data, board, tagEmoji, minute]);
  const counts = useMemo(() => ({
    views: viewCounts(ctx), folders: folderCounts(ctx), projects: projectCounts(ctx.threads, ctx), machines: machineCounts(ctx),
  }), [ctx]);
  const { view, mode, groupBy, sortDir } = s.ui;
  // The Priority view is cut into the four boxes and, unless another sort is chosen, sorted by priority.
  const inPriority = view.type === 'smart' && view.id === 'priority';
  const sort = inPriority && s.ui.sort === 'activity' ? 'priority' : s.ui.sort;
  const listGroup = inPriority ? 'priority' : s.ui.listGroup ?? 'machine';
  const collapsedGroups = s.ui.collapsedGroups ?? NO_GROUPS;
  const dueIds = useMemo(() => new Set(dueReminderIds(ctx, s.now)), [ctx, s.now]);
  const starredThreadsMemo = useMemo(() => starredThreads(ctx), [ctx]);
  // The Today stack and where its tasks come from. Ticket titles: my tickets, and the ones on sessions.
  const today = useMemo(() => {
    const mine = s.data?.myTickets ?? [];
    const tickets = new Map();
    for (const thread of ctx.threads) for (const ticket of thread.tickets ?? []) if (ticket?.id) tickets.set(ticket.id, ticket);
    for (const ticket of mine) if (ticket?.id) tickets.set(ticket.id, ticket);
    return { ...stackOps.stackRows(ctx.board, ctx, { tickets, now: s.now, folded: new Set(s.ui.stackFolded ?? []) }), pool: stackOps.stackPool(ctx.board, ctx, mine), tickets };
  }, [ctx, s.data, Math.floor(s.now / 60000)]);
  // The chips are hidden in a project view, so their filter must not apply there.
  const projectIds = view.type === 'project' ? NO_PROJECTS : s.ui.projectIds;
  // The board's Done column is the home of settled sessions, so that grouping always includes them.
  const settledForced = mode === 'board' && groupBy === 'status' && settledToggleApplies(view);
  const showSettled = s.ui.showSettled || settledForced;
  const lists = useMemo(() => {
    const inView = filterThreads(ctx.threads, { view, showSettled, query: s.query }, ctx);
    // Starred sessions live in the Starred section above, so the list and the board leave them out.
    const unstarred = inView.filter((thread) => !ctx.board.threads[thread.id]?.starredAt);
    const chosen = projectIds.length ? unstarred.filter((thread) => projectIds.includes(thread.projectId)) : unstarred;
    const sorted = mode === 'list' ? sortThreads(chosen, sort, { dir: sortDir, ctx }) : sortThreads(chosen, 'activity');
    return {
      breakdown: projectBreakdown(inView, ctx),
      list: sorted,
      // Sections of the list, each `{ key, title, threads, rows, collapsed }`; `rows` is what is on screen.
      groups: mode === 'list' ? groupThreads(sorted, listGroup, ctx).map((group) => ({
        ...group, rows: listRows(group.threads, ctx), collapsed: Boolean(collapsedGroups[`${listGroup}:${group.key}`]),
      })) : [],
      columns: mode === 'board' ? boardColumns(sorted, groupBy, ctx) : [],
    };
  }, [ctx, view, showSettled, s.query, projectIds, mode, groupBy, sort, sortDir, listGroup, collapsedGroups]);
  // One section needs no heading (one computer, or grouping switched off).
  const showGroupHeads = lists.groups.length > 1 || (lists.groups.length === 1 && listGroup !== 'machine' && listGroup !== 'none');
  const rows = lists.groups.flatMap((group) => (group.collapsed && showGroupHeads ? [] : group.rows));
  const collapsed = s.ui.collapsedColumns;
  const columnIds = lists.columns.map((column) => (collapsed[`${groupBy}:${column.id}`] ? [] : column.threads.map((thread) => thread.id)));
  const orderedIds = mode === 'list' ? rows.map((row) => row.thread.id) : columnIds.flat();
  return {
    board, ctx, counts, dueIds, ...lists, rows, showGroupHeads, listGroup, sort, columnIds, orderedIds, settledForced, showSettled,
    organizing: new Set(s.organizing),
    machines: s.data?.machines ?? [],
    // The computer this page is on (null: unknown); a Claude Code chat opens only on its own Mac (canOpenHere).
    viewer: s.data?.viewer ?? null,
    // Worth a label on every row only when there is more than one computer.
    manyMachines: (s.data?.machines ?? []).length > 1,
    remindAt: (thread) => remindAtMs(thread, ctx),
    priority: (thread) => priorityFor(thread, ctx),
    starred: starredThreadsMemo,
    isStarred: (thread) => isStarred(thread, ctx),
    today,
    selected: s.selectedId ? ctx.threadsById.get(s.selectedId) ?? null : null,
    selectionSet: new Set(s.selection),
    metaOf: (thread) => metaOf(thread, ctx),
  };
}

function Root() {
  const [, redraw] = useReducer((n) => n + 1, 0);
  useEffect(() => {
    redraw();
    return store.subscribe(redraw);
  }, []);
  const s = store.get();
  const d = useDerived(s);
  derived = d;

  useEffect(() => {
    if (s.ui.panelOpen && s.selectedId) loadDetail(s.selectedId);
    else if (!s.selectedId) loadDetail(null);
  }, [s.selectedId, s.ui.panelOpen]);

  useEffect(() => { announceDueReminders(); }, [d.dueIds]);

  // A folder view whose folder was deleted falls back to Open.
  useEffect(() => {
    if (s.data && s.ui.view.type === 'folder' && !d.ctx.tree.byId.has(s.ui.view.id)) setUi({ view: DEFAULT_UI.view });
  }, [s.data, d.ctx, s.ui.view]);

  return html`<${AppCtx.Provider} value=${{ s, d, a: actions }}><${Shell} /><//>`;
}

function start() {
  applyTheme(store.get().theme);
  document.documentElement.classList.toggle('is-phone', store.get().phone);
  watchPhone();
  if (store.get().phone) watchKeyboard();
  document.addEventListener('keydown', onKeyDown);
  initNav();
  window.addEventListener('popstate', onHistoryStep);
  dnd.onEnd(() => {
    if (!refreshDeferred) return;
    refreshDeferred = false;
    refreshAll();
  });
  setInterval(() => store.set({ now: Date.now() }), 30000);
  render(html`<${ErrorBoundary}><${Root} /><//>`, document.getElementById('app'));
  watchTitlebarColour();
  watchOutsideLinks();
  // A screenshot dropped on the board opens "Report a bug" with it attached.
  watchScreenshotDrops((files) => {
    const button = document.querySelector('[aria-label="Report a bug"]');
    const rect = button?.getBoundingClientRect();
    const anchor = rect ? { x: rect.left, y: rect.bottom + 4, top: rect.top - 4, right: rect.right } : {};
    store.set({ popover: { kind: 'bug', anchor, key: 'bug', files } });
  });
  // ?live=off skips the event stream: a headless screenshot never finishes while one is open.
  if (new URLSearchParams(window.location.search).get('live') === 'off') {
    store.set({ conn: 'paused' });
    loadState();
  } else {
    loadState().then(connect);
  }
}

start();
