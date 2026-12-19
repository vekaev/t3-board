// Thread list logic: views, counts, search, sorting, fork nesting, board columns.
// Pure: everything works on the /api/state payload and a context built once per change.

import {
  buildFolderTree, descendantIds, effectiveFolderIds, folderPathLabel, folderStats,
  normalizeBoard, topLevelFolderId,
} from './folders.js';
import { clockLabel, toMs } from './time.js';
import { tagLooks } from './tagLook.js';
import { QUADRANTS, priorityKey, priorityOf } from './priority.js';

export const LANES = [
  { id: 'needs-me', label: 'Needs me' },
  { id: 'stuck', label: 'Stuck' },
  { id: 'working', label: 'Working' },
  { id: 'review', label: 'In review' },
  { id: 'idle', label: 'Idle' },
  { id: 'done', label: 'Done' },
];

const LANE_RANK = new Map(LANES.map((lane, index) => [lane.id, index]));

export const SMART_VIEWS = [
  { id: 'today', label: 'Today' },
  { id: 'open', label: 'Open' },
  { id: 'needs-me', label: 'Needs me', lane: 'needs-me' },
  { id: 'stuck', label: 'Stuck', lane: 'stuck' },
  { id: 'working', label: 'Working', lane: 'working' },
  { id: 'review', label: 'In review', lane: 'review' },
  { id: 'reminders', label: 'Reminders' },
  { id: 'urgent', label: 'Urgent' },
  { id: 'priority', label: 'Priority' },
  // Open Claude Code sessions (read from ~/.claude on this Mac); not in the bar by default, so it sits under Other.
  { id: 'claude', label: 'Claude Code' },
  { id: 'unsorted', label: 'Untagged' },
  { id: 'settled', label: 'Settled' },
  { id: 'hidden', label: 'Hidden' },
];

/** Views shown in the left bar by default; the rest sit under "Other" (Settings can change it). */
export const DEFAULT_RAIL_VIEWS = ['today', 'open', 'needs-me', 'working', 'urgent', 'priority', 'reminders'];

/**
 * The left bar's views after a drag: `id` goes before `beforeId` among the shown ones (null: at the end),
 * or out of them when `beforeId` is 'other'. Returns the new `railViews` list (its order is the bar's order).
 */
export function moveRailView(chosen, id, beforeId) {
  const known = new Set(SMART_VIEWS.map((view) => view.id));
  const list = (Array.isArray(chosen) ? chosen : DEFAULT_RAIL_VIEWS).filter((item) => known.has(item) && item !== id);
  if (!known.has(id) || beforeId === 'other') return list;
  const at = beforeId ? list.indexOf(beforeId) : -1;
  return at === -1 ? [...list, id] : [...list.slice(0, at), id, ...list.slice(at)];
}

export const GROUPINGS = [
  { id: 'status', label: 'Status' },
  { id: 'stages', label: 'My stages' },
  { id: 'folder', label: 'Tag' },
  { id: 'project', label: 'Project' },
  { id: 'machine', label: 'Computer' },
  { id: 'priority', label: 'Priority' },
];

// `dir` is the order a sort starts in; `first` names what is on top for [asc, desc].
export const SORTS = [
  { id: 'activity', label: 'Last activity', dir: 'desc', first: ['Oldest first', 'Newest first'] },
  { id: 'created', label: 'Created', dir: 'desc', first: ['Oldest first', 'Newest first'] },
  { id: 'title', label: 'Title', dir: 'asc', first: ['A to Z', 'Z to A'] },
  { id: 'status', label: 'Status', dir: 'asc', first: ['Needs me first', 'Done first'] },
  { id: 'project', label: 'Project', dir: 'asc', first: ['A to Z', 'Z to A'] },
  { id: 'machine', label: 'Computer', dir: 'asc', first: ['A to Z', 'Z to A'] },
  { id: 'folder', label: 'Tag', dir: 'asc', first: ['A to Z', 'Z to A'] },
  { id: 'reminder', label: 'Reminder', dir: 'asc', first: ['Soonest first', 'Latest first'] },
  { id: 'priority', label: 'Priority', dir: 'asc', first: ['Highest first', 'Lowest first'] },
  { id: 'deadline', label: 'Deadline', dir: 'asc', first: ['Soonest first', 'Latest first'] },
];

/** The direction a sort runs in: the one asked for, else the sort's own. */
export function sortDirection(sort, dir) {
  if (dir === 'asc' || dir === 'desc') return dir;
  return SORTS.find((item) => item.id === sort)?.dir ?? 'desc';
}

/** What is on top, in words ("Newest first"). */
export function sortDirectionLabel(sort, dir) {
  const item = SORTS.find((entry) => entry.id === sort) ?? SORTS[0];
  return item.first[sortDirection(item.id, dir) === 'asc' ? 0 : 1];
}

