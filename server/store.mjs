// Our own data: $home/board.json (folders, stages, per-thread fields, notes).
// One JSON file, written atomically, with a rolling backup of earlier versions.
// Nothing is hard-deleted: folders and notes get `deletedAt`.

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const VERSION = 1;
const MAX_DEPTH = 6;
const KEEP_BACKUPS = 10;
const MAX_LIVE_FOLDERS = 500;
const MAX_LIVE_NOTES = 5000;
const MAX_STACK = 200;
// Ready messages for agents ("Send to the agent…"). Until the owner changes the list, the page shows its defaults.
const MAX_PROMPTS = 30;
const STACK_KINDS = ['todo', 'thread', 'ticket'];
// A task ticked off stays this long (the Today view lists what was done), then it is dropped.
const STACK_DONE_KEEP_MS = 14 * 86400000;
const MAX_STAGES = 20;
const MAX_IDS_PER_PATCH = 2000;
const MAX_WARNINGS = 20;
// Settle / Unsettle marks on Claude Code chats (see claudesettle.mjs): keyed by `claude:<sessionId>`.
const CLAUDE_ID = /^claude:[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_CLAUDE_MARKS = 5000;

const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;
// A hex colour or a plain token name: safe to drop into a class name or a style.
const COLOR = /^(#[0-9a-fA-F]{3,8}|[a-z][a-z0-9-]{0,23})$/;
// A tag's picture: one emoji (a short run of emoji characters), or the word that switches the picture off.
const ICON = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f){1,16}$/u;
const ICON_PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\ufe0f\u20e3/u;
const ICON_NONE = 'none';
const validIcon = (value) => typeof value === 'string' && (value === ICON_NONE || (value.length <= 16 && ICON.test(value) && ICON_PICTURE.test(value)));
const BACKUP_NAME = /^board-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z\.json$/;

export const DEFAULT_STAGES = Object.freeze([
  Object.freeze({ id: 'next', name: 'Next' }),
  Object.freeze({ id: 'doing', name: 'Doing' }),
  Object.freeze({ id: 'waiting', name: 'Waiting' }),
  Object.freeze({ id: 'done', name: 'Done' }),
]);

const FOLDER_FIELDS = ['name', 'parentId', 'color', 'icon', 'order'];
// A folder is a tag: a session can carry several (`folderIds`). `folderId` is always the first of them
// (or null), kept for readers that know one folder per session.
const THREAD_FIELDS = ['folderId', 'folderIds', 'stage', 'stageOrder', 'nextAction', 'hidden', 'tickets', 'remindAt', 'importance', 'urgent', 'dueAt', 'starredAt'];
// A patch may also add or take away tags without naming the whole list (for many sessions at once).
const PATCH_KEYS = [...THREAD_FIELDS, 'addFolderIds', 'removeFolderIds'];
const MAX_TAGS_PER_THREAD = 20;
const NOTE_FIELDS = ['text', 'done'];

// ---------- shared pure helper ----------

const folderIndexes = new WeakMap();

// One lookup table per folders array, rebuilt when the array grows or shrinks,
// so resolving 1000 threads against one board snapshot stays cheap.
function folderIndex(board) {
  const folders = board?.folders ?? [];
  let index = folderIndexes.get(folders);
  if (!index || index.size !== folders.length) {
    index = new Map(folders.map((folder) => [folder.id, folder]));
    folderIndexes.set(folders, index);
  }
  return index;
}

/**
 * The folder a thread or subfolder is shown in: `folderId` itself when it is
 * live, else its nearest live ancestor, else null (the root). Unknown ids and
 * loops of deleted folders resolve to null.
 */
export function resolveFolderId(board, folderId) {
  const byId = folderIndex(board);
  const seen = new Set();
  let id = folderId ?? null;
  while (id !== null && !seen.has(id)) {
    const folder = byId.get(id);
    if (!folder) return null;
    if (!folder.deletedAt) return folder.id;
    seen.add(id);
    id = folder.parentId ?? null;
  }
  return null;
}

// ---------- validation ----------

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkKeys(value, allowed, what) {
  if (!isObject(value)) throw fail(`${what} must be an object`);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw fail(`unknown field "${key.slice(0, 40)}" in ${what}`);
  }
}

function cleanName(value, what, max) {
  if (typeof value !== 'string') throw fail(`${what} must be text`);
  const name = value.replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > max) throw fail(`${what} must be 1 to ${max} characters`);
  return name;
}

function cleanNumber(value, what) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e9) {
    throw fail(`${what} must be a number`);
  }
  return value;
}

function cleanColor(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !COLOR.test(value)) {
    throw fail('color must be null, a hex colour like #aabbcc or a short lower-case name');
  }
  return value;
}

// null = the page picks one from the tag's name; 'none' = no picture; else the emoji the owner chose.
function cleanIcon(value) {
  if (value === null) return null;
  if (!validIcon(value)) throw fail("icon must be null, 'none' or one emoji");
  return value;
}

function cleanThreadId(value) {
  const ok = typeof value === 'string' && value.length >= 1 && value.length <= 200 && value !== '__proto__';
  if (!ok) throw fail('thread id must be a non-empty string of up to 200 characters');
  return value;
}

