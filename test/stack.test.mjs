// The Today stack in the page (public/lib/stack.js). Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { addTasks, linkTask, moveTask, newTaskId, removeTask, setTaskDone, stackPool, stackRows, taskThread } from '../public/lib/stack.js';
import { buildContext } from '../public/lib/threads.js';

const NOW = new Date(2026, 2, 10, 15, 0, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 3600000;

const thread = (id, extra = {}) => ({ id, title: `Session ${id}`, lane: 'idle', lastActivityAt: iso(NOW - HOUR), ...extra });

function context(stack, threads, hidden = []) {
  const board = { folders: [], stages: [], notes: [], stack, threads: Object.fromEntries(hidden.map((id) => [id, { hidden: true }])) };
  return { board, ctx: buildContext({ threads, projects: [], board }) };
}

const todo = (id, text, extra = {}) => ({ id, kind: 'todo', text, threadId: null, ticketId: null, createdAt: iso(NOW - HOUR), doneAt: null, ...extra });
const sess = (id, threadId, extra = {}) => ({ id, kind: 'thread', text: null, threadId, ticketId: null, createdAt: iso(NOW - HOUR), doneAt: null, ...extra });
const tick = (id, ticketId, extra = {}) => ({ id, kind: 'ticket', text: null, threadId: null, ticketId, createdAt: iso(NOW - HOUR), doneAt: null, ...extra });

test('new task ids look like the server expects', () => {
  assert.match(newTaskId(), /^k_[a-z0-9]{8}$/);
  assert.equal(newTaskId(() => 0), 'k_00000000');
});

test('rows: open ones in order with the first as "now", done today after, newest first; yesterday is marked', () => {
  const yesterday = new Date(NOW); yesterday.setDate(yesterday.getDate() - 1);
  const { board, ctx } = context([
    sess('k_a', 't1'),
    todo('k_b', 'Reply to the vendor', { createdAt: iso(yesterday.getTime()) }),
    tick('k_c', 'ABC-1'),
    todo('k_d', 'old one', { doneAt: iso(NOW - 30 * HOUR) }),
    todo('k_e', 'done early', { doneAt: iso(NOW - 3 * HOUR) }),
    todo('k_f', 'done late', { doneAt: iso(NOW - HOUR) }),
  ], [thread('t1')]);
  const rows = stackRows(board, ctx, { tickets: new Map([['ABC-1', { id: 'ABC-1', title: 'Fix the login' }]]), now: NOW });
  assert.deepEqual(rows.open.map((row) => [row.item.id, row.title, Boolean(row.now), row.fromYesterday]), [
    ['k_a', 'Session t1', true, false], ['k_b', 'Reply to the vendor', false, true], ['k_c', 'ABC-1 Fix the login', false, false],
  ]);
  assert.deepEqual(rows.done.map((row) => row.item.id), ['k_f', 'k_e']);
  assert.equal(stackRows({ stack: [] }, ctx, { now: NOW }).open.length, 0);
});

test('a ticket finds its session by the branch, an open one first; a tie by hand wins', () => {
  const { ctx } = context([], [
    thread('old', { tickets: [{ id: 'ABC-1' }], lastActivityAt: iso(NOW - 5 * HOUR) }),
    thread('new', { tickets: [{ id: 'ABC-1' }], lastActivityAt: iso(NOW - HOUR) }),
    thread('settled', { tickets: [{ id: 'ABC-1' }], lastActivityAt: iso(NOW), section: 'settled' }),
    thread('mine'),
  ]);
  assert.equal(taskThread(tick('k', 'ABC-1'), ctx).id, 'new');
  assert.equal(taskThread(tick('k', 'ABC-1', { threadId: 'mine' }), ctx).id, 'mine');
  assert.equal(taskThread(tick('k', 'XYZ-9'), ctx), null);
  assert.equal(taskThread(todo('k', 'x'), ctx), null);
  assert.equal(taskThread(sess('k', 'gone'), ctx), null);
});

test('the pool: my tickets and open sessions not on the stack (ticked-off ones count as off it)', () => {
  const { board, ctx } = context([tick('k_1', 'ABC-1'), sess('k_2', 't1'), sess('k_3', 't2', { doneAt: iso(NOW) })], [
    thread('t1'), thread('t2'), thread('t3', { lastActivityAt: iso(NOW) }), thread('t4', { section: 'settled' }), thread('t5'),
    thread('t6', { tickets: [{ id: 'ABC-1' }] }),
  ], ['t5']);
  const pool = stackPool(board, ctx, [{ id: 'ABC-1' }, { id: 'ABC-2' }, null]);
  assert.deepEqual(pool.tickets.map((ticket) => ticket.id), ['ABC-2']);
  // t1 is on the stack; t6 is ABC-1's session, so on it too; t4 is settled, t5 hidden.
  assert.deepEqual(pool.threads.map((t) => t.id), ['t3', 't2']);
});

test('adding: at the end of the open ones or before a task; the same session or ticket twice is skipped', () => {
  const stack = [sess('k_1', 't1'), todo('k_2', 'two'), todo('k_9', 'done', { doneAt: iso(NOW) })];
  const ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(addTasks(stack, [todo('k_n', 'new')])), ['k_1', 'k_2', 'k_n', 'k_9']);
  assert.deepEqual(ids(addTasks(stack, [todo('k_n', 'new')], 'k_1')), ['k_n', 'k_1', 'k_2', 'k_9']);
  assert.deepEqual(ids(addTasks(stack, [sess('k_x', 't1'), sess('k_y', 't2')])), ['k_1', 'k_2', 'k_y', 'k_9']);
  assert.deepEqual(ids(addTasks([tick('k_t', 'ABC-1')], [tick('k_u', 'ABC-1')])), ['k_t']);
  // What the server keeps: no createdAt from the page.
  assert.equal('createdAt' in addTasks(stack, [])[0], false);
});