export const INBOX = '__inbox__';
export const NO_FOLDER = '__none__';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// ---------- context ----------

/** Everything derived from one state snapshot; build once, pass around. */
export function buildContext({ threads, projects, board, tagEmoji = true, now = null } = {}) {
  const safeBoard = normalizeBoard(board);
  const list = Array.isArray(threads) ? threads.filter((thread) => thread && thread.id != null) : [];
  const threadsById = new Map(list.map((thread) => [thread.id, thread]));
  const projectList = Array.isArray(projects) ? projects : [];
  const projectsById = new Map(projectList.map((project) => [project.id, project]));
  const tree = buildFolderTree(safeBoard);
  // foldersOf: every folder (tag) a thread shows in. folderOf: the first of them, or null.
  const foldersOf = new Map();
  const folderOf = new Map();
  for (const thread of list) {
    const ids = effectiveFolderIds(thread, { board: safeBoard, tree, threadsById });
    foldersOf.set(thread.id, ids);
    folderOf.set(thread.id, ids[0] ?? null);
  }
  const notesByThread = new Map();
  for (const note of safeBoard.notes) {
    if (note.deletedAt) continue;
    const entry = notesByThread.get(note.threadId) ?? { total: 0, open: 0 };
    entry.total += 1;
    if (!note.done) entry.open += 1;
    notesByThread.set(note.threadId, entry);
  }
  // looks: each tag's colour and emoji (chosen, or worked out here).
  const looks = tagLooks(safeBoard, { guess: tagEmoji });
  // now: the time urgency is judged at (a close deadline makes a session urgent); null = right now.
  return { board: safeBoard, threads: list, threadsById, projects: projectList, projectsById, tree, folderOf, foldersOf, notesByThread, looks, now };
}

export function metaOf(thread, ctx) {
  return ctx.board.threads[thread.id] ?? {};
}

/** A session's priority: importance, urgent or not, deadline, and its box. See lib/priority.js. */
export function priorityFor(thread, ctx) {
  return priorityOf(ctx.board.threads[thread.id], ctx.now ?? Date.now());
}

/** When the owner asked to be reminded of this session, in ms; null for no reminder. */
export function remindAtMs(thread, ctx) {
  return toMs(ctx.board.threads[thread.id]?.remindAt);
}

export function reminderDue(thread, ctx, now = Date.now()) {
  const at = remindAtMs(thread, ctx);
  return at != null && at <= now;
}

/** Ids of sessions whose reminder time has come (hidden ones left out). */
export function dueReminderIds(ctx, now = Date.now()) {
  return ctx.threads.filter((thread) => !isHidden(thread, ctx) && reminderDue(thread, ctx, now)).map((thread) => thread.id);
}

export function isHidden(thread, ctx) {
  return Boolean(ctx.board.threads[thread.id]?.hidden);
}

export function isSettled(thread) {
  return thread.lane === 'done' || thread.section === 'settled';
}

/**
 * Whether T3 Code owns the session, so the board may ask it to settle, rename, pin, send or open it.
 * A Claude Code session (`source: 'claude'`, read from ~/.claude) is only read: those actions are hidden for it,
 * except Settle / Unsettle, which the board keeps in its own data for them (see settleBy).
 */
export function t3Owned(thread) {
  return thread?.source !== 'claude';
}

/**
 * Who settles a session: 'board' for a Claude Code chat (this Mac's or another Mac's: the mark lives in the board's
 * own data, Claude Code is never changed), 't3' for a T3 Code session on this computer (T3 Code's own Settle), 'far'
 * for a T3 Code session on another computer (that computer's sender settles it there, through its own T3 Code; see
 * farSettle), null when there is no session.
 */
export function settleBy(thread) {
  if (!thread) return null;
  if (!t3Owned(thread)) return 'board';
  return thread.machine?.local === false ? 'far' : 't3';
}

/**
 * Whether a T3 Code session on another computer can be settled now: `{ ok, why }`, from that computer's entry in
 * `/api/state.machines` (`settle`, worked out by the server from its sender: fresh, able to settle, T3 Code answering
 * there). Without one (an older board), it cannot.
 */
export function farSettle(thread, machines) {
  const machine = (machines ?? []).find((item) => item.id === thread?.machine?.id);
  if (machine?.settle?.ok === true) return { ok: true, why: null };
  const name = shortMachineName(thread?.machine?.name ?? '') || 'another computer';
  return { ok: false, why: machine?.settle?.why || `on ${name}: settle it in T3 Code there` };
}

/**
 * Whether Settle / Unsettle can act on all these sessions now: `{ ok, why }` (`why` a short reason, or null).
 * A Claude Code chat needs nothing; a T3 Code session here needs T3 Code to answer (`t3Ok`); one on another computer
 * needs that computer's sender (`machines`, from /api/state; see farSettle).
 */