// The Today stack: tasks in order, the first open one is "now". A task is a session, a Linear ticket
// (which may get its session later) or a to-do line (which may too).
function cleanStackItem(raw, existing, at) {
  // createdAt may come back as the page got it; the stored one is kept.
  checkKeys(raw, ['id', 'kind', 'text', 'threadId', 'ticketId', 'doneAt', 'createdAt', 'parentId'], 'stack item');
  if (raw.parentId != null && (typeof raw.parentId !== 'string' || raw.parentId.length > 100)) throw fail('parentId must be a task id or null');
  if (!STACK_KINDS.includes(raw.kind)) throw fail(`kind must be one of ${STACK_KINDS.join(', ')}`);
  const before = typeof raw.id === 'string' ? existing.get(raw.id) : undefined;
  const text = raw.text == null ? null : cleanStackText(raw.text);
  const threadId = raw.threadId == null ? null : cleanThreadId(raw.threadId);
  const ticketId = raw.ticketId == null ? null : cleanTicketId(raw.ticketId);
  if (raw.kind === 'todo' && !text) throw fail('a to-do needs its text');
  if (raw.kind === 'thread' && !threadId) throw fail('a session task needs its threadId');
  if (raw.kind === 'ticket' && !ticketId) throw fail('a ticket task needs its ticketId');
  let doneAt = null;
  if (raw.doneAt != null) {
    const ms = typeof raw.doneAt === 'string' ? Date.parse(raw.doneAt) : NaN;
    if (!Number.isFinite(ms)) throw fail('doneAt must be a date and time or null');
    doneAt = new Date(ms).toISOString();
  }
  // The page names a new task itself (k_ and a few letters), so a quick second change refers to the same task.
  const fresh = !before && typeof raw.id === 'string' && /^k_[a-z0-9]{4,20}$/.test(raw.id) ? raw.id : null;
  return { id: before?.id ?? fresh, kind: raw.kind, text, threadId, ticketId, createdAt: before?.createdAt ?? at, doneAt, parentId: raw.parentId ?? null, asked: raw.id };
}

const MAX_STACK_DEPTH = 12;

/**
 * Subtasks: a task's `parentId` names another task on the same list (by the id the page sent, which the
 * server may have changed). A parent that is not there, the task itself, a loop or a tree deeper than
 * MAX_STACK_DEPTH makes it a top-level task again.
 */
function linkParents(items) {
  const finalId = new Map(items.map((item) => [item.asked, item.id]));
  const ids = new Set(items.map((item) => item.id));
  for (const item of items) {
    const parent = item.parentId == null ? null : finalId.get(item.parentId) ?? (ids.has(item.parentId) ? item.parentId : null);
    item.parentId = parent && parent !== item.id ? parent : null;
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    const seen = new Set([item.id]);
    let at = item.parentId;
    let depth = 0;
    while (at) {
      depth += 1;
      if (seen.has(at) || depth > MAX_STACK_DEPTH) { item.parentId = null; break; }
      seen.add(at);
      at = byId.get(at)?.parentId ?? null;
    }
  }
  return items.map(({ asked, ...item }) => item);
}

function cleanStackText(value) {
  if (typeof value !== 'string') throw fail('text must be text');
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length > 300) throw fail('a task is at most 300 characters');
  return text || null;
}

function cleanTicketId(value) {
  const id = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!TICKET.test(id)) throw fail('a ticket id must look like ABC-123');
  return id;
}

function cleanThreadIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw fail('ids must be a non-empty list of thread ids');
  if (ids.length > MAX_IDS_PER_PATCH) throw fail(`at most ${MAX_IDS_PER_PATCH} threads can be changed at once`);
  return [...new Set(ids.map(cleanThreadId))];
}

function cleanNoteText(value) {
  if (typeof value !== 'string') throw fail('note text must be text');
  const text = value.trim();
  if (text.length < 1 || text.length > 20000) throw fail('note text must be 1 to 20000 characters');
  return text;
}

function cleanNextAction(value) {
  if (value === null) return null;
  if (typeof value !== 'string') throw fail('nextAction must be text or null');
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length > 500) throw fail('nextAction must be at most 500 characters');
  return text || null;
}

function cleanTickets(value) {
  if (value === null) return [];
  if (!Array.isArray(value) || value.length > 20) throw fail('tickets must be a list of up to 20 ticket ids');
  for (const id of value) {
    if (typeof id !== 'string' || !TICKET.test(id)) throw fail('a ticket id must look like ABC-123');
  }
  return [...new Set(value)];
}

function cleanHidden(value) {
  if (value === null) return false;
  if (typeof value !== 'boolean') throw fail('hidden must be true, false or null');
  return value;
}

// A time the owner picked (a reminder, a deadline): an ISO time, or null for none.
function cleanWhen(value, what) {
  if (value === null) return null;
  // A full ISO time with its zone, and a day that exists (the parser would turn 30 February into 2 March).
  const parts = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value) : null;
  const realDay = parts && new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))).getUTCDate() === Number(parts[3]);
  const ms = realDay ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw fail(`${what} must be a date and time or null`);
  if (ms < Date.UTC(2020, 0, 1) || ms > Date.UTC(2100, 0, 1)) throw fail(`${what} is out of range`);
  return new Date(ms).toISOString();
}

// How important a session is to the owner: 0 (not), 1, 2 or 3.
function cleanImportance(value) {
  if (value === null) return 0;
  if (![0, 1, 2, 3].includes(value)) throw fail('importance must be 0, 1, 2, 3 or null');
  return value;
}

function cleanUrgent(value) {
  if (value === null) return false;
  if (typeof value !== 'boolean') throw fail('urgent must be true, false or null');
  return value;
}