test('moving, ticking off and back, removing, tying to a session', () => {
  const stack = [todo('k_1', 'one'), todo('k_2', 'two'), todo('k_3', 'three')];
  const ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(moveTask(stack, 'k_3', 'k_1')), ['k_3', 'k_1', 'k_2']);
  assert.deepEqual(ids(moveTask(stack, 'k_1', null)), ['k_2', 'k_3', 'k_1']);
  assert.deepEqual(ids(moveTask(stack, 'k_1', 'k_1')), ['k_1', 'k_2', 'k_3']);
  assert.deepEqual(ids(moveTask(stack, 'nope', 'k_1')), ['k_1', 'k_2', 'k_3']);
  const done = setTaskDone(stack, 'k_1', iso(NOW));
  assert.deepEqual(done.map((item) => [item.id, Boolean(item.doneAt)]), [['k_2', false], ['k_3', false], ['k_1', true]]);
  // Moving to the end keeps it above the done ones.
  assert.deepEqual(ids(moveTask(done, 'k_2', null)), ['k_3', 'k_2', 'k_1']);
  const back = setTaskDone(done, 'k_1', null);
  assert.deepEqual(back.map((item) => [item.id, Boolean(item.doneAt)]), [['k_2', false], ['k_3', false], ['k_1', false]]);
  assert.deepEqual(ids(removeTask(stack, 'k_2')), ['k_1', 'k_3']);
  assert.equal(linkTask(stack, 'k_2', 't7')[1].threadId, 't7');
  assert.equal(linkTask([sess('k_s', 't1')], 'k_s', 't9')[0].threadId, 't1', 'a session task stays its session');
});

test('a to-do can be renamed; sessions and tickets keep theirs; an empty name changes nothing', async () => {
  const { setTaskText } = await import('../public/lib/stack.js');
  const stack = [todo('k_1', 'old words'), sess('k_2', 't1'), tick('k_3', 'ABC-1')];
  assert.equal(setTaskText(stack, 'k_1', '  new   words ')[0].text, 'new words');
  assert.equal(setTaskText(stack, 'k_2', 'x')[1].text, null);
  assert.equal(setTaskText(stack, 'k_3', 'x')[2].text, null);
  assert.equal(setTaskText(stack, 'k_1', '   ')[0].text, 'old words');
  assert.equal(setTaskText(stack, 'k_1', 'y'.repeat(400))[0].text.length, 300);
});