export function settleState(threads, t3Ok = true, machines = null) {
  const list = (threads ?? []).filter(Boolean);
  if (list.length === 0) return { ok: false, why: null };
  for (const thread of list) {
    if (settleBy(thread) !== 'far') continue;
    const far = farSettle(thread, machines);
    if (!far.ok) return far;
  }
  if (list.some((thread) => settleBy(thread) === 't3') && t3Ok === false) return { ok: false, why: 'T3 Code not reachable' };
  return { ok: true, why: null };
}

/**
 * Where a Settle / Unsettle happened, for the toast: ' in T3 Code', ' on the board' (Claude Code chats),
 * ' in T3 Code on <Mac>' (another computer's sessions, all on one), or '' when mixed.
 */
export function settleWhere(threads) {
  const list = (threads ?? []).filter(Boolean);
  const by = new Set(list.map(settleBy));
  if (by.size !== 1) return '';
  if (by.has('far')) {
    const names = new Set(list.map((thread) => shortMachineName(thread.machine?.name ?? '')));
    return names.size === 1 && [...names][0] ? ` in T3 Code on ${[...names][0]}` : ' in T3 Code';
  }
  return by.has('board') ? ' on the board' : by.has('t3') ? ' in T3 Code' : '';
}

/**
 * Whether opening the session may follow its link on the computer the page is on (`viewer` from /api/state).
 * A phone never does (T3 Code and the Claude app run on a Mac); no link, nothing to follow. A T3 Code session opens
 * as before (T3 Code says where it lives). A Claude Code chat only when the page is on the Mac it lives on:
 * `claude://resume` would otherwise open it on the wrong Mac, or nowhere. An unknown viewer (null) opens none.
 */
export function canOpenHere(thread, viewer, phone = false) {
  if (phone || !thread?.openUrl) return false;
  if (t3Owned(thread)) return true;
  const here = viewer?.machineId ?? null;
  return here !== null && here === (thread.machine?.id ?? null);
}

/**
 * The Mac a Claude Code chat lives on when the page is not on it ("On <Mac>", "Answer it on <Mac>"); null when
 * it opens here, or for a T3 Code session. A phone gets null too: it has its own words ("on the Mac").
 */
export function livesOn(thread, viewer, phone = false) {
  if (phone || t3Owned(thread) || canOpenHere(thread, viewer, phone)) return null;
  return thread?.machine?.name || 'another Mac';
}

/**
 * What a row of a Claude Code chat from another Mac shows: `chip` (that Mac's short name; null for chats of the
 * board's own Mac and for T3 Code sessions) and `asOf` ("as of 14:02" while that Mac is not heard from; else '').
 */
export function elsewhereMarks(thread, now = Date.now()) {
  const far = !t3Owned(thread) && thread?.machine?.local === false;
  return {
    chip: far ? shortMachineName(thread.machine.name) || 'another Mac' : null,
    asOf: thread?.asOf ? `as of ${clockLabel(thread.asOf, now)}` : '',
  };
}

export function isOpen(thread, ctx) {
  return !isSettled(thread) && !isHidden(thread, ctx);
}

export function needsAttention(thread) {
  return thread.lane === 'needs-me' || thread.lane === 'stuck';
}

export function projectTitle(thread, ctx) {
  return ctx.projectsById.get(thread.projectId)?.title ?? '';
}

/** The path of every tag a thread carries: ["Harbor / UI", "Harbor / Integration"]. */
export function folderLabels(thread, ctx) {
  return (ctx.foldersOf.get(thread.id) ?? []).map((id) => folderPathLabel(id, ctx.tree)).filter(Boolean);
}

/** All of a thread's tags in one line (empty when it has none). */
export function folderLabel(thread, ctx) {
  return folderLabels(thread, ctx).join(', ');
}

// ---------- views and filters ----------

export function sameView(a, b) {
  return Boolean(a && b) && a.type === b.type && a.id === b.id;
}

