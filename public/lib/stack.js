// The Today stack, worked out for the page. Pure: takes the board, the page context and the clock.
//
// A task is a session (`thread`), a Linear ticket (`ticket`) or a line of text (`todo`). A ticket or a
// to-do can be tied to a session later: by hand (`threadId`), or, for a ticket, by itself when a
// session's branch names that ticket. A task can sit under another one (`parentId`), to any depth: the list
// keeps one flat order and the tree is read from it (a task's subtasks are the items naming it, in list
// order). The first open task with no open subtasks is the one being worked on now.

import { activityMs, isSettled } from './threads.js';

const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** A new task's id, chosen here so a quick second change names the same task (the server keeps it). */
export function newTaskId(random = Math.random) {
  return `k_${Math.floor(random() * 36 ** 8).toString(36).padStart(8, '0')}`;
}

/** The session a task is about: its own, the one tied to it, or for a ticket a session whose branch names it. */
export function taskThread(item, ctx) {
  if (item.threadId) return ctx.threadsById.get(item.threadId) ?? null;
  if (item.kind !== 'ticket' || !item.ticketId) return null;
  let best = null;
  for (const thread of ctx.threads) {
    if (!(thread.tickets ?? []).some((ticket) => ticket?.id === item.ticketId)) continue;
    // An open session before a settled one, then the latest.
    if (!best || (isSettled(best) && !isSettled(thread))
      || (isSettled(best) === isSettled(thread) && activityMs(thread) > activityMs(best))) best = thread;
  }
  return best;
}

/** `{ byId, kids, roots }`: the tree read from the flat list. A parent that is not on the list counts as none. */
export function stackTree(stack) {
  const list = stack ?? [];
  const byId = new Map(list.map((item) => [item.id, item]));
  const kids = new Map();
  const roots = [];
  for (const item of list) {
    const parent = item.parentId && item.parentId !== item.id && byId.has(item.parentId) ? item.parentId : null;
    if (!parent) { roots.push(item); continue; }
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(item);
  }
  return { byId, kids, roots };
}

/**
 * The stack as rows: `{ item, thread, ticket, title, open, done, now, fromYesterday, depth, kids, kidsDone,
 * folded }`. `open`: the open tasks as a tree, read top to bottom (a ticked-off subtask of an open task stays
 * in place, ticked); `done`: tasks ticked off today with no open task above them, newest first, each with its
 * subtasks. `tickets` maps a ticket id to what Linear said; `folded` is a set of task ids whose subtasks are hidden.
 */
export function stackRows(board, ctx, { tickets = new Map(), now = Date.now(), folded = new Set() } = {}) {
  const today = dayStart(now);
  const { kids, roots } = stackTree(board?.stack);
  const makeRow = (item, depth, above) => {
    const thread = taskThread(item, ctx);
    const ticket = item.ticketId ? tickets.get(item.ticketId) ?? null : null;
    const title = item.kind === 'todo' ? item.text
      : item.kind === 'ticket' ? (ticket?.title ? `${item.ticketId} ${ticket.title}` : item.ticketId)
        : thread?.title || 'Session not found';
    const created = Date.parse(item.createdAt ?? '');
    const under = kids.get(item.id) ?? [];
    return {
      item, thread, ticket, title, depth,
      // The tasks above it in the tree, nearest first (a drag may not drop a task into its own subtree).
      above,
      open: !item.doneAt,
      fromYesterday: !item.doneAt && Number.isFinite(created) && created < today,
      doneToday: Boolean(item.doneAt) && Date.parse(item.doneAt) >= today,
      kids: under.length,
      kidsDone: under.filter((kid) => kid.doneAt).length,
      folded: under.length > 0 && folded.has(item.id),
    };
  };
  const walk = (item, depth, out, keepDone, above = []) => {
    const row = makeRow(item, depth, above);
    // Under an open task, ticked-off subtasks stay in place only for today.
    if (!row.open && !keepDone && !row.doneToday) return;
    out.push(row);
    if (row.folded) return;
    for (const kid of kids.get(item.id) ?? []) walk(kid, depth + 1, out, keepDone, [item.id, ...above]);
  };
  const open = [];
  for (const item of roots) if (!item.doneAt) walk(item, 0, open, false);
  const nowRow = open.find((row) => row.open && !(kids.get(row.item.id) ?? []).some((kid) => !kid.doneAt))
    ?? open.find((row) => row.open);
  if (nowRow) nowRow.now = true;
  const done = [];
  const doneRoots = roots.filter((item) => item.doneAt && Date.parse(item.doneAt) >= today)
    .sort((a, b) => Date.parse(b.doneAt) - Date.parse(a.doneAt));
  for (const item of doneRoots) walk(item, 0, done, true);
  return { open, done, openCount: (board?.stack ?? []).filter((item) => !item.doneAt).length, doneCount: (board?.stack ?? []).filter((item) => item.doneAt && Date.parse(item.doneAt) >= today).length };
}

