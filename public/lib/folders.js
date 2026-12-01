// Folder tree rules. Pure: works on the Board object from /api/state.
// Deleted folders are tombstones: whatever points at one shows one level up
// (its nearest live ancestor), and a restore puts everything back.

export const MAX_FOLDER_DEPTH = 6;

export const FOLDER_COLORS = ['red', 'amber', 'green', 'teal', 'blue', 'violet', 'pink', 'grey'];

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function normalizeBoard(board) {
  const b = board && typeof board === 'object' ? board : {};
  return {
    version: b.version ?? 1,
    folders: Array.isArray(b.folders) ? b.folders : [],
    stages: Array.isArray(b.stages) ? b.stages : [],
    threads: b.threads && typeof b.threads === 'object' ? b.threads : {},
    notes: Array.isArray(b.notes) ? b.notes : [],
    stack: Array.isArray(b.stack) ? b.stack : [],
    prompts: Array.isArray(b.prompts) ? b.prompts : null,
  };
}

function indexFolders(board) {
  return new Map((board?.folders ?? []).map((folder) => [folder.id, folder]));
}

/** `folderId` itself when live, else its nearest live ancestor, else null. Unknown ids and loops give null. */
export function nearestLiveFolderId(folderId, byId) {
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

// A live folder that is part of a parent loop is shown at the root.
function isOnLoop(folder, liveParentOf) {
  const seen = new Set();
  let id = liveParentOf.get(folder.id);
  while (id != null && !seen.has(id)) {
    if (id === folder.id) return true;
    seen.add(id);
    id = liveParentOf.get(id);
  }
  return false;
}

export function compareFolders(a, b) {
  const byOrder = (Number(a.order) || 0) - (Number(b.order) || 0);
  if (byOrder) return byOrder;
  return collator.compare(a.name ?? '', b.name ?? '') || String(a.id).localeCompare(String(b.id));
}

/**
 * Live folders as a tree: `{ roots, byId, all }`. A node is
 * `{ id, folder, parentId, children, depth (1-based), path: [folder...] }`.
 */
export function buildFolderTree(board) {
  const all = indexFolders(board);
  const live = [...all.values()].filter((folder) => !folder.deletedAt);
  const liveParentOf = new Map(live.map((f) => [f.id, nearestLiveFolderId(f.parentId ?? null, all)]));
  const byId = new Map(live.map((folder) => [folder.id, { id: folder.id, folder, parentId: null, children: [], depth: 1, path: [] }]));

  const roots = [];
  for (const node of byId.values()) {
    const parentId = isOnLoop(node.folder, liveParentOf) ? null : liveParentOf.get(node.id);
    const parent = parentId != null && parentId !== node.id ? byId.get(parentId) : null;
    if (parent) {
      node.parentId = parent.id;
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const finish = (nodes, depth, path) => {
    nodes.sort((a, b) => compareFolders(a.folder, b.folder));
    for (const node of nodes) {
      node.depth = depth;
      node.path = [...path, node.folder];
      finish(node.children, depth + 1, node.path);
    }
  };
  finish(roots, 1, []);
  return { roots, byId, all };
}

/** Every live folder in display order (parents before children). */
export function flattenTree(tree) {
  const out = [];
  const walk = (nodes) => {
    for (const node of nodes) {
      out.push(node);
      walk(node.children);
    }
  };
  walk(tree.roots);
  return out;
}

/** The folder and everything under it. */
export function descendantIds(folderId, tree) {
  const ids = new Set();
  const walk = (node) => {
    if (!node || ids.has(node.id)) return;
    ids.add(node.id);
    node.children.forEach(walk);
  };
  walk(tree.byId.get(folderId));
  return ids;
}

export function folderPath(folderId, tree) {
  return tree.byId.get(folderId)?.path ?? [];
}

export function folderPathLabel(folderId, tree) {
  return folderPath(folderId, tree).map((folder) => folder.name).join(' / ');
}

export function topLevelFolderId(folderId, tree) {
  return folderPath(folderId, tree)[0]?.id ?? null;
}

/**
 * Where a thread shows: its own folder (nearest live ancestor when that one is
 * deleted); a fork with no folder of its own shows in its root thread's folder.
 */
export function effectiveFolderId(thread, { board, tree, threadsById }) {
  const own = board.threads?.[thread.id]?.folderId ?? null;
  if (own !== null) return nearestLiveFolderId(own, tree.all);
  const rootId = thread.rootThreadId ?? null;
  if (!thread.isFork && !thread.parentThreadId) return null;
  const source = (rootId && rootId !== thread.id && threadsById.get(rootId)) || firstListedAncestor(thread, threadsById);
  if (!source) return null;
  const inherited = board.threads?.[source.id]?.folderId ?? null;
  return inherited === null ? null : nearestLiveFolderId(inherited, tree.all);
}

/** The folders a board entry names: the list when it has one, else the single `folderId` of older data. */
export function ownFolderIds(entry) {
  if (Array.isArray(entry?.folderIds)) return entry.folderIds;
  return entry?.folderId != null ? [entry.folderId] : [];
}

function liveIds(ids, tree) {
  const out = [];
  for (const id of ids) {
    const live = nearestLiveFolderId(id, tree.all);
    if (live !== null && !out.includes(live)) out.push(live);
  }
  return out;
}

/**
 * Every folder (tag) a thread shows in: its own ones, each replaced by its nearest live ancestor
 * when deleted; a fork with none of its own shows in its root thread's folders.
 */
export function effectiveFolderIds(thread, { board, tree, threadsById }) {
  const own = liveIds(ownFolderIds(board.threads?.[thread.id]), tree);
  if (own.length > 0) return own;
  if (ownFolderIds(board.threads?.[thread.id]).length > 0) return [];
  if (!thread.isFork && !thread.parentThreadId) return [];
  const rootId = thread.rootThreadId ?? null;
  const source = (rootId && rootId !== thread.id && threadsById.get(rootId)) || firstListedAncestor(thread, threadsById);
  return source ? liveIds(ownFolderIds(board.threads?.[source.id]), tree) : [];
}

function firstListedAncestor(thread, threadsById) {
  const seen = new Set([thread.id]);
  let id = thread.parentThreadId ?? null;
  while (id != null && !seen.has(id)) {
    const parent = threadsById.get(id);
    if (!parent) return null;
    seen.add(id);
    if (!parent.parentThreadId) return parent;
    id = parent.parentThreadId;
  }
  return null;
}

/**
 * Per folder: how many of `threads` sit in it or below it, and whether any of
 * those needs attention. `folderOf` maps thread id -> effective folder id, or a list of them.
 */
export function folderStats(tree, threads, folderOf, needsAttention = () => false) {
  const stats = new Map([...tree.byId.keys()].map((id) => [id, { count: 0, attention: false }]));
  for (const thread of threads) {
    const attention = needsAttention(thread);
    const placed = folderOf.get(thread.id);
    // A thread in two folders under one parent counts once for that parent.
    const touched = new Set();
    for (const id of Array.isArray(placed) ? placed : [placed]) {
      for (const folder of folderPath(id, tree)) touched.add(folder.id);
    }
    for (const id of touched) {
      const entry = stats.get(id);
      entry.count += 1;
      if (attention) entry.attention = true;
    }
  }
  return stats;
}

function subtreeHeight(node) {
  return 1 + Math.max(0, ...node.children.map(subtreeHeight));
}

/** Can `folderId` be moved under `parentId` (null = root)? `{ ok, reason }`. */
/**
 * Where a tag dropped on another lands: 'inside' it, or just 'before' / 'after' it at its level.
 * Returns `{ ok, parentId, order, reason }`; `order` sits between the neighbours (any number works).
 */
export function placeFolder(tree, folderId, targetId, where) {
  const target = tree.byId.get(targetId);
  if (!target || folderId === targetId) return { ok: false, reason: 'Nothing to move' };
  if (where === 'inside') {
    const allowed = canMoveFolder(tree, folderId, targetId);
    return { ...allowed, parentId: targetId, order: undefined };
  }
  const parentId = target.parentId ?? null;
  const allowed = canMoveFolder(tree, folderId, parentId);
  if (!allowed.ok) return { ...allowed, parentId, order: undefined };
  const siblings = (parentId === null ? tree.roots : tree.byId.get(parentId)?.children ?? []).filter((node) => node.id !== folderId);
  const at = siblings.findIndex((node) => node.id === targetId);
  const orderOf = (node) => Number(node.folder.order) || 0;
  const here = orderOf(siblings[at]);
  const neighbour = where === 'before' ? siblings[at - 1] : siblings[at + 1];
  const order = neighbour ? (here + orderOf(neighbour)) / 2 : (where === 'before' ? here - 1 : here + 1);
  return { ok: true, reason: null, parentId, order };
}

export function canMoveFolder(tree, folderId, parentId) {
  const node = tree.byId.get(folderId);
  if (!node) return { ok: false, reason: 'That folder no longer exists' };
  if (parentId === null) return { ok: true, reason: null };
  const parent = tree.byId.get(parentId);
  if (!parent) return { ok: false, reason: 'That folder no longer exists' };
  if (descendantIds(folderId, tree).has(parentId)) {
    return { ok: false, reason: 'A folder cannot go inside itself' };
  }
  if (parent.depth + subtreeHeight(node) > MAX_FOLDER_DEPTH) {
    return { ok: false, reason: `Folders nest at most ${MAX_FOLDER_DEPTH} levels deep` };
  }
  return { ok: true, reason: null };
}

export function canCreateIn(tree, parentId) {
  if (parentId == null) return true;
  const parent = tree.byId.get(parentId);
  return Boolean(parent) && parent.depth < MAX_FOLDER_DEPTH;
}

export function cleanFolderName(value) {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  return name.length >= 1 && name.length <= 64 ? name : null;
}
