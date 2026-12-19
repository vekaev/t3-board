import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { openStore, resolveFolderId, DEFAULT_STAGES } from '../server/store.mjs';

const STORE_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '../server/store.mjs')).href;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-store-'));
  t.after(() => {
    fs.chmodSync(home, 0o700);
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

/** A store in a fresh temp folder. `clock.ms` can be moved by the test. */
function setup(t, options = {}) {
  const home = options.home ?? tempHome(t);
  const clock = { ms: Date.parse('2026-01-05T10:00:00.000Z') };
  const store = openStore({ home, now: () => new Date(clock.ms), pollMs: 60_000, ...options });
  t.after(() => store.close());
  return { home, store, clock, file: path.join(home, 'board.json') };
}

function rejects(fn, status, pattern) {
  assert.throws(fn, (err) => {
    assert.equal(err.status, status, `status of "${err.message}"`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

const onDisk = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const backupsOf = (home) => fs.readdirSync(path.join(home, 'backups')).sort();
const folderNamed = (board, name) => board.folders.find((folder) => folder.name === name);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(10);
  }
  assert.fail('timed out waiting');
}

// ---------- first use ----------

test('first use creates board.json with the defaults', (t) => {
  const { store, file } = setup(t);
  const expected = { version: 1, folders: [], stages: DEFAULT_STAGES.map((s) => ({ ...s })), threads: {}, notes: [], stack: [], prompts: null, autoTitle: null, claudeSettle: {} };
  assert.deepEqual(store.board(), expected);
  assert.deepEqual(onDisk(file), expected);
  assert.deepEqual(store.board().stages.map((s) => s.name), ['Next', 'Doing', 'Waiting', 'Done']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(store.warnings, []);
});

test('a second open reads what the first one saved', (t) => {
  const { home, store } = setup(t);
  store.createFolder({ name: 'Garden' });
  store.close();
  const again = setup(t, { home }).store;
  assert.equal(again.board().folders[0].name, 'Garden');
});

test('board() hands out a deep copy', (t) => {
  const { store } = setup(t);
  store.createFolder({ name: 'Garden' });
  const copy = store.board();
  copy.folders[0].name = 'Changed';
  copy.stages.pop();
  copy.threads.x = {};
  assert.equal(store.board().folders[0].name, 'Garden');
  assert.equal(store.board().stages.length, 4);
  assert.deepEqual(store.board().threads, {});
});

// ---------- folders ----------

test('createFolder makes root and nested folders with ids, order and time', (t) => {
  const { store, file } = setup(t);
  const first = store.createFolder({ name: '  Garden   plans ' });
  const garden = first.folders[0];
  assert.match(garden.id, /^f_[0-9a-z]{7}$/);
  assert.equal(garden.name, 'Garden plans');
  assert.equal(garden.parentId, null);
  assert.equal(garden.color, null);
  assert.equal(garden.order, 0);
  assert.equal(garden.deletedAt, null);
  assert.match(garden.createdAt, ISO);

  store.createFolder({ name: 'Kitchen', parentId: null });
  const board = store.createFolder({ name: 'Seeds', parentId: garden.id });
  assert.equal(folderNamed(board, 'Kitchen').order, 1);
  assert.equal(folderNamed(board, 'Seeds').parentId, garden.id);
  assert.equal(folderNamed(board, 'Seeds').order, 0);
  assert.deepEqual(onDisk(file), board);
});

test('createFolder rejects bad input', (t) => {
  const { store } = setup(t);
  const gone = store.createFolder({ name: 'Gone' }).folders[0];
  store.deleteFolder(gone.id);

  rejects(() => store.createFolder({ name: '   ' }), 400, /1 to 64/);
  rejects(() => store.createFolder({ name: 'x'.repeat(65) }), 400, /1 to 64/);
  rejects(() => store.createFolder({ name: 7 }), 400, /text/);
  rejects(() => store.createFolder({}), 400);
  rejects(() => store.createFolder(null), 400, /object/);
  rejects(() => store.createFolder({ name: 'Ok', parentId: 'f_missing' }), 400, /does not exist/);
  rejects(() => store.createFolder({ name: 'Ok', parentId: gone.id }), 400, /deleted/);
  rejects(() => store.createFolder({ name: 'Ok', colour: 'red' }), 400, /unknown field "colour"/);
  assert.equal(store.createFolder({ name: 'x'.repeat(64) }).folders.length, 2);
});

test('folders nest six levels deep and no further', (t) => {
  const { store } = setup(t);
  let parentId = null;
  for (let level = 1; level <= 6; level += 1) {
    const board = store.createFolder({ name: `Level ${level}`, parentId });
    parentId = folderNamed(board, `Level ${level}`).id;
  }
  rejects(() => store.createFolder({ name: 'Level 7', parentId }), 400, /6 levels/);

  // A deleted folder in the chain still counts, so a restore cannot break the limit.
  store.deleteFolder(folderNamed(store.board(), 'Level 3').id);
  rejects(() => store.createFolder({ name: 'Level 7', parentId }), 400, /6 levels/);
});

test('updateFolder renames, colours, orders and moves', (t) => {
  const { store } = setup(t);
  const a = store.createFolder({ name: 'Alpha' }).folders[0];
  const b = store.createFolder({ name: 'Beta' }).folders[1];
  const c = store.createFolder({ name: 'Gamma', parentId: b.id }).folders[2];

  let board = store.updateFolder(a.id, { name: ' Alpha two ', color: '#3366ff', order: 2.5 });
  assert.deepEqual(
    { name: board.folders[0].name, color: board.folders[0].color, order: board.folders[0].order },
    { name: 'Alpha two', color: '#3366ff', order: 2.5 },
  );
  board = store.updateFolder(a.id, { color: 'teal' });
  assert.equal(board.folders[0].color, 'teal');
  board = store.updateFolder(a.id, { color: null });
  assert.equal(board.folders[0].color, null);

  board = store.updateFolder(a.id, { parentId: b.id });
  assert.equal(board.folders[0].parentId, b.id);
  assert.equal(board.folders[0].order, 1, 'lands after its new sibling');
  board = store.updateFolder(c.id, { parentId: null, order: 9 });
  assert.equal(board.folders[2].parentId, null);
  assert.equal(board.folders[2].order, 9);
});

test('updateFolder rejects bad input', (t) => {
  const { store } = setup(t);
  const a = store.createFolder({ name: 'Alpha' }).folders[0];
  const gone = store.createFolder({ name: 'Gone' }).folders[1];
  store.deleteFolder(gone.id);

  rejects(() => store.updateFolder('f_missing', { name: 'x' }), 404, /not found/);
  rejects(() => store.updateFolder(a.id, { name: '' }), 400);
  rejects(() => store.updateFolder(a.id, { name: 'x'.repeat(65) }), 400);
  rejects(() => store.updateFolder(a.id, { color: 'red; background: url(x)' }), 400, /color/);
  rejects(() => store.updateFolder(a.id, { color: 5 }), 400);
  rejects(() => store.updateFolder(a.id, { order: 'first' }), 400, /number/);
  rejects(() => store.updateFolder(a.id, { order: Infinity }), 400);
  rejects(() => store.updateFolder(a.id, { parentId: 'f_missing' }), 400, /does not exist/);
  rejects(() => store.updateFolder(a.id, { parentId: gone.id }), 400, /deleted/);
  rejects(() => store.updateFolder(a.id, { deletedAt: null }), 400, /unknown field/);
  rejects(() => store.updateFolder(a.id, 'Alpha'), 400, /object/);
  rejects(() => store.updateFolder(gone.id, { name: 'Back' }), 400, /deleted/);
  assert.equal(store.board().folders[0].name, 'Alpha');
});

test('a folder cannot move into itself or its own subfolder', (t) => {
  const { store } = setup(t);
  const a = store.createFolder({ name: 'A' }).folders[0];
  const b = store.createFolder({ name: 'B', parentId: a.id }).folders[1];
  const c = store.createFolder({ name: 'C', parentId: b.id }).folders[2];

  rejects(() => store.updateFolder(a.id, { parentId: a.id }), 400, /into itself/);
  rejects(() => store.updateFolder(a.id, { parentId: c.id }), 400, /into itself/);
  rejects(() => store.updateFolder(b.id, { parentId: c.id }), 400, /into itself/);
  assert.equal(store.board().folders[0].parentId, null);
});

test('a move may not push a subtree past six levels', (t) => {
  const { store } = setup(t);
  const chain = (prefix, length) => {
    let parentId = null;
    const ids = [];
    for (let i = 1; i <= length; i += 1) {
      parentId = folderNamed(store.createFolder({ name: `${prefix}${i}`, parentId }), `${prefix}${i}`).id;
      ids.push(parentId);
    }
    return ids;
  };
  const tall = chain('T', 3);
  const deep = chain('D', 4);

  rejects(() => store.updateFolder(tall[0], { parentId: deep[3] }), 400, /6 levels/);
  const board = store.updateFolder(tall[0], { parentId: deep[2] });
  assert.equal(folderNamed(board, 'T1').parentId, deep[2]);
});

test('deleteFolder tombstones, restoreFolder brings everything back', (t) => {
  const { store, file } = setup(t);
  const top = store.createFolder({ name: 'Top' }).folders[0];
  const mid = store.createFolder({ name: 'Mid', parentId: top.id }).folders[1];
  const leaf = store.createFolder({ name: 'Leaf', parentId: mid.id }).folders[2];
  store.patchThreads(['thread-1'], { folderId: mid.id });
  store.patchThreads(['thread-2'], { folderId: leaf.id });
  const before = store.board();

  const deleted = store.deleteFolder(mid.id);
  assert.match(deleted.folders[1].deletedAt, ISO);
  assert.equal(deleted.folders.length, 3, 'the record stays');
  assert.equal(deleted.folders[2].parentId, mid.id, 'subfolders are not rewritten');
  assert.deepEqual(deleted.threads, before.threads, 'threads are not rewritten');
  assert.equal(onDisk(file).folders[1].deletedAt, deleted.folders[1].deletedAt);

  assert.equal(resolveFolderId(deleted, mid.id), top.id, 'its threads show one level up');
  assert.equal(resolveFolderId(deleted, leaf.id), leaf.id, 'a live subfolder keeps its threads');
  assert.equal(resolveFolderId(deleted, deleted.folders[2].parentId), top.id, 'the subfolder shows one level up');

  store.deleteFolder(top.id);
  assert.equal(resolveFolderId(store.board(), mid.id), null, 'no live ancestor: the root');
  store.restoreFolder(top.id);

  const restored = store.restoreFolder(mid.id);
  assert.deepEqual(restored, before);
  assert.equal(resolveFolderId(restored, mid.id), mid.id);

  rejects(() => store.deleteFolder('f_missing'), 404);
  rejects(() => store.restoreFolder('f_missing'), 404);
  rejects(() => store.deleteFolder(undefined), 404);
});

test('deleting twice or restoring a live folder writes nothing', (t) => {
  const { store, file } = setup(t);
  const a = store.createFolder({ name: 'A' }).folders[0];
  store.deleteFolder(a.id);
  let calls = 0;
  store.onChange(() => { calls += 1; });
  const stamp = fs.statSync(file, { bigint: true });

  const again = store.deleteFolder(a.id);
  assert.equal(again.folders[0].deletedAt, store.board().folders[0].deletedAt);
  store.restoreFolder(a.id);
  assert.equal(calls, 1);
  store.restoreFolder(a.id);
  assert.equal(calls, 1);
  assert.notEqual(fs.statSync(file, { bigint: true }).ino, stamp.ino, 'only the real restore replaced the file');
});

test('resolveFolderId is safe on unknown ids and loops', () => {
  const folder = (id, parentId, deleted) => ({ id, parentId, name: id, deletedAt: deleted ? '2026-01-01T00:00:00.000Z' : null });
  const board = {
    folders: [
      folder('live', null, false),
      folder('gone', 'live', true),
      folder('gone-deeper', 'gone', true),
      folder('loop-a', 'loop-b', true),
      folder('loop-b', 'loop-a', true),
      folder('self', 'self', true),
      folder('orphan', 'nowhere', true),
    ],
  };
  assert.equal(resolveFolderId(board, 'live'), 'live');
  assert.equal(resolveFolderId(board, 'gone'), 'live');
  assert.equal(resolveFolderId(board, 'gone-deeper'), 'live');
  assert.equal(resolveFolderId(board, 'loop-a'), null);
  assert.equal(resolveFolderId(board, 'self'), null);
  assert.equal(resolveFolderId(board, 'orphan'), null);
  assert.equal(resolveFolderId(board, 'unknown'), null);
  assert.equal(resolveFolderId(board, null), null);
  assert.equal(resolveFolderId(board, undefined), null);
  assert.equal(resolveFolderId({ folders: [] }, 'live'), null);

  board.folders.push(folder('added-later', 'gone', false));
  assert.equal(resolveFolderId(board, 'added-later'), 'added-later', 'sees folders added after the first call');
});

test('a hand-made loop of live folders does not hang the store', (t) => {
  const home = tempHome(t);
  const folder = (id, parentId) => ({ id, parentId, name: id, color: null, order: 0, createdAt: null, deletedAt: null });
  fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({
    version: 1, folders: [folder('f_a', 'f_b'), folder('f_b', 'f_a')], stages: [], threads: {}, notes: [],
  }));
  const { store } = setup(t, { home });
  const board = store.createFolder({ name: 'Child', parentId: 'f_a' });
  assert.equal(folderNamed(board, 'Child').parentId, 'f_a');
  store.updateFolder('f_a', { parentId: null });
  assert.equal(store.board().folders[0].parentId, null);
});

// ---------- threads ----------

test('patchThreads changes many threads in one write', (t) => {
  const { store, file, home } = setup(t);
  const folder = store.createFolder({ name: 'Garden' }).folders[0];
  let calls = 0;
  store.onChange(() => { calls += 1; });

  const ids = ['thread-1', 'thread-2', 'thread-3', 'thread-2'];
  const board = store.patchThreads(ids, {
    folderId: folder.id, stage: 'doing', stageOrder: 1.5, nextAction: '  water the\n tomatoes ', hidden: true, tickets: ['ABC-12', 'ABC-12', 'X9-1'],
  });
  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(board.threads), ['thread-1', 'thread-2', 'thread-3']);
  const entry = board.threads['thread-2'];
  assert.match(entry.updatedAt, ISO);
  assert.deepEqual({ ...entry, updatedAt: null }, {
    folderId: folder.id, folderIds: [folder.id], stage: 'doing', stageOrder: 1.5, nextAction: 'water the tomatoes', hidden: true, tickets: ['ABC-12', 'X9-1'], remindAt: null, importance: 0, urgent: false, dueAt: null, starredAt: null, updatedAt: null,
  });
  assert.deepEqual(onDisk(file).threads, board.threads);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.includes('tmp')), []);
});

test('patchThreads: null clears a field and an empty entry leaves the map', (t) => {
  const { store, clock } = setup(t);
  store.patchThreads(['thread-1', 'thread-2'], { stage: 'next', nextAction: 'call back', tickets: ['ABC-1'] });
  const first = store.board().threads['thread-1'].updatedAt;

  clock.ms += 5000;
  let board = store.patchThreads(['thread-1'], { nextAction: null });
  assert.equal(board.threads['thread-1'].nextAction, null);
  assert.equal(board.threads['thread-1'].stage, 'next');
  assert.notEqual(board.threads['thread-1'].updatedAt, first);
  assert.equal(board.threads['thread-2'].updatedAt, first, 'untouched threads keep their time');

  board = store.patchThreads(['thread-1'], { stage: null, tickets: null });
  assert.equal('thread-1' in board.threads, false);
  assert.equal(board.threads['thread-2'].nextAction, 'call back');

  board = store.patchThreads(['thread-2'], { stage: null, nextAction: '   ', tickets: [], hidden: false, stageOrder: null, folderId: null });
  assert.deepEqual(board.threads, {});

  board = store.patchThreads(['thread-9'], { hidden: null });
  assert.deepEqual(board.threads, {}, 'clearing an unknown thread adds nothing');
});

test('patchThreads writes nothing when nothing changes', (t) => {
  const { store } = setup(t);
  store.patchThreads(['thread-1'], { stage: 'next' });
  let calls = 0;
  store.onChange(() => { calls += 1; });
  store.patchThreads(['thread-1'], { stage: 'next' });
  assert.equal(calls, 0);
});

test('patchThreads rejects bad input', (t) => {
  const { store } = setup(t);
  const gone = store.createFolder({ name: 'Gone' }).folders[0];
  store.deleteFolder(gone.id);
  const ok = { stage: 'next' };

  rejects(() => store.patchThreads([], ok), 400, /non-empty list/);
  rejects(() => store.patchThreads('thread-1', ok), 400, /non-empty list/);
  rejects(() => store.patchThreads([''], ok), 400, /thread id/);
  rejects(() => store.patchThreads([42], ok), 400, /thread id/);
  rejects(() => store.patchThreads(['x'.repeat(201)], ok), 400, /thread id/);
  rejects(() => store.patchThreads(['__proto__'], ok), 400, /thread id/);
  rejects(() => store.patchThreads(['t'], {}), 400, /empty/);
  rejects(() => store.patchThreads(['t'], null), 400, /object/);
  rejects(() => store.patchThreads(['t'], { folder: 'x' }), 400, /unknown field "folder"/);
  rejects(() => store.patchThreads(['t'], { folderId: 'f_missing' }), 400, /existing folder/);
  rejects(() => store.patchThreads(['t'], { folderId: gone.id }), 400, /deleted/);
  rejects(() => store.patchThreads(['t'], { stage: 'someday' }), 400, /existing stage/);
  rejects(() => store.patchThreads(['t'], { stageOrder: '1' }), 400, /number/);
  rejects(() => store.patchThreads(['t'], { nextAction: 'x'.repeat(501) }), 400, /500/);
  rejects(() => store.patchThreads(['t'], { nextAction: 5 }), 400);
  rejects(() => store.patchThreads(['t'], { hidden: 'yes' }), 400, /hidden/);
  rejects(() => store.patchThreads(['t'], { tickets: 'ABC-1' }), 400, /tickets/);
  rejects(() => store.patchThreads(['t'], { tickets: ['abc-1'] }), 400, /ABC-123/);
  rejects(() => store.patchThreads(['t'], { tickets: ['ABC-1234567'] }), 400);
  rejects(() => store.patchThreads(['t'], { tickets: ['ABCDEFGHIJK-1'] }), 400);
  rejects(() => store.patchThreads(['t'], { tickets: [7] }), 400);
  rejects(() => store.patchThreads(['t'], { tickets: Array.from({ length: 21 }, (_, i) => `ABC-${i}`) }), 400, /20/);
  // One bad field spoils the whole patch: nothing is half applied.
  rejects(() => store.patchThreads(['t'], { nextAction: 'fine', stage: 'someday' }), 400);
  assert.deepEqual(store.board().threads, {});

  const board = store.patchThreads(['x'.repeat(200)], { nextAction: 'x'.repeat(500), tickets: Array.from({ length: 20 }, (_, i) => `ABC-${i}`) });
  assert.equal(Object.keys(board.threads).length, 1);
});

// ---------- notes ----------

test('notes: add, edit, tick and tombstone', (t) => {
  const { store, file, clock } = setup(t);
  let board = store.addNote({ threadId: 'thread-1', text: '  ask about the fence\n- two posts  ' });
  const note = board.notes[0];
  assert.match(note.id, /^n_[0-9a-z]{7}$/);
  assert.deepEqual({ ...note, id: null }, {
    id: null, threadId: 'thread-1', text: 'ask about the fence\n- two posts', done: false,
    createdAt: '2026-01-05T10:00:00.000Z', updatedAt: '2026-01-05T10:00:00.000Z', deletedAt: null,
  });

  clock.ms += 60_000;
  board = store.updateNote(note.id, { done: true });
  assert.equal(board.notes[0].done, true);
  assert.equal(board.notes[0].updatedAt, '2026-01-05T10:01:00.000Z');
  assert.equal(board.notes[0].createdAt, '2026-01-05T10:00:00.000Z');
  board = store.updateNote(note.id, { text: 'fence is ordered', done: false });
  assert.equal(board.notes[0].text, 'fence is ordered');
  assert.equal(board.notes[0].done, false);

  store.addNote({ threadId: 'thread-1', text: 'second' });
  board = store.deleteNote(note.id);
  assert.equal(board.notes.length, 2, 'the record stays');
  assert.equal(board.notes[0].text, '', 'its text is not handed out');
  assert.match(board.notes[0].deletedAt, ISO);
  assert.equal(board.notes[1].text, 'second');
  assert.equal(store.board().notes[0].text, '');
  assert.equal(onDisk(file).notes[0].text, 'fence is ordered', 'nothing is hard-deleted');

  assert.deepEqual(store.deleteNote(note.id), board, 'deleting twice changes nothing');
});

test('notes reject bad input', (t) => {
  const { store } = setup(t);
  const note = store.addNote({ threadId: 'thread-1', text: 'keep' }).notes[0];
  const gone = store.addNote({ threadId: 'thread-1', text: 'drop' }).notes[1];
  store.deleteNote(gone.id);

  rejects(() => store.addNote({ threadId: 'thread-1', text: '  \n ' }), 400, /1 to 20000/);
  rejects(() => store.addNote({ threadId: 'thread-1', text: 'x'.repeat(20001) }), 400, /1 to 20000/);
  rejects(() => store.addNote({ threadId: 'thread-1', text: 12 }), 400);
  rejects(() => store.addNote({ threadId: '', text: 'x' }), 400, /thread id/);
  rejects(() => store.addNote({ text: 'x' }), 400, /thread id/);
  rejects(() => store.addNote({ threadId: 'x'.repeat(201), text: 'x' }), 400);
  rejects(() => store.addNote({ threadId: 'thread-1', text: 'x', done: true }), 400, /unknown field "done"/);
  rejects(() => store.addNote(undefined), 400);
  rejects(() => store.updateNote('n_missing', { done: true }), 404, /not found/);
  rejects(() => store.updateNote(note.id, { text: '' }), 400);
  rejects(() => store.updateNote(note.id, { done: 'yes' }), 400, /done/);
  rejects(() => store.updateNote(note.id, { threadId: 'other' }), 400, /unknown field/);
  rejects(() => store.updateNote(gone.id, { done: true }), 400, /deleted/);
  rejects(() => store.deleteNote('n_missing'), 404);

  assert.equal(store.addNote({ threadId: 'thread-1', text: 'x'.repeat(20000) }).notes.length, 3);
  assert.equal(store.board().notes[0].text, 'keep');
});

// ---------- stages ----------

test('setStages renames, reorders, adds and removes', (t) => {
  const { store, file } = setup(t);
  store.patchThreads(['stays'], { stage: 'doing', stageOrder: 2 });
  store.patchThreads(['moves-out'], { stage: 'waiting', stageOrder: 4, nextAction: 'check the post' });
  store.patchThreads(['vanishes'], { stage: 'waiting', stageOrder: 1 });
  let calls = 0;
  store.onChange(() => { calls += 1; });

  const board = store.setStages([
    { id: 'done', name: 'Finished' },
    { name: ' Blocked ' },
    { id: 'doing', name: 'Doing' },
    { id: 'next', name: 'Next' },
  ]);
  assert.equal(calls, 1, 'stages and their threads change in the same write');
  assert.deepEqual(board.stages.map((s) => s.name), ['Finished', 'Blocked', 'Doing', 'Next']);
  assert.deepEqual([board.stages[0].id, board.stages[2].id, board.stages[3].id], ['done', 'doing', 'next']);
  assert.match(board.stages[1].id, /^s_[0-9a-z]{7}$/);

  assert.equal(board.threads.stays.stage, 'doing');
  assert.equal(board.threads['moves-out'].stage, null, 'back to the Inbox');
  assert.equal(board.threads['moves-out'].stageOrder, null);
  assert.equal(board.threads['moves-out'].nextAction, 'check the post');
  assert.equal('vanishes' in board.threads, false, 'an entry with nothing left is removed');
  assert.deepEqual(onDisk(file), board);

  store.patchThreads(['stays'], { stage: board.stages[1].id });
  assert.deepEqual(store.setStages([]).stages, []);
  assert.deepEqual(Object.keys(store.board().threads), ['moves-out'], 'only the entry with a next action is left');
});

test('setStages rejects bad input', (t) => {
  const { store } = setup(t);
  rejects(() => store.setStages({ stages: [] }), 400, /list/);
  rejects(() => store.setStages(undefined), 400, /list/);
  rejects(() => store.setStages([{ id: 'someday', name: 'Someday' }]), 400, /unknown stage id/);
  rejects(() => store.setStages([{ id: 'next', name: 'A' }, { id: 'next', name: 'B' }]), 400, /twice/);
  rejects(() => store.setStages([{ id: 'next', name: 'Same' }, { name: 'same' }]), 400, /named/);
  rejects(() => store.setStages([{ id: 'next', name: '  ' }]), 400, /stage name/);
  rejects(() => store.setStages([{ id: 'next' }]), 400, /stage name/);
  rejects(() => store.setStages([{ name: 'x'.repeat(41) }]), 400);
  rejects(() => store.setStages([{ name: 'Ok', color: 'red' }]), 400, /unknown field/);
  rejects(() => store.setStages(['Next']), 400, /object/);
  rejects(() => store.setStages(Array.from({ length: 21 }, (_, i) => ({ name: `Stage ${i}` }))), 400, /20/);
  assert.deepEqual(store.board().stages, DEFAULT_STAGES.map((s) => ({ ...s })));
});

// ---------- change notices ----------

test('onChange fires after each saved change and can be switched off', (t) => {
  const { store } = setup(t);
  const seen = [];
  const off = store.onChange((info) => seen.push(info));
  store.onChange(() => { throw new Error('a broken listener'); });

  const folder = store.createFolder({ name: 'A' }).folders[0];
  store.updateFolder(folder.id, { name: 'B' });
  rejects(() => store.updateFolder(folder.id, { name: '' }), 400);
  store.patchThreads(['thread-1'], { hidden: true });
  const note = store.addNote({ threadId: 'thread-1', text: 'x' }).notes[0];
  store.updateNote(note.id, { done: true });
  store.deleteNote(note.id);
  store.setStages([{ name: 'Only' }]);
  store.deleteFolder(folder.id);
  store.restoreFolder(folder.id);
  assert.equal(seen.length, 9);
  assert.deepEqual(seen[0], { external: false });

  off();
  store.createFolder({ name: 'C' });
  assert.equal(seen.length, 9);
});

// ---------- atomic writes ----------

test('a failure between the temp write and the rename leaves the old file and state intact', (t) => {
  const home = tempHome(t);
  let failing = false;
  let tmpSeen = null;
  const rename = (from, to) => {
    if (failing) {
      tmpSeen = { name: path.basename(from), board: onDisk(from) };
      throw new Error('disk went away');
    }
    fs.renameSync(from, to);
  };
  const { store, file } = setup(t, { home, rename });
  store.createFolder({ name: 'Kept' });
  const bytes = fs.readFileSync(file);
  const board = store.board();
  let calls = 0;
  store.onChange(() => { calls += 1; });

  failing = true;
  rejects(() => store.createFolder({ name: 'Lost' }), 500, /could not save board\.json/);
  assert.equal(tmpSeen.name, `board.json.tmp-${process.pid}`);
  assert.equal(tmpSeen.board.folders.length, 2, 'the new version was fully written to the temp file first');
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(store.board(), board, 'memory matches the disk');
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.includes('tmp')), []);

  failing = false;
  assert.deepEqual(store.createFolder({ name: 'Next' }).folders.map((f) => f.name), ['Kept', 'Next']);
});