/**
 * Where tasks come from: my open Linear tickets and open sessions that are not on the stack yet.
 * `{ tickets: [ticket], threads: [thread] }`, sessions newest first.
 */
export function stackPool(board, ctx, myTickets = []) {
  const stack = (board?.stack ?? []).filter((item) => !item.doneAt);
  const onStack = new Set(stack.map((item) => item.ticketId).filter(Boolean));
  const threadsOnStack = new Set(stack.map((item) => taskThread(item, ctx)?.id).filter(Boolean));
  const tickets = myTickets.filter((ticket) => ticket?.id && !onStack.has(ticket.id));
  const threads = ctx.threads
    .filter((thread) => !threadsOnStack.has(thread.id) && !isSettled(thread) && !ctx.board.threads[thread.id]?.hidden)
    .sort((a, b) => activityMs(b) - activityMs(a));
  return { tickets, threads };
}

/**
 * Tickets with the same first words of title fold into one entry (a batch made by an automated run reads as
 * one thing). `[{ key, tickets, title }]` in the order the first of each appeared; a fold needs `min` tickets.
 */
export function foldTickets(tickets, { words = 3, min = 3 } = {}) {
  const keyOf = (ticket) => String(ticket?.title ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, words).join(' ');
  const groups = new Map();
  for (const ticket of tickets) {
    const key = keyOf(ticket) || ticket.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(ticket);
  }
  const out = [];
  const seen = new Set();
  for (const ticket of tickets) {
    const key = keyOf(ticket) || ticket.id;
    const group = groups.get(key);
    if (group.length >= min) {
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, tickets: group, title: String(group[0].title ?? '').split(/\s+/).slice(0, words).join(' ') });
    } else {
      out.push({ key: ticket.id, tickets: [ticket], title: ticket.title });
    }
  }
  return out;
}

/** Pool entries whose words all appear in the title, id or project. */
export function poolMatches(text, query) {
  const words = String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = String(text ?? '').toLowerCase();
  return words.every((word) => haystack.includes(word));
}

// ---------- changes: each takes the stack (a list of items) and gives the new list ----------

const plain = (item) => ({ id: item.id, kind: item.kind, text: item.text ?? null, threadId: item.threadId ?? null, ticketId: item.ticketId ?? null, doneAt: item.doneAt ?? null, parentId: item.parentId ?? null });

/** The ids of a task and everything under it. */
function subtree(list, id) {
  const { kids } = stackTree(list);
  const out = [];
  const walk = (at) => { out.push(at); for (const kid of kids.get(at) ?? []) walk(kid.id); };
  walk(id);
  return out;
}

/** Where a task's own subtree ends in the list: the index after its last item (for "after it"). */
function afterSubtree(list, id) {
  const ids = new Set(subtree(list, id));
  let last = list.findIndex((item) => item.id === id);
  list.forEach((item, index) => { if (ids.has(item.id)) last = Math.max(last, index); });
  return last + 1;
}

/** Index for "before `beforeId`" (null: before the first ticked-off top-level task, i.e. the end of the open ones). */
function indexBefore(list, beforeId) {
  const at = beforeId ? list.findIndex((other) => other.id === beforeId) : list.findIndex((other) => other.doneAt && !other.parentId);
  return at === -1 ? list.length : at;
}

/**
 * Puts new tasks before the task `beforeId`, as its siblings (null: at the end of the open top-level ones, or,
 * with `parentId`, as the last subtasks of that task). Skips sessions and tickets already open on the stack.
 */
export function addTasks(stack, tasks, beforeId = null, { parentId = null } = {}) {
  const list = stack.map(plain);
  const open = list.filter((item) => !item.doneAt);
  const fresh = tasks.filter((task) => !open.some((item) =>
    (task.kind === 'thread' && item.threadId === task.threadId) || (task.kind === 'ticket' && item.ticketId === task.ticketId)));
  if (fresh.length === 0) return list;
  const before = beforeId ? list.find((item) => item.id === beforeId) : null;
  const parent = before ? before.parentId : (parentId && list.some((item) => item.id === parentId) ? parentId : null);
  const index = before ? indexBefore(list, beforeId) : parent ? afterSubtree(list, parent) : indexBefore(list, null);
  return [...list.slice(0, index), ...fresh.map((task) => ({ ...plain(task), parentId: parent })), ...list.slice(index)];
}

/** Moves a task, with its subtasks, before `beforeId` as its sibling (null: to the end of the open top-level ones). */
export function moveTask(stack, id, beforeId = null) {
  const list = stack.map(plain);
  const moving = list.find((item) => item.id === id);
  if (!moving || id === beforeId) return list;
  const block = new Set(subtree(list, id));
  if (beforeId && block.has(beforeId)) return list;
  const target = beforeId ? list.find((item) => item.id === beforeId) : null;
  const parentId = target ? target.parentId : null;
  return placeBlock(list, block, { ...moving, parentId }, (rest) => indexBefore(rest, beforeId));
}