function cleanStageRef(board, value) {
  if (value === null) return null;
  if (!board.stages.some((stage) => stage.id === value)) throw fail('stage must be an existing stage id or null');
  return value;
}

function cleanFolderRef(board, value) {
  if (value === null) return null;
  const folder = board.folders.find((item) => item.id === value);
  if (!folder) throw fail('folderId must be an existing folder id or null');
  if (folder.deletedAt) throw fail('that folder is deleted');
  return value;
}

function cleanFolderRefs(board, value, what, { mustBeLive = true } = {}) {
  if (value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_TAGS_PER_THREAD) throw fail(`${what} must be a list of up to ${MAX_TAGS_PER_THREAD} folder ids`);
  const out = [];
  for (const id of value) {
    const folder = typeof id === 'string' ? board.folders.find((item) => item.id === id) : null;
    if (!folder) throw fail(`${what} must hold existing folder ids`);
    if (mustBeLive && folder.deletedAt) throw fail('that folder is deleted');
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

const THREAD_CLEANERS = {
  folderId: cleanFolderRef,
  folderIds: (board, value) => cleanFolderRefs(board, value, 'folderIds'),
  addFolderIds: (board, value) => cleanFolderRefs(board, value, 'addFolderIds'),
  removeFolderIds: (board, value) => cleanFolderRefs(board, value, 'removeFolderIds', { mustBeLive: false }),
  stage: cleanStageRef,
  stageOrder: (board, value) => (value === null ? null : cleanNumber(value, 'stageOrder')),
  nextAction: (board, value) => cleanNextAction(value),
  hidden: (board, value) => cleanHidden(value),
  tickets: (board, value) => cleanTickets(value),
  remindAt: (board, value) => cleanWhen(value, 'remindAt'),
  importance: (board, value) => cleanImportance(value),
  urgent: (board, value) => cleanUrgent(value),
  dueAt: (board, value) => cleanWhen(value, 'dueAt'),
  // A star is the board's own (not T3 Code's pin): when it was given, so stars keep their order.
  starredAt: (board, value) => cleanWhen(value, 'starredAt'),
};

function cleanThreadPatch(board, patch) {
  checkKeys(patch, PATCH_KEYS, 'thread patch');
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) clean[key] = THREAD_CLEANERS[key](board, value);
  }
  if (Object.keys(clean).length === 0) throw fail('thread patch is empty');
  const whole = ['folderId', 'folderIds'].filter((key) => key in clean);
  const parts = ['addFolderIds', 'removeFolderIds'].filter((key) => key in clean);
  if (whole.length > 1 || (whole.length > 0 && parts.length > 0)) throw fail('give the folders one way: folderId, folderIds, or addFolderIds / removeFolderIds');
  return clean;
}

function cleanStages(board, stages, takenIds) {
  if (!Array.isArray(stages)) throw fail('stages must be a list');
  if (stages.length > MAX_STAGES) throw fail(`at most ${MAX_STAGES} stages`);
  const known = new Set(board.stages.map((stage) => stage.id));
  const used = new Set();
  const names = new Set();
  return stages.map((stage) => {
    checkKeys(stage, ['id', 'name'], 'stage');
    const name = cleanName(stage.name, 'stage name', 40);
    if (names.has(name.toLowerCase())) throw fail(`two stages are named "${name}"`);
    names.add(name.toLowerCase());
    if (stage.id == null) return { id: newId('s_', takenIds), name };
    if (!known.has(stage.id)) throw fail('unknown stage id; leave id out to add a stage');
    if (used.has(stage.id)) throw fail('the same stage id is listed twice');
    used.add(stage.id);
    return { id: stage.id, name };
  });
}

// ---------- folder tree rules ----------

function findFolder(board, id) {
  const folder = board.folders.find((item) => item.id === id);
  if (!folder) throw fail('folder not found', 404);
  return folder;
}

function findNote(board, id) {
  const note = board.notes.find((item) => item.id === id);
  if (!note) throw fail('note not found', 404);
  return note;
}

function liveParent(board, parentId) {
  if (parentId === null) return null;
  const parent = board.folders.find((item) => item.id === parentId);
  if (!parent) throw fail('parent folder does not exist');
  if (parent.deletedAt) throw fail('parent folder is deleted');
  return parent;
}

// Depth and height count deleted folders too, so a restore can never break the limit.
function depthOf(board, id) {
  const byId = folderIndex(board);
  const seen = new Set();
  let depth = 0;
  while (id != null && byId.has(id) && !seen.has(id)) {
    seen.add(id);
    depth += 1;
    id = byId.get(id).parentId;
  }
  return depth;
}

function subtreeHeight(board, rootId) {
  const children = new Map();
  for (const folder of board.folders) {
    if (!children.has(folder.parentId)) children.set(folder.parentId, []);
    children.get(folder.parentId).push(folder.id);
  }
  const seen = new Set();
  const height = (id) => {
    if (seen.has(id)) return 0;
    seen.add(id);
    return 1 + Math.max(0, ...(children.get(id) ?? []).map(height));
  };
  return height(rootId);
}

function isInside(board, id, ancestorId) {
  const byId = folderIndex(board);
  const seen = new Set();
  while (id != null && byId.has(id) && !seen.has(id)) {
    if (id === ancestorId) return true;
    seen.add(id);
    id = byId.get(id).parentId;
  }
  return false;
}

function checkDepth(depth) {
  if (depth > MAX_DEPTH) throw fail(`folders can be nested at most ${MAX_DEPTH} levels deep`);
}