test('tickets with the same start of title fold into one entry; others stay single; search matches every word', async () => {
  const { foldTickets, poolMatches } = await import('../public/lib/stack.js');
  const t = (id, title) => ({ id, title });
  const tickets = [t('A-1', 'Fix login'), t('E-2', 'Investigate sample investigation 2'), t('E-3', 'Investigate sample investigation 3'), t('B-4', 'Investigate payment retry'), t('E-5', 'Investigate sample investigation 5'), t('C-6', 'Admin face slots'), t('C-7', 'admin face slots again')];
  const folds = foldTickets(tickets);
  assert.deepEqual(folds.map((fold) => [fold.key, fold.tickets.map((x) => x.id)]), [
    ['A-1', ['A-1']], ['investigate sample investigation', ['E-2', 'E-3', 'E-5']], ['B-4', ['B-4']], ['C-6', ['C-6']], ['C-7', ['C-7']],
  ]);
  assert.equal(folds[1].title, 'Investigate sample investigation');
  assert.equal(foldTickets(tickets, { min: 2 }).find((fold) => fold.tickets.length === 2)?.key, 'admin face slots');
  assert.deepEqual(foldTickets([]), []);
  assert.equal(poolMatches('ABC-123 Admin: give trial accounts more seats', 'admin abc-1'), true);
  assert.equal(poolMatches('ABC-123 Admin', 'billing'), false);
  assert.equal(poolMatches('anything', ''), true);
});

// ---------- subtasks ----------

import { indentTask, outdentTask, stackTree, stepTask } from '../public/lib/stack.js';

const sub = (id, text, parentId, extra = {}) => todo(id, text, { parentId, ...extra });
const shape = (stack) => stack.map((item) => `${item.id}${item.parentId ? `<${item.parentId}` : ''}${item.doneAt ? '✓' : ''}`).join(' ');

test('rows: subtasks sit under their task, any depth; "now" is the first open task with nothing open under it', () => {
  const { board, ctx } = context([
    todo('k_a', 'Plan'), sub('k_b', 'Step one', 'k_a'), sub('k_c', 'Step one, part', 'k_b'), sub('k_d', 'Step two', 'k_a', { doneAt: iso(NOW - HOUR) }),
    todo('k_e', 'Other'),
  ], []);
  const rows = stackRows(board, ctx, { now: NOW });
  assert.deepEqual(rows.open.map((row) => [row.item.id, row.depth, row.open, Boolean(row.now)]), [
    ['k_a', 0, true, false], ['k_b', 1, true, false], ['k_c', 2, true, true], ['k_d', 1, false, false], ['k_e', 0, true, false],
  ]);
  assert.deepEqual([rows.open[0].kids, rows.open[0].kidsDone], [2, 1]);
  assert.equal(rows.openCount, 4);
  const folded = stackRows(board, ctx, { now: NOW, folded: new Set(['k_a']) });
  assert.deepEqual(folded.open.map((row) => row.item.id), ['k_a', 'k_e'], 'a folded task hides its subtasks');
  assert.equal(folded.open[0].folded, true);
  assert.equal(folded.openCount, 4, 'hidden ones still count');
});

test('rows: a parent that is gone or a loop does not lose the task', () => {
  const { board, ctx } = context([sub('k_a', 'orphan', 'k_gone'), sub('k_b', 'self', 'k_b')], []);
  assert.deepEqual(stackRows(board, ctx, { now: NOW }).open.map((row) => [row.item.id, row.depth]), [['k_a', 0], ['k_b', 0]]);
  assert.deepEqual(stackTree([sub('k_b', 'self', 'k_b')]).roots.map((item) => item.id), ['k_b']);
});

test('adding a subtask puts it last under its task; adding before a subtask makes a sibling', () => {
  let stack = [todo('k_a', 'Plan'), sub('k_b', 'Step one', 'k_a'), todo('k_c', 'Other')];
  stack = addTasks(stack, [todo('k_n', 'Step two')], null, { parentId: 'k_a' });
  assert.equal(shape(stack), 'k_a k_b<k_a k_n<k_a k_c');
  stack = addTasks(stack, [todo('k_m', 'Step zero')], 'k_b');
  assert.equal(shape(stack), 'k_a k_m<k_a k_b<k_a k_n<k_a k_c');
});