function placeBlock(list, block, head, where) {
  const items = list.filter((item) => block.has(item.id)).map((item) => (item.id === head.id ? head : item));
  const rest = list.filter((item) => !block.has(item.id));
  const index = where(rest);
  return [...rest.slice(0, index), ...items, ...rest.slice(index)];
}

/** Drag onto a task: it becomes that task's last subtask, with its own subtasks. Not into its own subtree. */
export function nestTask(stack, id, parentId) {
  const list = stack.map(plain);
  const item = list.find((other) => other.id === id);
  if (!item || !list.some((other) => other.id === parentId)) return list;
  const block = new Set(subtree(list, id));
  if (block.has(parentId)) return list;
  return placeBlock(list, block, { ...item, parentId }, (rest) => afterSubtree(rest, parentId));
}

/** One step up (-1) or down (+1) among its open siblings, with its subtasks. */
export function stepTask(stack, id, step) {
  const list = stack.map(plain);
  const item = list.find((other) => other.id === id);
  if (!item) return list;
  const { kids, roots } = stackTree(list);
  const siblings = (item.parentId && kids.has(item.parentId) ? kids.get(item.parentId) : roots).filter((other) => !other.doneAt);
  const index = siblings.findIndex((other) => other.id === id);
  const target = siblings[index + step];
  if (index === -1 || !target) return list;
  const block = new Set(subtree(list, id));
  // Up: before the sibling above. Down: right after the sibling below and its subtasks.
  return placeBlock(list, block, item, (rest) => (step < 0 ? rest.findIndex((other) => other.id === target.id) : afterSubtree(rest, target.id)));
}

/** Tab: the task goes under the open sibling just above it, as its last subtask. */
export function indentTask(stack, id) {
  const list = stack.map(plain);
  const item = list.find((other) => other.id === id);
  if (!item) return list;
  const { kids, roots } = stackTree(list);
  const siblings = (item.parentId && kids.has(item.parentId) ? kids.get(item.parentId) : roots).filter((other) => !other.doneAt || other.id === id);
  const above = siblings[siblings.findIndex((other) => other.id === id) - 1];
  if (!above) return list;
  const block = new Set(subtree(list, id));
  return placeBlock(list, block, { ...item, parentId: above.id }, (rest) => afterSubtree(rest, above.id));
}

/** Shift+Tab: the task comes out from under its parent and follows it. */
export function outdentTask(stack, id) {
  const list = stack.map(plain);
  const item = list.find((other) => other.id === id);
  const parent = item?.parentId ? list.find((other) => other.id === item.parentId) : null;
  if (!parent) return list;
  const block = new Set(subtree(list, id));
  return placeBlock(list, block, { ...item, parentId: parent.parentId ?? null }, (rest) => afterSubtree(rest, parent.id));
}

/**
 * Ticks a task off with its open subtasks (a top-level one moves after the open ones), or back on: then the
 * tasks above it open again too, and a top-level one returns to the end of the open ones.
 */
export function setTaskDone(stack, id, doneAt) {
  let list = stack.map(plain);
  const item = list.find((other) => other.id === id);
  if (!item) return list;
  if (doneAt) {
    const block = new Set(subtree(list, id));
    list = list.map((other) => (block.has(other.id) && !other.doneAt ? { ...other, doneAt } : other));
    if (item.parentId && list.some((other) => other.id === item.parentId)) return list;
    return placeBlock(list, block, list.find((other) => other.id === id), (rest) => rest.length);
  }
  const reopen = new Set([id]);
  for (let at = item.parentId; at && !reopen.has(at);) { reopen.add(at); at = list.find((other) => other.id === at)?.parentId ?? null; }
  list = list.map((other) => (reopen.has(other.id) ? { ...other, doneAt: null } : other));
  const { byId } = stackTree(list);
  let top = list.find((other) => other.id === id);
  while (top.parentId && byId.has(top.parentId)) top = byId.get(top.parentId);
  if (!stack.find((other) => other.id === top.id)?.doneAt) return list;
  const block = new Set(subtree(list, top.id));
  return placeBlock(list, block, top, (rest) => indexBefore(rest, null));
}

/** Takes a task off; its subtasks move up to its place in the tree. */
export function removeTask(stack, id) {
  const list = stack.map(plain);
  const item = list.find((other) => other.id === id);
  if (!item) return list;
  return list.filter((other) => other.id !== id)
    .map((other) => (other.parentId === id ? { ...other, parentId: item.parentId ?? null } : other));
}

/** A to-do's new text (only to-dos have their own text). */
export function setTaskText(stack, id, text) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!words) return stack.map(plain);
  return stack.map(plain).map((item) => (item.id === id && item.kind === 'todo' ? { ...item, text: words } : item));
}

/** Ties a ticket or a to-do to a session (null unties it). */
export function linkTask(stack, id, threadId) {
  return stack.map(plain).map((item) => (item.id === id && item.kind !== 'thread' ? { ...item, threadId } : item));
}