function viewTest(view, ctx, showSettled) {
  const type = view?.type ?? 'smart';
  if (type === 'folder') {
    const inside = descendantIds(view.id, ctx.tree);
    return (t) => !isHidden(t, ctx) && (showSettled || !isSettled(t)) && (ctx.foldersOf.get(t.id) ?? []).some((id) => inside.has(id));
  }
  if (type === 'machine') {
    return (t) => !isHidden(t, ctx) && (showSettled || !isSettled(t)) && machineId(t) === view.id;
  }
  if (type === 'project') {
    return (t) => !isHidden(t, ctx) && (showSettled || !isSettled(t)) && t.projectId === view.id;
  }
  const smart = SMART_VIEWS.find((item) => item.id === view?.id) ?? SMART_VIEWS[0];
  if (smart.id === 'hidden') return (t) => isHidden(t, ctx);
  if (smart.id === 'settled') return (t) => isSettled(t) && !isHidden(t, ctx);
  if (smart.id === 'reminders') return (t) => !isHidden(t, ctx) && remindAtMs(t, ctx) != null;
  if (smart.id === 'urgent') return (t) => !isHidden(t, ctx) && !isSettled(t) && priorityFor(t, ctx).urgent;
  if (smart.id === 'priority') return (t) => !isHidden(t, ctx) && !isSettled(t) && priorityFor(t, ctx).any;
  if (smart.lane) return (t) => !isHidden(t, ctx) && t.lane === smart.lane;
  const open = (t) => !isHidden(t, ctx) && (showSettled || !isSettled(t));
  if (smart.id === 'unsorted') return (t) => open(t) && ctx.folderOf.get(t.id) == null;
  if (smart.id === 'claude') return (t) => open(t) && !t3Owned(t);
  return open;
}

/** Does the "Settled" switch change anything for this view? */
export function settledToggleApplies(view) {
  if ((view?.type ?? 'smart') !== 'smart') return true;
  return view.id === 'open' || view.id === 'unsorted' || view.id === 'claude';
}

export function searchText(thread, ctx) {
  const parts = [
    thread.title, projectTitle(thread, ctx), thread.branch, folderLabel(thread, ctx),
    metaOf(thread, ctx).nextAction,
    ...(thread.tickets ?? []).map((ticket) => ticket?.id),
    ...(metaOf(thread, ctx).tickets ?? []),
    ...(thread.prs ?? []).map((pr) => (pr?.number != null ? `#${pr.number}` : '')),
  ];
  return parts.filter(Boolean).join('\n').toLowerCase();
}

/** Every word of the query must appear somewhere in the thread's searchable text. */
export function matchesQuery(thread, query, ctx) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const text = searchText(thread, ctx);
  return words.every((word) => text.includes(word));
}

/** `filter = { view, showSettled, projectIds, query }` */
export function filterThreads(threads, filter, ctx) {
  const { view, showSettled = false, projectIds = [], query = '' } = filter ?? {};
  const test = viewTest(view, ctx, showSettled);
  const projects = new Set(projectIds);
  return threads.filter((thread) => test(thread)
    && (projects.size === 0 || projects.has(thread.projectId))
    && matchesQuery(thread, query, ctx));
}

/** Counts for the rail's smart views. Lane views and Open never count settled or hidden sessions. */
export function viewCounts(ctx) {
  const counts = Object.fromEntries(SMART_VIEWS.map((view) => [view.id, 0]));
  for (const thread of ctx.threads) {
    if (isHidden(thread, ctx)) { counts.hidden += 1; continue; }
    if (remindAtMs(thread, ctx) != null) counts.reminders += 1;
    if (isSettled(thread)) { counts.settled += 1; continue; }
    counts.open += 1;
    const priority = priorityFor(thread, ctx);
    if (priority.urgent) counts.urgent += 1;
    if (priority.any) counts.priority += 1;
    if (ctx.folderOf.get(thread.id) == null) counts.unsorted += 1;
    if (!t3Owned(thread)) counts.claude += 1;
    const lane = SMART_VIEWS.find((view) => view.lane === thread.lane);
    if (lane) counts[lane.id] += 1;
  }
  return counts;
}

/** The computer a session lives on, as an id; sessions from before computers were told apart share one. */
export function machineId(thread) {
  return thread.machine?.id ?? 'local';
}

export function machineName(thread) {
  return thread.machine?.name ?? '';
}