test('Tab and Shift+Tab: under the sibling above, and back out after the parent', () => {
  let stack = [todo('k_a', 'A'), todo('k_b', 'B'), sub('k_x', 'B kid', 'k_b'), todo('k_c', 'C')];
  stack = indentTask(stack, 'k_b');
  assert.equal(shape(stack), 'k_a k_b<k_a k_x<k_b k_c', 'its own subtasks come along');
  assert.equal(shape(indentTask(stack, 'k_a')), shape(stack), 'nothing above: no change');
  stack = outdentTask(stack, 'k_b');
  assert.equal(shape(stack), 'k_a k_b k_x<k_b k_c');
  assert.equal(shape(outdentTask(stack, 'k_a')), shape(stack), 'already top level');
});

test('moving and stepping take the subtasks along and stay among siblings', () => {
  let stack = [todo('k_a', 'A'), sub('k_x', 'A kid', 'k_a'), todo('k_b', 'B'), todo('k_c', 'C')];
  stack = moveTask(stack, 'k_a', 'k_c');
  assert.equal(shape(stack), 'k_b k_a k_x<k_a k_c');
  assert.equal(shape(moveTask(stack, 'k_a', 'k_x')), shape(stack), 'not into its own subtree');
  stack = stepTask(stack, 'k_a', -1);
  assert.equal(shape(stack), 'k_a k_x<k_a k_b k_c');
  stack = stepTask(stack, 'k_a', 1);
  assert.equal(shape(stack), 'k_b k_a k_x<k_a k_c');
  const kids = [todo('k_p', 'P'), sub('k_1', '1', 'k_p'), sub('k_2', '2', 'k_p'), todo('k_q', 'Q')];
  assert.equal(shape(stepTask(kids, 'k_2', -1)), 'k_p k_2<k_p k_1<k_p k_q');
  assert.equal(shape(stepTask(kids, 'k_2', 1)), shape(kids), 'the last subtask stays under its parent');
});

test('ticking a task ticks its open subtasks; unticking a subtask reopens the tasks above it', () => {
  const at = iso(NOW);
  let stack = [todo('k_a', 'A'), sub('k_b', 'B', 'k_a'), sub('k_c', 'C', 'k_b'), todo('k_d', 'D')];
  stack = setTaskDone(stack, 'k_a', at);
  assert.equal(shape(stack), 'k_d k_a✓ k_b<k_a✓ k_c<k_b✓', 'a top-level one moves after the open ones, with its subtasks');
  stack = setTaskDone(stack, 'k_c', null);
  assert.equal(shape(stack), 'k_d k_a k_b<k_a k_c<k_b', 'back on: the whole branch is open again, at the end of the open ones');
  const inPlace = setTaskDone(stack, 'k_b', at);
  assert.equal(shape(inPlace), 'k_d k_a k_b<k_a✓ k_c<k_b✓', 'a subtask stays where it is');
});

test('taking a task off moves its subtasks up a level', () => {
  const stack = [todo('k_a', 'A'), sub('k_b', 'B', 'k_a'), sub('k_c', 'C', 'k_b')];
  assert.equal(shape(removeTask(stack, 'k_b')), 'k_a k_c<k_a');
  assert.equal(shape(removeTask(stack, 'k_a')), 'k_b k_c<k_b');
});

import { nestTask } from '../public/lib/stack.js';

test('a drop onto a task makes it the last subtask, with its own subtasks; never into its own subtree', () => {
  const stack = [todo('k_a', 'A'), sub('k_x', 'A kid', 'k_a'), todo('k_b', 'B'), sub('k_y', 'B kid', 'k_b')];
  assert.equal(shape(nestTask(stack, 'k_b', 'k_a')), 'k_a k_x<k_a k_b<k_a k_y<k_b');
  assert.equal(shape(nestTask(stack, 'k_a', 'k_x')), shape(stack), 'not under its own subtask');
  assert.equal(shape(nestTask(stack, 'k_a', 'k_gone')), shape(stack));
  assert.equal(shape(nestTask(stack, 'k_y', 'k_a')), 'k_a k_x<k_a k_y<k_a k_b');
});

test('rows know the tasks above them, nearest first', () => {
  const { board, ctx } = context([todo('k_a', 'A'), sub('k_b', 'B', 'k_a'), sub('k_c', 'C', 'k_b')], []);
  assert.deepEqual(stackRows(board, ctx, { now: NOW }).open.map((row) => row.above), [[], ['k_a'], ['k_b', 'k_a']]);
});
