// New titles from T3 Code after the 3rd run (server/autotitle.mjs). Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createAutoTitler, titleCandidates } from '../server/autotitle.mjs';

const SINCE = '2030-01-10T00:00:00.000Z';
const after = '2030-01-11T00:00:00.000Z';
const before = '2030-01-09T00:00:00.000Z';
const row = (id, extra = {}) => ({ id, renamed: false, regeneratedAt: null, regenerating: null, thirdRunAt: after, runs: 3, ...extra });
const thread = (id, extra = {}) => ({ id, lane: 'idle', section: 'active', machine: { local: true }, ...extra });

test('who gets a new title: 3rd run ended since the rule began, never named by hand, never retitled, not asked yet, on this computer', () => {
  const info = [
    row('ok'),
    row('hand', { renamed: true }),
    row('retitled', { regeneratedAt: before }),
    row('writing', { regenerating: 'cmd-1' }),
    row('old', { thirdRunAt: before }),
    row('two-runs', { thirdRunAt: null, runs: 2 }),
    row('asked'),
    row('far'),
    row('gone'),
  ];
  const threads = ['ok', 'hand', 'retitled', 'writing', 'old', 'two-runs', 'asked'].map((id) => thread(id)).concat(thread('far', { machine: { local: false } }));
  const settings = { enabled: true, since: SINCE, done: { asked: after } };
  assert.deepEqual(titleCandidates(info, threads, settings), ['ok']);
  // Without a start time nothing is taken by itself.
  assert.deepEqual(titleCandidates(info, threads, { enabled: true, since: null, done: {} }), []);
});

test('the catch-up: open sessions with 3 or more runs, never named by hand or retitled, whenever their 3rd run was', () => {
  const info = [row('old', { thirdRunAt: before, runs: 7 }), row('settled', { runs: 4 }), row('hand', { renamed: true }), row('young', { runs: 2, thirdRunAt: null })];
  const threads = [thread('old'), thread('settled', { section: 'settled', lane: 'done' }), thread('hand'), thread('young')];
  assert.deepEqual(titleCandidates(info, threads, { since: SINCE, done: {} }, { catchUp: true }), ['old']);
});

function harness({ info, threads, settings = { enabled: true, since: SINCE, done: {} }, ok = true, answer = (ids) => ({ done: ids, failed: [] }) }) {
  const board = { autoTitle: settings };
  const asked = [];
  const store = {
    board: () => board,
    setAutoTitle: ({ enabled }) => { board.autoTitle = { enabled, since: board.autoTitle?.since ?? '2030-01-12T00:00:00.000Z', done: board.autoTitle?.done ?? {} }; return board; },
    markAutoTitled: (ids) => { for (const id of ids) board.autoTitle.done[id] = after; return board; },
  };
  const actions = { status: () => ({ ok }), organize: async (ids, action) => { asked.push([action, ids]); return answer(ids); } };
  const titler = createAutoTitler({ t3: { titleInfo: () => info }, store, actions, threads: () => threads });
  return { titler, asked, board };
}

test('a tick asks T3 Code once (retitle), remembers it, and never asks twice', async () => {
  const { titler, asked, board } = harness({ info: [row('a'), row('b')], threads: [thread('a'), thread('b')] });
  await titler.tick();
  assert.deepEqual(asked, [['retitle', ['a', 'b']]]);
  assert.deepEqual(Object.keys(board.autoTitle.done).sort(), ['a', 'b']);
  await titler.tick();
  assert.equal(asked.length, 1);
});

test('switched off, T3 Code not reachable, or a first start: nothing is asked', async () => {
  let h = harness({ info: [row('a')], threads: [thread('a')], settings: { enabled: false, since: SINCE, done: {} } });
  await h.titler.tick();
  assert.equal(h.asked.length, 0);
  h = harness({ info: [row('a')], threads: [thread('a')], ok: false });
  await h.titler.tick();
  assert.equal(h.asked.length, 0);
  // A new board (nothing saved): off until switched on in Settings, so nothing is asked or written.
  h = harness({ info: [row('a', { thirdRunAt: before })], threads: [thread('a')], settings: null });
  await h.titler.tick();
  assert.equal(h.asked.length, 0);
  assert.equal(h.board.autoTitle ?? null, null);
});

test('a session T3 Code refused is not marked, so a later tick may try again', async () => {
  const { titler, board } = harness({ info: [row('a'), row('b')], threads: [thread('a'), thread('b')], answer: () => ({ done: ['a'], failed: ['b'] }) });
  await titler.tick();
  assert.deepEqual(Object.keys(board.autoTitle.done), ['a']);
});

test('the catch-up asks for the waiting open sessions and says how many are left', async () => {
  const info = [row('x', { thirdRunAt: before }), row('y', { thirdRunAt: before })];
  const { titler, asked } = harness({ info, threads: [thread('x'), thread('y')] });
  assert.equal(titler.waiting(), 2);
  assert.deepEqual(await titler.catchUp(), { asked: 2, done: 2, failed: 0, left: 0 });
  assert.deepEqual(asked, [['retitle', ['x', 'y']]]);
});