/** A computer's name without the owner in front: "Anna's MacBook Pro (2)" -> "MacBook Pro (2)". For tight places. */
export function shortMachineName(name) {
  const text = String(name ?? '').trim();
  const short = text.replace(/^\S+['’]s\s+/u, '');
  return short || text;
}

/** Open sessions per computer id. */
export function machineCounts(ctx) {
  const counts = new Map();
  for (const thread of ctx.threads) {
    if (!isOpen(thread, ctx)) continue;
    counts.set(machineId(thread), (counts.get(machineId(thread)) ?? 0) + 1);
  }
  return counts;
}

/** Open sessions per project id. */
export function projectCounts(threads, ctx) {
  const counts = new Map();
  for (const thread of threads) {
    if (!isOpen(thread, ctx)) continue;
    counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1);
  }
  return counts;
}

/** Per folder: open sessions inside (subfolders included) and an attention flag. */
export function folderCounts(ctx) {
  const open = ctx.threads.filter((thread) => isOpen(thread, ctx));
  return folderStats(ctx.tree, open, ctx.foldersOf, needsAttention);
}

/**
 * The projects the rail lists: the ones with open sessions, plus the one being looked at.
 * `{ shown, hiddenCount }`; with `showEmpty` every project is shown.
 */
export function railProjects(projects, counts, { showEmpty = false, currentId = null } = {}) {
  const shown = showEmpty ? projects : projects.filter((project) => (counts.get(project.id) ?? 0) > 0 || project.id === currentId);
  return { shown, hiddenCount: projects.length - shown.length };
}

/** How many of `threads` belong to each project: `[{ project, count }]` in project order, empty ones left out. */
export function projectBreakdown(threads, ctx) {
  const counts = new Map();
  for (const thread of threads) counts.set(thread.projectId, (counts.get(thread.projectId) ?? 0) + 1);
  const known = ctx.projects.filter((project) => counts.has(project.id)).map((project) => ({ project, count: counts.get(project.id) }));
  const unknown = [...counts.keys()].filter((id) => !ctx.projectsById.has(id))
    .map((id) => ({ project: { id, title: 'Unknown project' }, count: counts.get(id) }));
  return [...known, ...unknown];
}

// ---------- sorting ----------

export function activityMs(thread) {
  return toMs(thread.lastActivityAt) ?? toMs(thread.updatedAt) ?? toMs(thread.createdAt) ?? 0;
}

function byActivity(a, b) {
  return activityMs(b) - activityMs(a) || String(a.id).localeCompare(String(b.id));
}

function laneRank(thread) {
  return LANE_RANK.get(thread.lane) ?? LANES.length;
}

// What each sort compares: a number or a text; null means "has none" and always goes last.
const SORT_KEYS = {
  activity: (thread) => activityMs(thread),
  created: (thread) => toMs(thread.createdAt) ?? 0,
  title: (thread) => thread.title || null,
  status: (thread) => laneRank(thread),
  project: (thread, ctx) => (ctx ? projectTitle(thread, ctx) || null : null),
  machine: (thread) => machineName(thread) || null,
  folder: (thread, ctx) => (ctx ? folderLabel(thread, ctx) || null : null),
  reminder: (thread, ctx) => (ctx ? remindAtMs(thread, ctx) : null),
  priority: (thread, ctx) => (ctx ? priorityKey(priorityFor(thread, ctx)) : null),
  deadline: (thread, ctx) => (ctx ? priorityFor(thread, ctx).dueAt : null),
};

/**
 * `options = { dir, ctx }`: `dir` is 'asc' or 'desc' (left out: the sort's own order);
 * `ctx` is needed by the project, folder and reminder sorts. Ties fall back to last activity.
 */
export function sortThreads(threads, sort = 'activity', options = {}) {
  const id = SORT_KEYS[sort] ? sort : 'activity';
  const sign = sortDirection(id, options.dir) === 'asc' ? 1 : -1;
  const keyed = threads.map((thread) => ({ thread, key: SORT_KEYS[id](thread, options.ctx) }));
  keyed.sort((a, b) => {
    if (a.key === null || b.key === null) return (a.key === null) - (b.key === null) || byActivity(a.thread, b.thread);
    const order = typeof a.key === 'string' ? collator.compare(a.key, String(b.key)) : a.key - b.key;
    return sign * order || byActivity(a.thread, b.thread);
  });
  return keyed.map((item) => item.thread);
}

// ---------- forks ----------

// The thread a fork hangs under in a list: its nearest visible ancestor, else its visible root.
function visibleSource(thread, visible, ctx) {
  const seen = new Set([thread.id]);
  let id = thread.parentThreadId ?? null;
  while (id != null && !seen.has(id)) {
    if (visible.has(id)) return id;
    seen.add(id);
    id = ctx.threadsById.get(id)?.parentThreadId ?? null;
  }
  const rootId = thread.rootThreadId ?? null;
  return rootId != null && rootId !== thread.id && visible.has(rootId) ? rootId : null;
}

/**
 * Keeps the given order but puts each fork right under its source when both
 * are in the list: `[{ thread, depth }]`.
 */
export function nestForks(threads, ctx) {
  const visible = new Set(threads.map((thread) => thread.id));
  const children = new Map();
  const tops = [];
  for (const thread of threads) {
    const sourceId = visibleSource(thread, visible, ctx);
    if (sourceId == null) tops.push(thread);
    else children.set(sourceId, [...(children.get(sourceId) ?? []), thread]);
  }
  const rows = [];
  const placed = new Set();
  const place = (thread, depth) => {
    if (placed.has(thread.id)) return;
    placed.add(thread.id);
    rows.push({ thread, depth });
    for (const child of children.get(thread.id) ?? []) place(child, depth + 1);
  };
  tops.forEach((thread) => place(thread, 0));
  // Threads that only point at each other have no top; show them flat rather than lose them.
  threads.forEach((thread) => place(thread, 0));
  return rows;
}

/**
 * Rows for the list, strictly in the given (sorted) order: `[{ thread, depth: 0, forkOf }]`.
 * A fork is not moved under its source, because that breaks the sort the owner asked for;
 * it carries the title of the session it was forked from instead.
 */
export function listRows(threads, ctx) {
  return threads.map((thread) => {
    const sourceId = thread.parentThreadId ?? (thread.rootThreadId !== thread.id ? thread.rootThreadId : null) ?? null;
    const source = sourceId != null ? ctx.threadsById.get(sourceId) : null;
    const isFork = Boolean(thread.isFork) || source != null;
    return { thread, depth: 0, forkOf: isFork ? (source?.title || 'another session') : null };
  });
}

// How the list can be cut into sections. "machine" is what T3 Code's own sidebar does first.
export const LIST_GROUPS = [
  { id: 'machine', label: 'Computer' },
  { id: 'project', label: 'Project' },
  { id: 'folder', label: 'Tag' },
  { id: 'status', label: 'Status' },
  { id: 'priority', label: 'Priority' },
  { id: 'none', label: 'None' },
];

/**
 * The sorted list cut into sections: `[{ key, title, threads }]`, each keeping the sort order.
 * Sections come in a fixed order: this computer first, then the others by name; projects as the
 * rail lists them; tags by name with "No tag" last; statuses from "Needs me" to "Done".
 * A session with several tags sits under its first one, so every session shows once.
 */
export function groupThreads(threads, by, ctx) {
  if (by === 'machine') {
    const groups = new Map();
    for (const thread of threads) {
      const key = machineId(thread);
      if (!groups.has(key)) groups.set(key, { key, title: machineName(thread) || 'This computer', local: thread.machine?.local !== false, threads: [] });
      groups.get(key).threads.push(thread);
    }
    return [...groups.values()].sort((a, b) => (b.local - a.local) || collator.compare(a.title, b.title));
  }
  if (by === 'project') {
    return projectBreakdown(threads, ctx).map(({ project }) => ({
      key: String(project.id), title: project.title || 'No project', threads: threads.filter((thread) => thread.projectId === project.id),
    }));
  }
  if (by === 'folder') {
    const groups = new Map();
    for (const thread of threads) {
      const title = folderLabels(thread, ctx)[0] ?? '';
      const key = (ctx.foldersOf.get(thread.id) ?? [])[0] ?? NO_FOLDER;
      if (!groups.has(key)) groups.set(key, { key, title: title || 'No tag', none: !title, threads: [] });
      groups.get(key).threads.push(thread);
    }
    return [...groups.values()].sort((a, b) => (a.none - b.none) || collator.compare(a.title, b.title));
  }
  if (by === 'priority') {
    return QUADRANTS.map((box) => ({
      key: box.id, title: `${box.label} · ${box.hint.toLowerCase()}`, threads: threads.filter((thread) => priorityFor(thread, ctx).quadrant === box.id),
    })).filter((group) => group.threads.length > 0);
  }
  if (by === 'status') {
    return LANES.map((lane) => ({
      key: lane.id, title: lane.label, threads: threads.filter((thread) => (LANE_RANK.has(thread.lane) ? thread.lane : 'idle') === lane.id),
    })).filter((group) => group.threads.length > 0);
  }
  return threads.length > 0 ? [{ key: 'all', title: '', threads }] : [];
}

/** Root thread id -> the listed members of that fork family (families of one are left out). */
export function forkFamilies(ctx) {
  const families = new Map();
  for (const thread of ctx.threads) {
    const rootId = thread.rootThreadId ?? thread.id;
    families.set(rootId, [...(families.get(rootId) ?? []), thread]);
  }
  return new Map([...families].filter(([, members]) => members.length > 1));
}

// ---------- board ----------

// One number line for a stage column: a card's own stageOrder when it has one,
// else minus the minutes since 1970 of its last activity (recent first). A drop
// picks a number between its neighbours, so one write is always enough.
export function stageSortKey(thread, ctx) {
  const order = metaOf(thread, ctx).stageOrder;
  return Number.isFinite(order) ? order : -activityMs(thread) / 60000;
}

function byStageKey(ctx) {
  return (a, b) => stageSortKey(a, ctx) - stageSortKey(b, ctx) || byActivity(a, b);
}

export function stageOf(thread, ctx) {
  const stage = metaOf(thread, ctx).stage ?? null;
  return stage !== null && ctx.board.stages.some((item) => item.id === stage) ? stage : null;
}

/**
 * The stageOrder for cards dropped into a column before the card `beforeId`
 * (null = at the end). `column` is the column's threads in display order.
 */
export function dropStageOrder(column, movingIds, beforeId, ctx, now = Date.now()) {
  const moving = new Set(movingIds);
  const rest = column.filter((thread) => !moving.has(thread.id));
  const found = beforeId == null ? -1 : rest.findIndex((thread) => thread.id === beforeId);
  const index = found === -1 ? rest.length : found;
  const prev = rest[index - 1];
  const next = rest[index];
  if (!prev && !next) return -toMs(now) / 60000;
  if (!prev) return stageSortKey(next, ctx) - 1;
  if (!next) return stageSortKey(prev, ctx) + 1;
  return (stageSortKey(prev, ctx) + stageSortKey(next, ctx)) / 2;
}

/** The stageOrder that puts cards at the top of a stage (used by the stage picker). */
export function topStageOrder(stageId, movingIds, ctx, now = Date.now()) {
  const column = ctx.threads.filter((thread) => stageOf(thread, ctx) === stageId).sort(byStageKey(ctx));
  const first = column.find((thread) => !movingIds.includes(thread.id));
  return dropStageOrder(column, movingIds, first?.id ?? null, ctx, now);
}

/**
 * Columns for the board: `[{ id, title, threads, kind, target, automatic, canDrop, fixed }]`.
 * `target` is what a drop writes: a stage id (or null) or a folder id (or null).
 */
export function boardColumns(threads, groupBy, ctx) {
  if (groupBy === 'stages') {
    const stages = [{ id: null, name: 'Inbox' }, ...ctx.board.stages];
    return stages.map((stage) => ({
      id: stage.id ?? INBOX,
      title: stage.name,
      kind: 'stage',
      target: stage.id,
      fixed: stage.id === null,
      canDrop: true,
      automatic: false,
      threads: threads.filter((thread) => stageOf(thread, ctx) === stage.id).sort(byStageKey(ctx)),
    }));
  }
  if (groupBy === 'folder') {
    const topsOf = (thread) => {
      const tops = new Set((ctx.foldersOf.get(thread.id) ?? []).map((id) => topLevelFolderId(id, ctx.tree)));
      return tops.size > 0 ? tops : new Set([null]);
    };
    const columns = [{ id: null, name: 'No tag' }, ...ctx.tree.roots.map((node) => node.folder)];
    return columns.map((folder) => ({
      id: folder.id ?? NO_FOLDER,
      title: folder.name,
      kind: 'folder',
      target: folder.id,
      color: folder.color ?? null,
      fixed: folder.id === null,
      canDrop: true,
      automatic: false,
      // A session with tags under two top-level tags shows in both columns.
      threads: threads.filter((thread) => topsOf(thread).has(folder.id)),
    }));
  }
  if (groupBy === 'priority') {
    // The four boxes. A card dropped on one gets what that box asks for (see quadrantPatch).
    return QUADRANTS.map((box) => ({
      id: box.id,
      title: box.label,
      hint: box.hint,
      kind: 'quadrant',
      target: box.id,
      canDrop: true,
      automatic: false,
      threads: threads.filter((thread) => priorityFor(thread, ctx).quadrant === box.id),
    }));
  }
  if (groupBy === 'machine') {
    const names = new Map();
    for (const thread of threads) if (!names.has(machineId(thread))) names.set(machineId(thread), machineName(thread) || 'This computer');
    return [...names].sort((a, b) => collator.compare(a[1], b[1])).map(([id, title]) => ({
      id: String(id),
      title,
      kind: 'machine',
      target: id,
      canDrop: false,
      automatic: false,
      threads: threads.filter((thread) => machineId(thread) === id),
    }));
  }
  if (groupBy === 'project') {
    return projectBreakdown(threads, ctx).map(({ project }) => ({
      id: String(project.id),
      title: project.title,
      kind: 'project',
      target: project.id,
      canDrop: false,
      automatic: false,
      threads: threads.filter((thread) => thread.projectId === project.id),
    }));
  }
  return LANES.map((lane) => ({
    id: lane.id,
    title: lane.label,
    kind: 'lane',
    target: lane.id,
    canDrop: false,
    automatic: true,
    threads: threads.filter((thread) => (LANE_RANK.has(thread.lane) ? thread.lane : 'idle') === lane.id),
  }));
}

// ---------- labels ----------

const STUCK_LABELS = { failed: 'Failed', limited: 'Limit hit', working: 'Stalled' };

/** The short words next to the status dot. */
export function statusLabel(thread) {
  switch (thread.lane) {
    case 'done': return 'Settled';
    case 'needs-me':
      if (thread.status === 'approval') return 'Approval';
      return thread.status === 'input' ? 'Question' : 'Asked you';
    case 'stuck': return STUCK_LABELS[thread.status] ?? 'Stuck';
    case 'working': return thread.status === 'waiting' ? 'Waiting' : 'Working';
    case 'review': return 'In review';
    default:
      if (thread.section === 'snoozed') return 'Snoozed';
      if (thread.status === 'ready') return thread.unread ? 'Finished' : 'Ready';
      return 'Idle';
  }
}

/** The one line that says why a thread is stuck or needs the owner; null otherwise. */
export function reasonLine(thread) {
  if (thread.lane === 'done') return null;
  if (thread.needsMe) return thread.needsMe.question || thread.needsMe.reason || null;
  if (thread.stuck) return thread.stuck.reason || null;
  return null;
}

/** failing | changes | review | approved | draft | merged | closed */
/**
 * A preview link in words: `{ kind: 'Page' | 'API', address (host and path, no "https://"), from ("repo #12" or '') }`.
 * The path is kept: two links on one host differ only there.
 */
export function previewWords(item) {
  const address = String(item?.url ?? '').replace(/^https:\/\//, '').replace(/\/$/, '') || String(item?.host ?? '');
  const repo = typeof item?.repo === 'string' ? item.repo.split('/').at(-1) : '';
  const from = item?.pr != null ? `${repo ? `${repo} ` : ''}#${item.pr}` : '';
  return { kind: item?.kind === 'api' ? 'API' : 'Page', address, from };
}

export function prTone(pr) {
  if (!pr) return 'review';
  if (pr.state === 'merged') return 'merged';
  if (pr.state === 'closed') return 'closed';
  if (pr.checks === 'failing' || pr.mergeable === 'conflicting') return 'failing';
  if (pr.review === 'changes_requested') return 'changes';
  if (pr.isDraft) return 'draft';
  if (pr.review === 'approved' && pr.checks !== 'pending') return 'approved';
  return 'review';
}

const REVIEW_WORDS = { approved: 'approved', changes_requested: 'changes requested', review_required: 'review required' };

/**
 * A PR's state as lines for its hover card: `[{ label, text, tone: 'good' | 'bad' | 'wait' | 'plain' }]`.
 */
export function prStatusLines(pr) {
  if (!pr) return [];
  const lines = [];
  const state = pr.state === 'merged' ? ['Merged', 'good'] : pr.state === 'closed' ? ['Closed', 'plain'] : pr.isDraft ? ['Draft', 'plain'] : ['Open', 'plain'];
  lines.push({ label: 'State', text: state[0], tone: state[1] });
  if (pr.state === 'open' || pr.state == null) {
    const checks = { passing: ['Passing', 'good'], failing: ['Failing', 'bad'], pending: ['Running', 'wait'] }[pr.checks];
    lines.push({ label: 'Checks', text: checks?.[0] ?? 'None reported', tone: checks?.[1] ?? 'plain' });
    const review = {
      approved: ['Approved', 'good'], changes_requested: ['Changes requested', 'bad'], review_required: ['Waiting for review', 'wait'],
    }[pr.review];
    lines.push({ label: 'Review', text: review?.[0] ?? 'None yet', tone: review?.[1] ?? 'plain' });
    if (pr.mergeable === 'conflicting') lines.push({ label: 'Merge', text: 'Has conflicts', tone: 'bad' });
    else if (pr.mergeable === 'mergeable') lines.push({ label: 'Merge', text: 'No conflicts', tone: 'good' });
  }
  return lines;
}

/** The PR's state in words, for tooltips and the detail panel: ["Draft", "checks failing", ...]. */
export function prWords(pr) {
  if (!pr) return [];
  const words = [];
  if (pr.state === 'merged') words.push('Merged');
  else if (pr.state === 'closed') words.push('Closed');
  else words.push(pr.isDraft ? 'Draft' : 'Open');
  if (pr.state === 'open' || pr.state == null) {
    if (pr.checks) words.push(`checks ${pr.checks}`);
    if (pr.review && REVIEW_WORDS[pr.review]) words.push(REVIEW_WORDS[pr.review]);
    if (pr.mergeable === 'conflicting') words.push('has conflicts');
  }
  return words;
}

const TICKET_TONES = {
  triage: 'triage', backlog: 'todo', unstarted: 'todo', started: 'started', completed: 'done', canceled: 'canceled',
};

/** triage | todo | started | done | canceled | unknown */
export function ticketTone(ticket) {
  return TICKET_TONES[ticket?.stateType] ?? 'unknown';
}

const TICKET_ID = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;

/** "web-12 " -> "WEB-12"; null when it does not look like a ticket id. */
export function cleanTicketId(value) {
  const id = String(value ?? '').trim().toUpperCase();
  return TICKET_ID.test(id) ? id : null;
}

// Starred sessions (the board's own star, not T3 Code's pin), in the order they were starred.
// Shown above every view, whatever the filter, settled and hidden ones too: a star means "always at hand".
export function starredThreads(ctx) {
  const out = [];
  for (const thread of ctx.threads) {
    const at = ctx.board.threads[thread.id]?.starredAt;
    if (at) out.push([at, thread]);
  }
  return out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([, thread]) => thread);
}

export function isStarred(thread, ctx) {
  return Boolean(ctx.board.threads[thread.id]?.starredAt);
}