test('a process that dies before the rename leaves the old file; the next open cleans up', (t) => {
  const { home, store, file } = setup(t);
  store.createFolder({ name: 'Kept' });
  store.close();
  const bytes = fs.readFileSync(file);

  const script = `
    import { openStore } from ${JSON.stringify(STORE_URL)};
    const store = openStore({ home: process.argv[1], rename: () => process.exit(9) });
    store.createFolder({ name: 'Lost' });
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, home], { encoding: 'utf8' });
  assert.equal(child.status, 9, child.stderr);

  assert.deepEqual(fs.readFileSync(file), bytes);
  const left = fs.readdirSync(home).filter((name) => name.startsWith('board.json.tmp-'));
  assert.equal(left.length, 1, 'the dead process left its temp file');

  const again = setup(t, { home }).store;
  assert.deepEqual(again.board().folders.map((f) => f.name), ['Kept']);
  assert.deepEqual(again.warnings, []);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.startsWith('board.json.tmp-')), []);
});

// ---------- a file we cannot use ----------

test('a corrupt board.json is moved aside, never overwritten; defaults when there is no backup', (t) => {
  const home = tempHome(t);
  const bad = '{ "version": 1, "folders": [ { "id": "f_1", "name": "Half wri';
  fs.writeFileSync(path.join(home, 'board.json'), bad);
  const { store, file } = setup(t, { home });

  assert.deepEqual(store.board().folders, []);
  assert.equal(store.board().stages.length, 4);
  const aside = fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-'));
  assert.deepEqual(aside, ['board.corrupt-2026-01-05T10-00-00Z.json']);
  assert.equal(fs.readFileSync(path.join(home, aside[0]), 'utf8'), bad);
  assert.equal(store.warnings.length, 1);
  assert.match(store.warnings[0], /not valid JSON.*board\.corrupt-.*an empty board/);
  assert.equal(store.warnings[0].includes('Half wri'), false, 'the warning does not quote the file');
  assert.equal(onDisk(file).version, 1);

  store.createFolder({ name: 'Works again' });
  assert.equal(onDisk(file).folders.length, 1);
});

test('a corrupt board.json restarts from the newest valid backup', (t) => {
  const { home, store, clock, file } = setup(t);
  store.createFolder({ name: 'One' });
  clock.ms += 60_000;
  store.createFolder({ name: 'Two' });
  clock.ms += 60_000;
  store.createFolder({ name: 'Three' });
  store.close();
  // backups now hold: the empty board, then [One], then [One, Two]
  fs.writeFileSync(path.join(home, 'backups', 'board-2026-01-05T10-09-00Z.json'), 'garbage');
  fs.writeFileSync(path.join(home, 'backups', 'board-2026-01-05T10-08-00Z.json'), '{"version":1,"folders":"nope"}');
  fs.writeFileSync(file, '');

  const again = setup(t, { home }).store;
  assert.deepEqual(again.board().folders.map((f) => f.name), ['One', 'Two']);
  assert.match(again.warnings[0], /backup board-2026-01-05T10-02-00Z\.json/);
  assert.deepEqual(onDisk(file).folders.map((f) => f.name), ['One', 'Two']);
  assert.equal(fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-')).length, 1);
});

test('valid JSON that is not a version 1 board is treated the same way', (t) => {
  for (const text of ['[]', '"board"', '{"version":2,"folders":[]}', '{"version":1,"threads":[]}', '{"version":1,"notes":{}}']) {
    const home = tempHome(t);
    fs.writeFileSync(path.join(home, 'board.json'), text);
    const { store } = setup(t, { home });
    assert.equal(store.warnings.length, 1, text);
    const aside = fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-'));
    assert.equal(fs.readFileSync(path.join(home, aside[0]), 'utf8'), text);
    assert.deepEqual(store.board().folders, []);
  }
});

test('two corrupt files in the same second are both kept', (t) => {
  const home = tempHome(t);
  fs.writeFileSync(path.join(home, 'board.json'), 'first');
  setup(t, { home }).store.close();
  fs.writeFileSync(path.join(home, 'board.json'), 'second');
  setup(t, { home });
  const aside = fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-'));
  assert.deepEqual(aside.map((name) => fs.readFileSync(path.join(home, name), 'utf8')).sort(), ['first', 'second']);
});

test('a missing board.json with backups left is restored from the newest backup', (t) => {
  const { home, store, clock, file } = setup(t);
  store.createFolder({ name: 'One' });
  clock.ms += 60_000;
  store.createFolder({ name: 'Two' });
  store.close();
  fs.rmSync(file);

  const again = setup(t, { home }).store;
  assert.deepEqual(again.board().folders.map((f) => f.name), ['One']);
  assert.match(again.warnings[0], /missing.*backup/);
});

test('hand-edited files are read leniently and malformed entries are reported', (t) => {
  const home = tempHome(t);
  fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({
    version: 1,
    folders: [{ id: 'f_ok', name: 'Kept' }, { name: 'no id' }, 'text', { id: 'f_ok', name: 'Twin' }],
    threads: { 'thread-1': { stage: 'doing', tickets: ['ABC-1', 'nope'] }, 'thread-2': { stage: 'unknown' }, 'thread-3': 5 },
    notes: [{ id: 'n_ok', threadId: 'thread-1', text: 'kept' }, { id: 'n_bad' }],
  }));
  const { store } = setup(t, { home });
  const board = store.board();
  assert.deepEqual(board.folders, [{ id: 'f_ok', parentId: null, name: 'Kept', color: null, icon: null, order: 0, createdAt: null, deletedAt: null }]);
  assert.equal(board.stages.length, 4, 'missing stages fall back to the defaults');
  assert.deepEqual(board.threads, {
    'thread-1': { folderId: null, folderIds: [], stage: 'doing', stageOrder: null, nextAction: null, hidden: false, tickets: ['ABC-1'], remindAt: null, importance: 0, urgent: false, dueAt: null, starredAt: null, updatedAt: null },
  });
  assert.deepEqual(board.notes.map((n) => n.id), ['n_ok']);
  assert.match(store.warnings[0], /5 malformed entries/);
  assert.equal(fs.readdirSync(home).some((name) => name.startsWith('board.corrupt-')), false);
});

test('a file that can be neither read nor moved aside blocks writes until it is fixed', { skip: process.getuid?.() === 0 }, (t) => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, 'backups'));
  fs.writeFileSync(path.join(home, 'board.json'), 'not json');
  fs.chmodSync(home, 0o500);
  const { store, file } = setup(t, { home });

  assert.match(store.warnings[0], /could not be moved aside/);
  assert.equal(store.board().stages.length, 4);
  rejects(() => store.createFolder({ name: 'A' }), 500, /not saved/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'not json');

  fs.chmodSync(home, 0o700);
  assert.equal(store.createFolder({ name: 'A' }).folders.length, 1);
  assert.equal(onDisk(file).folders.length, 1);
  assert.equal(fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-')).length, 1);
});

// ---------- backups ----------

test('the first write of a minute backs up the previous file; a burst does not flush history', (t) => {
  const { home, store, clock } = setup(t);
  assert.deepEqual(backupsOf(home), [], 'nothing to back up on first use');

  store.createFolder({ name: 'One' });
  clock.ms += 10_000;
  store.createFolder({ name: 'Two' });
  clock.ms += 10_000;
  store.createFolder({ name: 'Three' });
  assert.deepEqual(backupsOf(home), ['board-2026-01-05T10-00-00Z.json']);
  assert.deepEqual(onDisk(path.join(home, 'backups', backupsOf(home)[0])).folders, [], 'the state before the burst');

  clock.ms += 60_000;
  store.createFolder({ name: 'Four' });
  assert.deepEqual(backupsOf(home), ['board-2026-01-05T10-00-00Z.json', 'board-2026-01-05T10-01-20Z.json']);
  const second = onDisk(path.join(home, 'backups', backupsOf(home)[1]));
  assert.deepEqual(second.folders.map((f) => f.name), ['One', 'Two', 'Three'], 'the file as it was before this write');
});

test('only the newest ten backups are kept', (t) => {
  const { home, store, clock } = setup(t);
  for (let minute = 0; minute < 15; minute += 1) {
    store.patchThreads(['thread-1'], { stageOrder: minute });
    clock.ms += 60_000;
  }
  const names = backupsOf(home);
  assert.equal(names.length, 10);
  assert.equal(names[0], 'board-2026-01-05T10-05-00Z.json');
  assert.equal(names[9], 'board-2026-01-05T10-14-00Z.json');
  assert.equal(onDisk(path.join(home, 'backups', names[9])).threads['thread-1'].stageOrder, 13);

  fs.writeFileSync(path.join(home, 'backups', 'notes.txt'), 'not ours');
  store.patchThreads(['thread-1'], { stageOrder: 99 });
  assert.equal(backupsOf(home).includes('notes.txt'), true, 'files that are not backups are left alone');
  assert.equal(backupsOf(home).length, 11);
});

// ---------- changes made by someone else ----------

test('a change by a second store is picked up before the next mutation', (t) => {
  const first = setup(t);
  const second = setup(t, { home: first.home });
  const seen = [];
  first.store.onChange((info) => seen.push(info));

  second.store.createFolder({ name: 'From the second' });
  second.store.patchThreads(['thread-1'], { stage: 'doing' });
  assert.deepEqual(first.store.board().folders, [], 'not seen yet');

  const board = first.store.createFolder({ name: 'From the first' });
  assert.deepEqual(board.folders.map((f) => f.name), ['From the second', 'From the first']);
  assert.equal(board.threads['thread-1'].stage, 'doing');
  assert.deepEqual(onDisk(first.file), board);
  assert.deepEqual(seen, [{ external: true }, { external: false }]);

  // Validation runs against the reloaded board, not the stale one.
  second.store.deleteFolder(board.folders[0].id);
  rejects(() => first.store.createFolder({ name: 'Child', parentId: board.folders[0].id }), 400, /deleted/);
});

test('a hand edit shows up through the periodic check and fires onChange', async (t) => {
  const { store, file } = setup(t, { pollMs: 15 });
  store.createFolder({ name: 'Mine' });
  const seen = [];
  store.onChange((info) => seen.push(info));

  const edited = onDisk(file);
  edited.folders[0].name = 'Edited by hand';
  fs.writeFileSync(file, JSON.stringify(edited));
  await waitFor(() => seen.length > 0);
  assert.deepEqual(seen, [{ external: true }]);
  assert.equal(store.board().folders[0].name, 'Edited by hand');

  // Saving the same content again (a touch) is not a change.
  fs.writeFileSync(file, JSON.stringify(edited, null, 4));
  await sleep(80);
  assert.equal(seen.length, 1);
});

test('a file broken while we run is moved aside and our last good board is kept', async (t) => {
  const { home, store, file } = setup(t, { pollMs: 15 });
  store.createFolder({ name: 'Mine' });
  const seen = [];
  store.onChange((info) => seen.push(info));

  fs.writeFileSync(file, '{ "version": 1, "folders": [');
  await waitFor(() => seen.length > 0);
  assert.deepEqual(store.board().folders.map((f) => f.name), ['Mine']);
  assert.deepEqual(onDisk(file).folders.map((f) => f.name), ['Mine']);
  assert.match(store.warnings[0], /the last version this server had/);
  const aside = fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-'));
  assert.equal(fs.readFileSync(path.join(home, aside[0]), 'utf8'), '{ "version": 1, "folders": [');

  // Before a mutation there is no waiting: the broken file is set aside at once.
  fs.writeFileSync(file, 'broken again');
  const board = store.createFolder({ name: 'After' });
  assert.deepEqual(board.folders.map((f) => f.name), ['Mine', 'After']);
  assert.equal(fs.readdirSync(home).filter((name) => name.startsWith('board.corrupt-')).length, 2);
});

test('a board.json removed while we run comes back with the next change', (t) => {
  const { store, file } = setup(t);
  store.createFolder({ name: 'Mine' });
  fs.rmSync(file);
  store.patchThreads(['thread-1'], { hidden: true });
  assert.deepEqual(onDisk(file).folders.map((f) => f.name), ['Mine']);
  assert.equal(onDisk(file).threads['thread-1'].hidden, true);
});

// ---------- speed ----------

test('a write with 1000 thread entries stays under 50 ms', (t) => {
  const home = tempHome(t);
  const store = openStore({ home, pollMs: 60_000 });
  t.after(() => store.close());
  const folder = store.createFolder({ name: 'Everything' }).folders[0];
  const ids = Array.from({ length: 1000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

  const timed = (fn) => {
    const start = performance.now();
    fn();
    return performance.now() - start;
  };
  const bulk = timed(() => store.patchThreads(ids, {
    folderId: folder.id, stage: 'doing', stageOrder: 3, nextAction: 'a line of ordinary length about what comes next', tickets: ['ABC-101', 'ABC-102'],
  }));
  assert.equal(Object.keys(store.board().threads).length, 1000);

  const single = [];
  for (let i = 0; i < 9; i += 1) single.push(timed(() => store.patchThreads([ids[i]], { stageOrder: 100 + i })));
  single.sort((a, b) => a - b);
  const median = single[4];
  t.diagnostic(`bulk write of 1000 entries: ${bulk.toFixed(1)} ms; one-card write: median ${median.toFixed(1)} ms, slowest ${single[8].toFixed(1)} ms`);
  assert.ok(bulk < 50, `bulk write took ${bulk.toFixed(1)} ms`);
  assert.ok(median < 50, `median write took ${median.toFixed(1)} ms`);
  assert.ok(fs.statSync(path.join(home, 'board.json')).size > 150_000);
});

// ---------- reminders ----------

test('remindAt is saved as an ISO time, cleared with null, and bad values are refused', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-remind-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = openStore({ home });
  try {
    store.patchThreads(['t1'], { remindAt: '2030-05-01T09:00:00+02:00' });
    assert.equal(store.board().threads.t1.remindAt, '2030-05-01T07:00:00.000Z');
    assert.throws(() => store.patchThreads(['t1'], { remindAt: 'tomorrow' }), /date and time/);
    assert.throws(() => store.patchThreads(['t1'], { remindAt: 12345 }), /date and time/);
    for (const loose of ['2030', 'x 2030', '12/25/2030', '2030-01-01 junk', '2030-02-30T10:00:00Z', '2030-05-01T09:00', '2030-13-01T09:00:00Z']) {
      assert.throws(() => store.patchThreads(['t1'], { remindAt: loose }), /date and time/, loose);
    }
    assert.equal(store.board().threads.t1.remindAt, '2030-05-01T07:00:00.000Z', 'refused values change nothing');
    assert.throws(() => store.patchThreads(['t1'], { remindAt: '1999-01-01T00:00:00Z' }), /out of range/);
    store.patchThreads(['t1'], { remindAt: null });
    assert.equal(store.board().threads.t1, undefined);
  } finally {
    store.close?.();
  }
  const again = openStore({ home });
  try {
    again.patchThreads(['t2'], { remindAt: '2030-05-01T07:00:00.000Z' });
  } finally {
    again.close?.();
  }
  const reopened = openStore({ home });
  try {
    assert.equal(reopened.board().threads.t2.remindAt, '2030-05-01T07:00:00.000Z');
  } finally {
    reopened.close?.();
  }
});

// ---------- tags: a session in several folders ----------

test('a session can carry several folders; add and remove work for many sessions at once', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-tags-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = openStore({ home });
  t.after(() => store.close?.());
  const idOf = (name) => store.board().folders.find((folder) => folder.name === name).id;
  store.createFolder({ name: 'Harbor' });
  store.createFolder({ name: 'UI', parentId: idOf('Harbor') });
  store.createFolder({ name: 'Integration', parentId: idOf('Harbor') });
  const [ui, integration, harbor] = [idOf('UI'), idOf('Integration'), idOf('Harbor')];

  store.patchThreads(['a', 'b'], { addFolderIds: [ui] });
  store.patchThreads(['a'], { addFolderIds: [integration, ui] });
  assert.deepEqual(store.board().threads.a.folderIds, [ui, integration]);
  assert.equal(store.board().threads.a.folderId, ui, 'folderId is the first folder');
  assert.deepEqual(store.board().threads.b.folderIds, [ui]);

  store.patchThreads(['a', 'b'], { removeFolderIds: [ui] });
  assert.deepEqual(store.board().threads.a.folderIds, [integration]);
  assert.equal(store.board().threads.a.folderId, integration);
  assert.equal(store.board().threads.b, undefined, 'a session with nothing left is dropped from the file');

  store.patchThreads(['a'], { removeFolderIds: [integration], addFolderIds: [harbor] });
  assert.deepEqual(store.board().threads.a.folderIds, [harbor]);
  store.patchThreads(['a'], { folderIds: [ui, integration, ui] });
  assert.deepEqual(store.board().threads.a.folderIds, [ui, integration], 'doubles are dropped');
  store.patchThreads(['a'], { folderId: harbor });
  assert.deepEqual(store.board().threads.a.folderIds, [harbor], 'the old single-folder patch still sets exactly one');
  store.patchThreads(['a'], { folderIds: [] });
  assert.equal(store.board().threads.a, undefined);

  assert.throws(() => store.patchThreads(['a'], { folderIds: ['nope'] }), /existing folder ids/);
  assert.throws(() => store.patchThreads(['a'], { addFolderIds: 'x' }), /list of up to 20/);
  assert.throws(() => store.patchThreads(['a'], { folderId: ui, addFolderIds: [harbor] }), /one way/);
  assert.throws(() => store.patchThreads(['a'], { folderIds: [ui], folderId: ui }), /one way/);
  store.deleteFolder(ui);
  assert.throws(() => store.patchThreads(['a'], { addFolderIds: [ui] }), /deleted/);
  store.patchThreads(['a'], { addFolderIds: [integration] });
  store.patchThreads(['a'], { removeFolderIds: [ui] });
  assert.deepEqual(store.board().threads.a.folderIds, [integration], 'taking away a deleted folder is allowed and harmless');
});

test('a file from before tags is read as one folder per session', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-tags-old-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({
    version: 1,
    folders: [{ id: 'f_one', parentId: null, name: 'One', color: null, order: 0, createdAt: null, updatedAt: null, deletedAt: null }],
    stages: [{ id: 'doing', name: 'Doing' }],
    threads: { old: { folderId: 'f_one', hidden: false }, none: { stage: 'doing' }, both: { folderId: 'ignored', folderIds: ['f_one', 'f_one', 7] } },
    notes: [],
  }));
  const store = openStore({ home });
  t.after(() => store.close?.());
  const { threads } = store.board();
  assert.deepEqual([threads.old.folderId, threads.old.folderIds], ['f_one', ['f_one']]);
  assert.deepEqual([threads.none.folderId, threads.none.folderIds], [null, []]);
  assert.deepEqual([threads.both.folderId, threads.both.folderIds], ['f_one', ['f_one']], 'the list wins and is cleaned');
});

test('a tag keeps a chosen emoji, the word that switches it off, or nothing', (t) => {
  const { store } = setup(t);
  const tag = store.createFolder({ name: 'Billing' }).folders[0];
  assert.equal(tag.icon, null);
  assert.equal(store.updateFolder(tag.id, { icon: '💳' }).folders[0].icon, '💳');
  assert.equal(store.updateFolder(tag.id, { icon: '👨‍👩‍👧' }).folders[0].icon, '👨‍👩‍👧');
  assert.equal(store.updateFolder(tag.id, { icon: 'none' }).folders[0].icon, 'none');
  assert.equal(store.updateFolder(tag.id, { icon: null }).folders[0].icon, null);
  for (const bad of ['', 'x', 'card', '<b>', '1', '💳💳💳💳💳💳💳💳💳', 5, '💳 x']) {
    rejects(() => store.updateFolder(tag.id, { icon: bad }), 400);
  }
  assert.equal(store.board().folders[0].icon, null);
});

test('importance, urgent and a deadline are saved per session; bad values are refused; clearing leaves no entry', (t) => {
  const { store } = setup(t);
  store.patchThreads(['t1'], { importance: 2, urgent: true, dueAt: '2030-05-01T18:00:00+02:00' });
  const entry = store.board().threads.t1;
  assert.deepEqual([entry.importance, entry.urgent, entry.dueAt], [2, true, '2030-05-01T16:00:00.000Z']);
  for (const bad of [4, -1, 1.5, '2', true]) rejects(() => store.patchThreads(['t1'], { importance: bad }), 400, /importance/);
  for (const bad of ['yes', 1]) rejects(() => store.patchThreads(['t1'], { urgent: bad }), 400, /urgent/);
  for (const bad of ['friday', '2030-02-30T10:00:00Z', '2030-05-01', 5]) rejects(() => store.patchThreads(['t1'], { dueAt: bad }), 400, /dueAt/);
  assert.deepEqual(store.board().threads.t1.importance, 2, 'refused values change nothing');
  store.patchThreads(['t1'], { importance: null, urgent: null, dueAt: null });
  assert.equal(store.board().threads.t1, undefined);
});

test('an older board file without priority fields loads with nothing set', (t) => {
  const home = tempHome(t);
  fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({ version: 1, folders: [], threads: { t1: { nextAction: 'call back' }, t2: { importance: 7, urgent: 'x', dueAt: 'nope', hidden: true } }, notes: [] }));
  const { store } = setup(t, { home });
  const { t1, t2 } = store.board().threads;
  assert.deepEqual([t1.importance, t1.urgent, t1.dueAt], [0, false, null]);
  assert.deepEqual([t2.importance, t2.urgent, t2.dueAt], [0, false, null]);
});

test('the Today stack: tasks in order, new ones get an id, bad ones are refused, done ones go after two weeks', (t) => {
  const { store, clock, file } = setup(t);
  let board = store.setStack([
    { kind: 'todo', text: '  Reply to   the vendor ' },
    { kind: 'thread', threadId: 't1' },
    { kind: 'ticket', ticketId: 'abc-12' },
  ]);
  assert.deepEqual(board.stack.map((item) => [item.kind, item.text, item.threadId, item.ticketId, item.doneAt]), [
    ['todo', 'Reply to the vendor', null, null, null], ['thread', null, 't1', null, null], ['ticket', null, null, 'ABC-12', null],
  ]);
  assert.ok(board.stack.every((item) => /^k_/.test(item.id) && item.createdAt === '2026-01-05T10:00:00.000Z'));
  const [todo, session, ticket] = board.stack;
  // Reorder, tick one off, link the ticket to a session; ids and createdAt stay.
  clock.ms += 60000;
  board = store.setStack([{ ...ticket, threadId: 't9' }, { ...todo, doneAt: '2026-01-05T10:01:00.000Z' }, session]);
  assert.deepEqual(board.stack.map((item) => item.id), [ticket.id, todo.id, session.id]);
  assert.equal(board.stack[0].threadId, 't9');
  assert.equal(board.stack[1].createdAt, '2026-01-05T10:00:00.000Z');
  assert.equal(board.stack[1].doneAt, '2026-01-05T10:01:00.000Z');
  for (const bad of [
    [{ kind: 'todo', text: '   ' }], [{ kind: 'thread' }], [{ kind: 'ticket', ticketId: 'nope' }], [{ kind: 'other', text: 'x' }],
    [{ kind: 'todo', text: 'x', extra: 1 }], [{ ...session }, { ...session }], [{ kind: 'todo', text: 'x'.repeat(301) }], 'not a list',
  ]) rejects(() => store.setStack(bad), 400);
  assert.equal(store.board().stack.length, 3, 'refused lists change nothing');
  // Two weeks after it was ticked off, a task is dropped on the next save.
  clock.ms += 15 * 86400000;
  board = store.setStack(store.board().stack);
  assert.deepEqual(board.stack.map((item) => item.id), [ticket.id, session.id]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).stack.map((item) => item.id), [ticket.id, session.id]);
  assert.equal(store.setStack([]).stack.length, 0);
});

test('a hand-edited stack keeps the good tasks and drops the broken ones', (t) => {
  const home = tempHome(t);
  fs.writeFileSync(path.join(home, 'board.json'), JSON.stringify({ version: 1, stack: [
    { id: 'k_1', kind: 'todo', text: 'ok' }, { id: 'k_2', kind: 'todo', text: '' }, { id: 'k_3', kind: 'ticket', ticketId: 'bad' },
    { kind: 'thread', threadId: 't1' }, { id: 'k_4', kind: 'thread', threadId: 't1', doneAt: 'never' },
  ] }));
  const { store } = setup(t, { home });
  assert.deepEqual(store.board().stack.map((item) => [item.id, item.doneAt]), [['k_1', null], ['k_4', null]]);
});

test('a new task can bring its own id (k_ and letters), so two quick saves name the same task', (t) => {
  const { store } = setup(t);
  store.setStack([{ id: 'k_page1', kind: 'todo', text: 'one' }]);
  const board = store.setStack([{ id: 'k_page1', kind: 'todo', text: 'one', doneAt: '2026-01-05T10:00:00.000Z' }]);
  assert.deepEqual(board.stack.map((item) => [item.id, item.doneAt]), [['k_page1', '2026-01-05T10:00:00.000Z']]);
  // An id that is not of that shape is replaced.
  assert.match(store.setStack([{ id: 'weird id', kind: 'todo', text: 'x' }]).stack[0].id, /^k_[a-z0-9]+$/);
});

test('ready messages: saved in order with ids; null goes back to the defaults; bad ones refused', (t) => {
  const { store } = setup(t);
  assert.equal(store.board().prompts, null);
  let board = store.setPrompts([{ title: ' Status ', text: ' What is going on? ' }, { id: 'p_keep1', title: 'Go on', text: 'Carry on.' }]);
  assert.deepEqual(board.prompts.map((p) => [p.title, p.text]), [['Status', 'What is going on?'], ['Go on', 'Carry on.']]);
  assert.match(board.prompts[0].id, /^p_/);
  assert.equal(board.prompts[1].id, 'p_keep1');
  for (const bad of [[{ title: '', text: 'x' }], [{ title: 'x', text: '' }], [{ title: 'x'.repeat(61), text: 'y' }], [{ title: 'a', text: 'b', extra: 1 }], 'nope']) {
    rejects(() => store.setPrompts(bad), 400);
  }
  assert.equal(store.setPrompts(null).prompts, null);
});

test('auto titles: on by default once switched on it counts from then; marks are kept; off keeps the marks', (t) => {
  const { store, clock } = setup(t);
  assert.equal(store.board().autoTitle, null);
  let board = store.setAutoTitle({ enabled: true });
  assert.deepEqual([board.autoTitle.enabled, board.autoTitle.since], [true, '2026-01-05T10:00:00.000Z']);
  clock.ms += 60000;
  board = store.markAutoTitled(['t1', 't2']);
  assert.deepEqual(Object.keys(board.autoTitle.done).sort(), ['t1', 't2']);
  assert.equal(store.setAutoTitle({ enabled: true }).autoTitle.since, '2026-01-05T10:00:00.000Z', 'already on: the start stays');
  board = store.setAutoTitle({ enabled: false });
  assert.deepEqual([board.autoTitle.enabled, Object.keys(board.autoTitle.done).length], [false, 2]);
  clock.ms += 60000;
  assert.equal(store.setAutoTitle({ enabled: true }).autoTitle.since, '2026-01-05T10:02:00.000Z', 'on again: counts from now');
  rejects(() => store.setAutoTitle({ enabled: 'yes' }), 400);
  rejects(() => store.setAutoTitle({ enabled: true, since: 'x' }), 400);
});

test('a star is saved per session with its time; bad values are refused; taking it off leaves no entry', (t) => {
  const { store } = setup(t);
  store.patchThreads(['t1'], { starredAt: '2030-05-01T18:00:00+02:00' });
  assert.equal(store.board().threads.t1.starredAt, '2030-05-01T16:00:00.000Z');
  for (const bad of [true, 'now', 5]) rejects(() => store.patchThreads(['t1'], { starredAt: bad }), 400, /starredAt/);
  store.patchThreads(['t1'], { starredAt: null });
  assert.equal(store.board().threads.t1, undefined);
});

test('the Today stack: subtasks keep their parent by the id the page sent; a missing parent, itself or a loop makes them top level', (t) => {
  const { store } = setup(t);
  let board = store.setStack([
    { id: 'k_parent01', kind: 'todo', text: 'Plan' },
    { id: 'k_child001', kind: 'todo', text: 'Step', parentId: 'k_parent01' },
    { id: 'k_grand001', kind: 'todo', text: 'Part', parentId: 'k_child001' },
    { id: 'k_orphan01', kind: 'todo', text: 'Orphan', parentId: 'k_nothere1' },
    { id: 'k_selfie01', kind: 'todo', text: 'Self', parentId: 'k_selfie01' },
    { id: 'k_loopa001', kind: 'todo', text: 'Loop A', parentId: 'k_loopb001' },
    { id: 'k_loopb001', kind: 'todo', text: 'Loop B', parentId: 'k_loopa001' },
  ]);
  const parentOf = Object.fromEntries(board.stack.map((item) => [item.text, item.parentId]));
  assert.equal(parentOf.Step, 'k_parent01');
  assert.equal(parentOf.Part, 'k_child001');
  assert.equal(parentOf.Orphan, null);
  assert.equal(parentOf.Self, null);
  assert.ok(parentOf['Loop A'] === null || parentOf['Loop B'] === null, 'a loop is broken');
  assert.throws(() => store.setStack([{ kind: 'todo', text: 'x', parentId: 42 }]), /parentId/);
  // Saved and read back.
  board = store.setStack(store.board().stack);
  assert.equal(board.stack.find((item) => item.text === 'Part').parentId, 'k_child001');
});

test('Claude Code settle marks: saved by id, null drops one, bad ids and shapes refused, odd ones dropped on reading', (t) => {
  const { store, file, home } = setup(t);
  const mark = { state: 'settled', at: '2026-01-05T10:00:00.000Z', lastActivityAt: '2026-01-04T09:00:00.000Z', archived: false, archivedAt: null, goneAt: null };
  let board = store.setClaudeSettle({ 'claude:abc-1': mark, 'claude:abc-2': { ...mark, state: 'open', archived: true, archivedAt: '2026-01-03T08:00:00.000Z' }, 'claude:abc-6': { ...mark, archivedAt: '2026-01-03T08:00:00.000Z' } });
  assert.deepEqual(board.claudeSettle['claude:abc-1'], mark);
  assert.equal(onDisk(file).claudeSettle['claude:abc-2'].state, 'open');
  assert.equal(board.claudeSettle['claude:abc-2'].archivedAt, '2026-01-03T08:00:00.000Z');
  assert.equal(board.claudeSettle['claude:abc-6'].archivedAt, null, 'an archive time only with archived');
  board = store.setClaudeSettle({ 'claude:abc-6': null });
  board = store.setClaudeSettle({ 'claude:abc-1': null });
  assert.deepEqual(Object.keys(board.claudeSettle), ['claude:abc-2']);
  rejects(() => store.setClaudeSettle({ 'f1094162-0000': mark }), 400, /Claude Code session id/);
  rejects(() => store.setClaudeSettle({ 'claude:abc-3': { ...mark, state: 'done' } }), 400, /state/);
  rejects(() => store.setClaudeSettle({ 'claude:abc-3': { ...mark, at: 'soon' } }), 400, /time/);
  rejects(() => store.setClaudeSettle([]), 400);
  // Edited by hand: what is not a mark of a Claude Code chat is left out, the rest is read.
  const raw = onDisk(file);
  raw.claudeSettle = { ...raw.claudeSettle, 't3-thread': mark, 'claude:abc-4': { state: 'settled' }, 'claude:abc-5': mark };
  fs.writeFileSync(file, JSON.stringify(raw));
  store.close();
  const again = setup(t, { home }).store;
  assert.deepEqual(Object.keys(again.board().claudeSettle).sort(), ['claude:abc-2', 'claude:abc-5']);
});