function nextOrder(board, parentId, exceptId) {
  const orders = board.folders
    .filter((folder) => folder.parentId === parentId && !folder.deletedAt && folder.id !== exceptId)
    .map((folder) => folder.order);
  return orders.length ? Math.max(...orders) + 1 : 0;
}

function moveFolder(board, folder, parentId) {
  const parent = liveParent(board, parentId);
  if (parent && isInside(board, parent.id, folder.id)) {
    throw fail('a folder cannot be moved into itself or one of its own subfolders');
  }
  checkDepth((parent ? depthOf(board, parent.id) : 0) + subtreeHeight(board, folder.id));
  folder.parentId = parentId;
  folder.order = nextOrder(board, parentId, folder.id);
}

// ---------- thread entries ----------

function emptyEntry() {
  return { folderId: null, folderIds: [], stage: null, stageOrder: null, nextAction: null, hidden: false, tickets: [], remindAt: null, importance: 0, urgent: false, dueAt: null, starredAt: null, updatedAt: null };
}

function isEmptyEntry(entry) {
  return entry.folderIds.length === 0 && entry.stage === null && entry.stageOrder === null
    && entry.nextAction === null && !entry.hidden && entry.tickets.length === 0 && entry.remindAt === null
    && entry.importance === 0 && !entry.urgent && entry.dueAt === null && entry.starredAt === null;
}

function sameFields(a, b) {
  return THREAD_FIELDS.every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

// The tags a patch leaves a session with, given the ones it has.
function patchedFolderIds(before, clean) {
  if ('folderIds' in clean) return clean.folderIds;
  if ('folderId' in clean) return clean.folderId === null ? [] : [clean.folderId];
  let ids = before;
  if (clean.removeFolderIds) ids = ids.filter((id) => !clean.removeFolderIds.includes(id));
  if (clean.addFolderIds) ids = [...ids, ...clean.addFolderIds.filter((id) => !ids.includes(id))];
  return ids;
}

function applyThreadPatch(board, id, clean, at) {
  const before = Object.hasOwn(board.threads, id) ? board.threads[id] : emptyEntry();
  const { addFolderIds, removeFolderIds, ...fields } = clean;
  const folderIds = patchedFolderIds(before.folderIds, clean);
  if (folderIds.length > MAX_TAGS_PER_THREAD) throw fail(`a session can be in at most ${MAX_TAGS_PER_THREAD} folders`);
  const after = { ...before, ...fields, folderIds, folderId: folderIds[0] ?? null };
  if (sameFields(before, after)) return;
  if (isEmptyEntry(after)) delete board.threads[id];
  else board.threads[id] = { ...after, updatedAt: at };
}

// ---------- reading a file written by an older run or edited by hand ----------

function defaultBoard() {
  return { version: VERSION, folders: [], stages: DEFAULT_STAGES.map((stage) => ({ ...stage })), threads: {}, notes: [], stack: [], prompts: null, autoTitle: null, claudeSettle: {} };
}

const textOrNull = (value) => (typeof value === 'string' && value !== '' ? value : null);
const numberOr = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback);
const isoOrNull = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null);

function loadAutoTitle(raw) {
  if (!isObject(raw)) return null;
  const done = {};
  if (isObject(raw.done)) for (const [id, at] of Object.entries(raw.done)) if (typeof at === 'string') done[id] = at;
  return { enabled: raw.enabled !== false, since: isoOrNull(raw.since), done };
}

/** One Settle / Unsettle mark of a Claude Code chat, or null when it is not one (see claudesettle.mjs). */
function loadClaudeMark(raw) {
  if (!isObject(raw) || !['settled', 'open'].includes(raw.state)) return null;
  const at = isoOrNull(raw.at);
  if (!at) return null;
  return { state: raw.state, at, lastActivityAt: isoOrNull(raw.lastActivityAt), archived: raw.archived === true, archivedAt: raw.archived === true ? isoOrNull(raw.archivedAt) : null, goneAt: isoOrNull(raw.goneAt) };
}

function loadClaudeSettle(raw) {
  const marks = {};
  if (!isObject(raw)) return marks;
  for (const [id, value] of Object.entries(raw)) {
    const mark = CLAUDE_ID.test(id) ? loadClaudeMark(value) : null;
    if (mark) marks[id] = mark;
  }
  return marks;
}

function loadPrompt(raw) {
  if (!isObject(raw) || !textOrNull(raw.id) || typeof raw.title !== 'string' || typeof raw.text !== 'string') return null;
  const title = raw.title.replace(/\s+/g, ' ').trim().slice(0, 60);
  const text = raw.text.trim().slice(0, 8000);
  return title && text ? { id: raw.id, title, text } : null;
}

function loadStackItem(raw) {
  if (!isObject(raw) || !textOrNull(raw.id) || !STACK_KINDS.includes(raw.kind)) return null;
  const item = {
    id: raw.id,
    kind: raw.kind,
    text: typeof raw.text === 'string' && raw.text.trim() ? raw.text.slice(0, 300) : null,
    threadId: textOrNull(raw.threadId),
    ticketId: typeof raw.ticketId === 'string' && TICKET.test(raw.ticketId) ? raw.ticketId : null,
    createdAt: isoOrNull(raw.createdAt),
    doneAt: isoOrNull(raw.doneAt),
    parentId: textOrNull(raw.parentId),
  };
  if ((item.kind === 'todo' && !item.text) || (item.kind === 'thread' && !item.threadId) || (item.kind === 'ticket' && !item.ticketId)) return null;
  return item;
}

