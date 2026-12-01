// What a mutation does to the Board, applied in the page before the server answers.
// Pure: returns a new board and never changes the one passed in. The page shows
// `pending.reduce(applyMutation, serverBoard)`, so a failed call simply drops out.

import { normalizeBoard, ownFolderIds } from './folders.js';

function patchThreads(board, { ids, patch, at }) {
  const threads = { ...board.threads };
  for (const id of ids) {
    const before = threads[id] ?? { folderId: null, folderIds: [], stage: null, stageOrder: null, nextAction: null, hidden: false, tickets: [] };
    const { addFolderIds, removeFolderIds, ...fields } = patch;
    // The same rules as the server: a whole list, the old single folder, or add / take away.
    let folderIds = ownFolderIds(before);
    if (Array.isArray(patch.folderIds)) folderIds = [...new Set(patch.folderIds)];
    else if ('folderId' in patch) folderIds = patch.folderId == null ? [] : [patch.folderId];
    else {
      if (removeFolderIds) folderIds = folderIds.filter((item) => !removeFolderIds.includes(item));
      if (addFolderIds) folderIds = [...folderIds, ...addFolderIds.filter((item) => !folderIds.includes(item))];
    }
    threads[id] = { ...before, ...fields, folderIds, folderId: folderIds[0] ?? null, updatedAt: at ?? before.updatedAt ?? null };
  }
  return { ...board, threads };
}

function setStages(board, { stages }) {
  const next = stages.map((stage, index) => ({ id: stage.id ?? `tmp_stage_${index}`, name: stage.name }));
  const kept = new Set(next.map((stage) => stage.id));
  const threads = {};
  for (const [id, entry] of Object.entries(board.threads)) {
    const gone = entry.stage != null && !kept.has(entry.stage);
    threads[id] = gone ? { ...entry, stage: null, stageOrder: null } : entry;
  }
  return { ...board, stages: next, threads };
}

function mapFolder(board, id, change) {
  return { ...board, folders: board.folders.map((folder) => (folder.id === id ? change(folder) : folder)) };
}

function mapNote(board, id, change) {
  return { ...board, notes: board.notes.map((note) => (note.id === id ? change(note) : note)) };
}

function nextFolderOrder(board, parentId) {
  const orders = board.folders
    .filter((folder) => (folder.parentId ?? null) === parentId && !folder.deletedAt)
    .map((folder) => Number(folder.order) || 0);
  return orders.length ? Math.max(...orders) + 1 : 0;
}

const APPLY = {
  'folder.create': (board, m) => ({
    ...board,
    folders: [...board.folders, {
      id: m.tempId, parentId: m.parentId ?? null, name: m.name, color: null, icon: null,
      order: nextFolderOrder(board, m.parentId ?? null), createdAt: m.at ?? null, deletedAt: null,
    }],
  }),
  'folder.update': (board, m) => mapFolder(board, m.id, (folder) => {
    const moved = m.patch.parentId !== undefined && (m.patch.parentId ?? null) !== (folder.parentId ?? null);
    const order = moved && m.patch.order === undefined ? { order: nextFolderOrder(board, m.patch.parentId ?? null) } : {};
    return { ...folder, ...m.patch, ...order };
  }),
  'folder.delete': (board, m) => mapFolder(board, m.id, (folder) => ({ ...folder, deletedAt: folder.deletedAt ?? m.at ?? 'pending' })),
  'folder.restore': (board, m) => mapFolder(board, m.id, (folder) => ({ ...folder, deletedAt: null })),
  'threads.patch': patchThreads,
  'prompts.set': (board, m) => ({ ...board, prompts: m.items }),
  // The server gives new tasks their ids; until it answers they keep the page's temporary ones.
  'stack.set': (board, m) => ({ ...board, stack: m.items.map((item) => ({ createdAt: m.at ?? null, doneAt: null, text: null, threadId: null, ticketId: null, ...item })) }),
  'note.add': (board, m) => ({
    ...board,
    notes: [...board.notes, {
      id: m.tempId, threadId: m.threadId, text: m.text, done: false,
      createdAt: m.at ?? null, updatedAt: m.at ?? null, deletedAt: null,
    }],
  }),
  'note.update': (board, m) => mapNote(board, m.id, (note) => ({ ...note, ...m.patch, updatedAt: m.at ?? note.updatedAt })),
  'note.delete': (board, m) => mapNote(board, m.id, (note) => ({ ...note, text: '', deletedAt: note.deletedAt ?? m.at ?? 'pending' })),
  'stages.set': setStages,
};

export function applyMutation(board, mutation) {
  const apply = APPLY[mutation?.type];
  return apply ? apply(normalizeBoard(board), mutation) : board;
}

export function applyMutations(board, mutations) {
  return mutations.reduce(applyMutation, normalizeBoard(board));
}

/** Live notes of one thread, newest first. */
export function notesFor(board, threadId) {
  return (board?.notes ?? [])
    .filter((note) => note.threadId === threadId && !note.deletedAt)
    .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')) || String(b.id).localeCompare(String(a.id)));
}

/** Folder ids present in `after` but not in `before` (to learn the id of a folder just created). */
export function newFolderIds(before, after) {
  const known = new Set((before?.folders ?? []).map((folder) => folder.id));
  return (after?.folders ?? []).filter((folder) => !known.has(folder.id)).map((folder) => folder.id);
}