function loadFolder(raw) {
  if (!isObject(raw) || !textOrNull(raw.id) || !textOrNull(raw.name)) return null;
  return {
    id: raw.id,
    parentId: textOrNull(raw.parentId),
    name: raw.name,
    color: typeof raw.color === 'string' && COLOR.test(raw.color) ? raw.color : null,
    icon: validIcon(raw.icon) ? raw.icon : null,
    order: numberOr(raw.order, 0),
    createdAt: textOrNull(raw.createdAt),
    deletedAt: textOrNull(raw.deletedAt),
  };
}

function loadStage(raw) {
  if (!isObject(raw) || !textOrNull(raw.id) || !textOrNull(raw.name)) return null;
  return { id: raw.id, name: raw.name };
}

function loadNote(raw) {
  if (!isObject(raw) || !textOrNull(raw.id) || !textOrNull(raw.threadId) || typeof raw.text !== 'string') return null;
  return {
    id: raw.id,
    threadId: raw.threadId,
    text: raw.text,
    done: raw.done === true,
    createdAt: textOrNull(raw.createdAt),
    updatedAt: textOrNull(raw.updatedAt),
    deletedAt: textOrNull(raw.deletedAt),
  };
}

// Files written before tags hold one `folderId`; newer ones hold the list too.
function loadFolderIds(raw) {
  const listed = Array.isArray(raw.folderIds) ? raw.folderIds.filter((id) => typeof id === 'string' && id !== '') : null;
  const ids = listed ?? (textOrNull(raw.folderId) ? [raw.folderId] : []);
  const folderIds = [...new Set(ids)].slice(0, MAX_TAGS_PER_THREAD);
  return { folderId: folderIds[0] ?? null, folderIds };
}

function loadEntry(raw, stageIds) {
  if (!isObject(raw)) return null;
  return {
    ...loadFolderIds(raw),
    stage: stageIds.has(raw.stage) ? raw.stage : null,
    stageOrder: numberOr(raw.stageOrder, null),
    nextAction: textOrNull(raw.nextAction),
    hidden: raw.hidden === true,
    tickets: Array.isArray(raw.tickets) ? raw.tickets.filter((id) => typeof id === 'string' && TICKET.test(id)) : [],
    remindAt: isoOrNull(raw.remindAt),
    importance: [1, 2, 3].includes(raw.importance) ? raw.importance : 0,
    urgent: raw.urgent === true,
    dueAt: isoOrNull(raw.dueAt),
    starredAt: isoOrNull(raw.starredAt),
    updatedAt: textOrNull(raw.updatedAt),
  };
}

function loadList(rawList, loadOne, dropped) {
  const seen = new Set();
  const out = [];
  for (const raw of rawList ?? []) {
    const item = loadOne(raw);
    if (!item || seen.has(item.id)) dropped.count += 1;
    else {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function loadThreads(rawThreads, stageIds, dropped) {
  const threads = {};
  for (const [id, raw] of Object.entries(rawThreads ?? {})) {
    if (id === '__proto__') continue;
    const entry = loadEntry(raw, stageIds);
    if (!entry) dropped.count += 1;
    else if (!isEmptyEntry(entry)) threads[id] = entry;
  }
  return threads;
}

/** Turns parsed JSON into a Board. Throws when it is not a version 1 board at all. */
function normalize(raw) {
  if (!isObject(raw)) throw new Error('it is not a board object');
  if (raw.version !== VERSION) throw new Error('it is not a version 1 board');
  const shapes = { folders: Array.isArray, stages: Array.isArray, notes: Array.isArray, threads: isObject, stack: Array.isArray, prompts: (value) => value === null || Array.isArray(value) };
  for (const [key, hasShape] of Object.entries(shapes)) {
    if (raw[key] !== undefined && !hasShape(raw[key])) throw new Error(`its "${key}" has the wrong shape`);
  }
  const dropped = { count: 0 };
  const stages = loadList(raw.stages ?? DEFAULT_STAGES, loadStage, dropped);
  const board = {
    version: VERSION,
    folders: loadList(raw.folders, loadFolder, dropped),
    stages,
    threads: loadThreads(raw.threads, new Set(stages.map((stage) => stage.id)), dropped),
    notes: loadList(raw.notes, loadNote, dropped),
    stack: loadList(raw.stack, loadStackItem, dropped),
    prompts: Array.isArray(raw.prompts) ? loadList(raw.prompts, loadPrompt, dropped) : null,
    autoTitle: loadAutoTitle(raw.autoTitle),
    claudeSettle: loadClaudeSettle(raw.claudeSettle),
  };
  return { board, dropped: dropped.count };
}

function parseBoard(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file, which may hold private notes.
    throw new Error('it is not valid JSON');
  }
  return normalize(raw);
}

// ---------- files ----------

function serialize(board) {
  return `${JSON.stringify(board, null, 2)}\n`;
}

/** Changes whenever the file is replaced or edited in place. null when it is missing. */
function fileSignature(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  } catch {
    return null;
  }
}

function syncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Not every file system lets a folder be synced; the rename itself is already atomic.
  }
}

function writeAtomic(file, text, rename) {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    rename(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  syncDir(path.dirname(file));
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Temp files left by a run that died between the write and the rename. */
function removeStaleTmp(home) {
  for (const name of fs.readdirSync(home)) {
    const match = /^board\.json\.tmp-(\d+)$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid || !isRunning(pid)) fs.rmSync(path.join(home, name), { force: true });
  }
}

// 2026-11-25T03:10:00.000Z -> 2026-11-25T03-10-00Z (no colons: Finder shows them as slashes)
function fileStamp(date) {
  return `${date.toISOString().slice(0, 19).replaceAll(':', '-')}Z`;
}

function listBackups(backupDir) {
  try {
    return fs.readdirSync(backupDir).filter((name) => BACKUP_NAME.test(name)).sort();
  } catch {
    return [];
  }
}

/** Copies the current file into backups/ unless this minute already has a backup. */
function backupPrevious(file, backupDir, date) {
  if (!fs.existsSync(file)) return;
  const stamp = fileStamp(date);
  const names = listBackups(backupDir);
  const thisMinute = `board-${stamp.slice(0, 16)}`;
  if (names.some((name) => name.startsWith(thisMinute))) return;
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const name = `board-${stamp}.json`;
  fs.copyFileSync(file, path.join(backupDir, name));
  for (const old of [...names, name].sort().slice(0, -KEEP_BACKUPS)) {
    fs.rmSync(path.join(backupDir, old), { force: true });
  }
}

function newestValidBackup(backupDir) {
  for (const name of listBackups(backupDir).reverse()) {
    try {
      return { name, board: parseBoard(fs.readFileSync(path.join(backupDir, name), 'utf8')).board };
    } catch {
      // try the one before it
    }
  }
  return null;
}

function freePath(dir, base, ext) {
  let candidate = path.join(dir, `${base}${ext}`);
  for (let n = 2; fs.existsSync(candidate); n += 1) candidate = path.join(dir, `${base}-${n}${ext}`);
  return candidate;
}

function newId(prefix, taken) {
  for (;;) {
    const id = prefix + randomBytes(4).readUInt32BE().toString(36).padStart(7, '0');
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
}

// ---------- the store ----------

/**
 * Opens (and on first use creates) $home/board.json.
 * `now`, `pollMs` and `rename` exist so tests can control the clock, the
 * external-change check and a failure between the temp write and the rename.
 */
export function openStore({ home, now = () => new Date(), pollMs = 2000, rename = fs.renameSync } = {}) {
  if (typeof home !== 'string' || home === '') throw new Error('openStore needs { home }');
  const file = path.join(home, 'board.json');
  const backupDir = path.join(home, 'backups');
  const warnings = [];
  const listeners = new Set();

  let state = null;       // the board as last read or written
  let savedText = '';     // its serialized form, to skip writes that change nothing
  let signature = null;   // what board.json looked like when we last read or wrote it
  let blocked = null;     // set when the file can be neither read nor moved aside
  let suspect = null;     // signature of an unreadable file seen by the last poll

  function warn(message) {
    if (warnings.includes(message)) return;
    warnings.push(message);
    if (warnings.length > MAX_WARNINGS) warnings.shift();
  }

  function notify(info) {
    for (const listener of [...listeners]) {
      try {
        listener(info);
      } catch {
        // one listener's failure must not stop the others or the write that just succeeded
      }
    }
  }

  function adopt(board) {
    state = board;
    savedText = serialize(board);
  }

  function writeCurrent() {
    writeAtomic(file, savedText, rename);
    signature = fileSignature(file);
  }

  function readFile() {
    const { board, dropped } = parseBoard(fs.readFileSync(file, 'utf8'));
    if (dropped > 0) warn(`board.json had ${dropped} malformed entr${dropped === 1 ? 'y' : 'ies'}; they were left out.`);
    return board;
  }

  // board.json cannot be used. It is never overwritten: it is moved aside, and
  // we carry on from what we already hold, else the newest good backup, else defaults.
  // Returns false only when nothing new happened (it was stuck before and still is).
  function recover(err) {
    const wasBlocked = blocked !== null;
    const backup = state ? null : newestValidBackup(backupDir);
    const base = state ?? backup?.board ?? defaultBoard();
    const source = state ? 'the last version this server had' : backup ? `backup ${backup.name}` : 'an empty board';
    const aside = freePath(home, `board.corrupt-${fileStamp(now())}`, '.json');
    try {
      fs.renameSync(file, aside);
    } catch (moveErr) {
      blocked = `board.json cannot be read (${err.message}) and could not be moved aside (${moveErr.code ?? moveErr.message}). Changes are not saved until it is fixed.`;
      warn(blocked);
      adopt(base);
      return !wasBlocked;
    }
    blocked = null;
    warn(`board.json could not be read: ${err.message}. It was kept as ${path.basename(aside)} and the board now starts from ${source}.`);
    adopt(base);
    writeCurrent();
    return true;
  }

  function loadAtOpen() {
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    removeStaleTmp(home);
    if (!fs.existsSync(file)) {
      // First use, or the file was removed while backups remain.
      const backup = newestValidBackup(backupDir);
      if (backup) warn(`board.json was missing; the board was restored from backup ${backup.name}.`);
      adopt(backup?.board ?? defaultBoard());
      writeCurrent();
      return;
    }
    const seen = fileSignature(file);
    try {
      adopt(readFile());
      signature = seen;
    } catch (err) {
      recover(err);
    }
  }

  /**
   * Picks up a change made by another process or by hand. Returns true when
   * the board we hold changed. A file that cannot be read is quarantined at
   * once before a write (`patient` false); the poll waits one more tick first,
   * because an editor may be halfway through saving it.
   */
  function syncFromDisk({ patient }) {
    const seen = fileSignature(file);
    if (seen === signature || seen === null) return false;
    let loaded;
    try {
      loaded = readFile();
    } catch (err) {
      if (patient && suspect !== seen) {
        suspect = seen;
        return false;
      }
      suspect = null;
      return recover(err);
    }
    suspect = null;
    blocked = null;
    signature = seen;
    const text = serialize(loaded);
    if (text === savedText) return false;
    state = loaded;
    savedText = text;
    return true;
  }

  function commit(draft) {
    const text = serialize(draft);
    if (text === savedText && fs.existsSync(file)) return;
    try {
      backupPrevious(file, backupDir, now());
      writeAtomic(file, text, rename);
    } catch (err) {
      throw Object.assign(new Error(`could not save board.json: ${err.message}`), { status: 500, cause: err });
    }
    state = draft;
    savedText = text;
    signature = fileSignature(file);
    notify({ external: false });
  }

  // Every mutator goes through here: reload if the file changed under us,
  // change a copy, and keep the copy only when it reached the disk.
  function mutate(change) {
    if (syncFromDisk({ patient: false })) notify({ external: true });
    if (blocked) throw fail(blocked, 500);
    const draft = structuredClone(state);
    change(draft, now().toISOString());
    commit(draft);
    return view();
  }

  function view() {
    const copy = structuredClone(state);
    for (const note of copy.notes) if (note.deletedAt) note.text = '';
    return copy;
  }

  function takenIds(board) {
    return new Set([...board.folders, ...board.notes, ...board.stages, ...(board.stack ?? [])].map((item) => item.id));
  }

  function poll() {
    try {
      if (syncFromDisk({ patient: true })) notify({ external: true });
    } catch (err) {
      warn(`could not re-read board.json: ${err.message}`);
    }
  }

  loadAtOpen();
  const timer = setInterval(poll, pollMs);
  timer.unref();

  return {
    home,
    path: file,

    get warnings() {
      return [...warnings];
    },

    board: view,

    createFolder(input) {
      checkKeys(input, ['name', 'parentId'], 'folder');
      const name = cleanName(input.name, 'folder name', 64);
      const parentId = input.parentId ?? null;
      return mutate((board, at) => {
        const parent = liveParent(board, parentId);
        checkDepth((parent ? depthOf(board, parent.id) : 0) + 1);
        if (board.folders.filter((folder) => !folder.deletedAt).length >= MAX_LIVE_FOLDERS) {
          throw fail(`at most ${MAX_LIVE_FOLDERS} folders`);
        }
        board.folders.push({
          id: newId('f_', takenIds(board)),
          parentId,
          name,
          color: null,
          icon: null,
          order: nextOrder(board, parentId, null),
          createdAt: at,
          deletedAt: null,
        });
      });
    },

    updateFolder(id, patch) {
      checkKeys(patch, FOLDER_FIELDS, 'folder patch');
      return mutate((board) => {
        const folder = findFolder(board, id);
        if (folder.deletedAt) throw fail('folder is deleted; restore it first');
        if (patch.name !== undefined) folder.name = cleanName(patch.name, 'folder name', 64);
        if (patch.color !== undefined) folder.color = cleanColor(patch.color);
        if (patch.icon !== undefined) folder.icon = cleanIcon(patch.icon);
        if (patch.parentId !== undefined && patch.parentId !== folder.parentId) moveFolder(board, folder, patch.parentId);
        if (patch.order !== undefined) folder.order = cleanNumber(patch.order, 'order');
      });
    },

    // Threads and subfolders keep pointing at the folder; readers use resolveFolderId().
    deleteFolder(id) {
      return mutate((board, at) => {
        const folder = findFolder(board, id);
        if (!folder.deletedAt) folder.deletedAt = at;
      });
    },

    restoreFolder(id) {
      return mutate((board) => {
        findFolder(board, id).deletedAt = null;
      });
    },

    patchThreads(ids, patch) {
      const threadIds = cleanThreadIds(ids);
      return mutate((board, at) => {
        const clean = cleanThreadPatch(board, patch);
        for (const id of threadIds) applyThreadPatch(board, id, clean, at);
      });
    },

    addNote(input) {
      checkKeys(input, ['threadId', 'text'], 'note');
      const threadId = cleanThreadId(input.threadId);
      const text = cleanNoteText(input.text);
      return mutate((board, at) => {
        if (board.notes.filter((note) => !note.deletedAt).length >= MAX_LIVE_NOTES) {
          throw fail(`at most ${MAX_LIVE_NOTES} notes`);
        }
        board.notes.push({
          id: newId('n_', takenIds(board)),
          threadId,
          text,
          done: false,
          createdAt: at,
          updatedAt: at,
          deletedAt: null,
        });
      });
    },

    updateNote(id, patch) {
      checkKeys(patch, NOTE_FIELDS, 'note patch');
      const text = patch.text === undefined ? undefined : cleanNoteText(patch.text);
      if (patch.done !== undefined && typeof patch.done !== 'boolean') throw fail('done must be true or false');
      return mutate((board, at) => {
        const note = findNote(board, id);
        if (note.deletedAt) throw fail('note is deleted');
        const before = JSON.stringify(note);
        if (text !== undefined) note.text = text;
        if (patch.done !== undefined) note.done = patch.done;
        if (JSON.stringify(note) !== before) note.updatedAt = at;
      });
    },

    // The text stays in the file (nothing is hard-deleted); board() blanks it.
    deleteNote(id) {
      return mutate((board, at) => {
        const note = findNote(board, id);
        if (!note.deletedAt) note.deletedAt = at;
      });
    },

    // The whole stack in its new order. Items keep their id and createdAt; new ones get them here.
    setStack(items) {
      if (!Array.isArray(items)) throw fail('stack must be a list of tasks');
      if (items.length > MAX_STACK) throw fail(`at most ${MAX_STACK} tasks`);
      return mutate((board, at) => {
        const existing = new Map((board.stack ?? []).map((item) => [item.id, item]));
        const taken = takenIds(board);
        const seen = new Set();
        const next = [];
        for (const raw of items) {
          const item = cleanStackItem(raw, existing, at);
          if (item.id && seen.has(item.id)) throw fail('a task is listed twice');
          if (item.id && !existing.has(item.id) && taken.has(item.id)) item.id = null;
          if (!item.id) item.id = newId('k_', taken);
          taken.add(item.id);
          seen.add(item.id);
          // Ticked off long ago: let it go.
          if (item.doneAt && Date.parse(at) - Date.parse(item.doneAt) > STACK_DONE_KEEP_MS) continue;
          next.push(item);
        }
        board.stack = linkParents(next);
      });
    },

    // New titles from T3 Code after the 3rd run: on or off, since when, and which sessions were asked already.
    setAutoTitle(patch) {
      checkKeys(patch, ['enabled'], 'auto title');
      if (typeof patch.enabled !== 'boolean') throw fail('enabled must be true or false');
      return mutate((board, at) => {
        const before = board.autoTitle ?? { enabled: true, since: null, done: {} };
        // Switching it on (again) counts from now, so it never sweeps up old sessions by itself.
        const since = patch.enabled && (!before.enabled || !before.since) ? at : before.since;
        board.autoTitle = { enabled: patch.enabled, since, done: before.done ?? {} };
      });
    },

    markAutoTitled(ids) {
      return mutate((board, at) => {
        const before = board.autoTitle ?? { enabled: true, since: at, done: {} };
        const done = { ...(before.done ?? {}) };
        for (const id of ids) if (typeof id === 'string' && id) done[id] = at;
        // Keep the newest 3000.
        const kept = Object.entries(done).sort((a, b) => String(b[1]).localeCompare(String(a[1]))).slice(0, 3000);
        board.autoTitle = { ...before, done: Object.fromEntries(kept) };
      });
    },

    // Settle / Unsettle marks on Claude Code chats: `{ [id]: mark | null }` (null drops it). The server works out
    // the marks (claudesettle.mjs); this only checks their shape.
    setClaudeSettle(changes) {
      if (!isObject(changes)) throw fail('changes must be an object');
      const clean = {};
      for (const [id, value] of Object.entries(changes)) {
        if (!CLAUDE_ID.test(id)) throw fail('not a Claude Code session id');
        if (value === null) { clean[id] = null; continue; }
        const mark = loadClaudeMark(value);
        if (!mark) throw fail('a mark needs a state (settled or open) and a time');
        clean[id] = mark;
      }
      return mutate((board) => {
        const marks = { ...(board.claudeSettle ?? {}) };
        for (const [id, mark] of Object.entries(clean)) {
          if (mark === null) delete marks[id];
          else marks[id] = mark;
        }
        if (Object.keys(marks).length > MAX_CLAUDE_MARKS) throw fail(`at most ${MAX_CLAUDE_MARKS} settled Claude Code chats`);
        board.claudeSettle = marks;
      });
    },

    // The whole list of ready messages, in order; null goes back to the page's defaults.
    setPrompts(items) {
      if (items !== null && !Array.isArray(items)) throw fail('prompts must be a list or null');
      if (Array.isArray(items) && items.length > MAX_PROMPTS) throw fail(`at most ${MAX_PROMPTS} messages`);
      const clean = items === null ? null : items.map((raw) => {
        checkKeys(raw, ['id', 'title', 'text'], 'message');
        const title = typeof raw.title === 'string' ? raw.title.replace(/\s+/g, ' ').trim() : '';
        const text = typeof raw.text === 'string' ? raw.text.trim() : '';
        if (!title || title.length > 60) throw fail('a message needs a name of at most 60 characters');
        if (!text || text.length > 8000) throw fail('a message needs its text, at most 8000 characters');
        return { id: typeof raw.id === 'string' && /^p_[a-z0-9]{2,20}$/.test(raw.id) ? raw.id : null, title, text };
      });
      return mutate((board) => {
        if (clean === null) { board.prompts = null; return; }
        const taken = takenIds(board);
        const seen = new Set();
        board.prompts = clean.map((item) => {
          const id = item.id && !seen.has(item.id) ? item.id : newId('p_', taken);
          seen.add(id);
          return { ...item, id };
        });
      });
    },

    setStages(stages) {
      return mutate((board, at) => {
        board.stages = cleanStages(board, stages, takenIds(board));
        const kept = new Set(board.stages.map((stage) => stage.id));
        for (const [id, entry] of Object.entries(board.threads)) {
          if (entry.stage === null || kept.has(entry.stage)) continue;
          applyThreadPatch(board, id, { stage: null, stageOrder: null }, at);
        }
      });
    },

    /** `fn({ external })` runs after every saved change and when the file changed under us. Returns an unsubscribe. */
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },

    close() {
      clearInterval(timer);
      listeners.clear();
    },
  };
}
