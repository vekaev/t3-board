// Tests for the page's pure logic (public/lib). No DOM, no server, invented data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { refusalText } from '../public/lib/refusal.js';
import { agoLabel, clockLabel, formatCount, formatDuration, timeLabel } from '../public/lib/time.js';
import {
  buildFolderTree, canCreateIn, canMoveFolder, cleanFolderName, descendantIds, effectiveFolderId,
  flattenTree, folderPathLabel, nearestLiveFolderId, normalizeBoard, topLevelFolderId,
} from '../public/lib/folders.js';
import {
  INBOX, NO_FOLDER, boardColumns, buildContext, canOpenHere, cleanTicketId, elsewhereMarks, livesOn, dropStageOrder, filterThreads,
  folderCounts, forkFamilies, matchesQuery, nestForks, prTone, prWords, projectBreakdown,
  projectCounts, reasonLine, settledToggleApplies, sortThreads, stageSortKey, statusLabel,
  ticketTone, topStageOrder, viewCounts,
} from '../public/lib/threads.js';
import { pruneIds, rangeBetween, stepColumn, stepId, toggleId } from '../public/lib/selection.js';
import { buildHash, parseHash } from '../public/lib/hash.js';
import { applyMutation, applyMutations, newFolderIds, notesFor } from '../public/lib/optimistic.js';
import { parseInline, parseMarkdown, safeHref } from '../public/lib/markdown.js';
import { backoffMs, createStore, mergeTimeline, toolSummary } from '../public/lib/store.js';

const NOW = Date.parse('2026-03-10T12:00:00.000Z');
const ago = (minutes) => new Date(NOW - minutes * 60000).toISOString();

function thread(id, extra = {}) {
  return {
    id, projectId: 'p1', title: `Session ${id}`, createdAt: ago(5000), updatedAt: ago(10), lastActivityAt: ago(10),
    status: 'ready', section: 'active', lane: 'idle', unread: false, stuck: null, needsMe: null,
    parentThreadId: null, rootThreadId: id, isFork: false, prs: [], tickets: [], ...extra,
  };
}

function folder(id, parentId = null, extra = {}) {
  return { id, parentId, name: `Folder ${id}`, color: null, order: 0, createdAt: ago(9000), deletedAt: null, ...extra };
}

function sampleBoard() {
  return {
    version: 1,
    folders: [
      folder('a', null, { name: 'Alpha', order: 1 }),
      folder('b', 'a', { name: 'Beta' }),
      folder('c', 'b', { name: 'Gamma' }),
      folder('d', null, { name: 'Delta', order: 0 }),
      folder('gone', 'a', { name: 'Removed', deletedAt: ago(5) }),
      folder('under-gone', 'gone', { name: 'Orphan' }),
    ],
    stages: [{ id: 'next', name: 'Next' }, { id: 'doing', name: 'Doing' }],
    threads: {
      t1: { folderId: 'a' },
      t2: { folderId: 'c', stage: 'doing', stageOrder: 5 },
      t3: { folderId: 'gone', hidden: false },
      t4: { hidden: true },
      t6: { stage: 'doing', stageOrder: 1 },
      t7: { stage: 'removed-stage' },
    },
    notes: [
      { id: 'n1', threadId: 't1', text: 'first', done: false, createdAt: ago(60), deletedAt: null },
      { id: 'n2', threadId: 't1', text: 'second', done: true, createdAt: ago(30), deletedAt: null },
      { id: 'n3', threadId: 't1', text: '', done: false, createdAt: ago(20), deletedAt: ago(10) },
    ],
  };
}

function sampleThreads() {
  return [
    thread('t1', { lane: 'needs-me', status: 'input', needsMe: { reason: 'asked you a question', question: 'Blue or green?' }, lastActivityAt: ago(3) }),
    thread('t2', { lane: 'stuck', status: 'failed', stuck: { reason: 'last run failed' }, lastActivityAt: ago(50), projectId: 'p2' }),
    thread('t3', { lane: 'working', status: 'working', lastActivityAt: ago(1) }),
    thread('t4', { lane: 'idle', lastActivityAt: ago(500) }),
    thread('t5', { lane: 'done', section: 'settled', lastActivityAt: ago(9000) }),
    thread('t6', { lane: 'review', lastActivityAt: ago(200), prs: [{ number: 12, state: 'open' }], title: 'Tidy the importer', branch: 'fix/web-12-importer' }),
    thread('t7', { lane: 'idle', lastActivityAt: ago(20), tickets: [{ id: 'WEB-7', stateType: 'started' }] }),
    thread('f1', { lane: 'idle', isFork: true, parentThreadId: 't1', rootThreadId: 't1', lastActivityAt: ago(2) }),
    thread('f2', { lane: 'idle', isFork: true, parentThreadId: 'f1', rootThreadId: 't1', lastActivityAt: ago(400) }),
  ];
}

function sampleContext(board = sampleBoard(), threads = sampleThreads()) {
  return buildContext({ threads, board, projects: [{ id: 'p1', title: 'harbor-api' }, { id: 'p2', title: 'lantern-web' }] });
}

// ---------- time ----------

test('timeLabel gives short relative labels', () => {
  assert.equal(timeLabel(ago(0.5), NOW), 'now');
  assert.equal(timeLabel(ago(7), NOW), '7m');
  assert.equal(timeLabel(ago(59.9), NOW), '59m');
  assert.equal(timeLabel(ago(3 * 60), NOW), '3h');
  assert.equal(timeLabel(ago(5 * 24 * 60), NOW), '5d');
  assert.equal(timeLabel(ago(90 * 24 * 60), NOW), '3mo');
  assert.equal(timeLabel(ago(800 * 24 * 60), NOW), '2y');
});

test('timeLabel copes with missing, bad and future times', () => {
  assert.equal(timeLabel(null, NOW), '');
  assert.equal(timeLabel('not a date', NOW), '');
  assert.equal(timeLabel(new Date(NOW + 60000).toISOString(), NOW), 'now');
});

test('agoLabel counts seconds for the live dot', () => {
  assert.equal(agoLabel(NOW - 500, NOW), 'just now');
  assert.equal(agoLabel(NOW - 3000, NOW), '3s ago');
  assert.equal(agoLabel(NOW - 125000, NOW), '2m ago');
  assert.equal(agoLabel(null, NOW), '');
});

test('formatCount shortens token counts', () => {
  assert.equal(formatCount(950), '950');
  assert.equal(formatCount(1500), '1.5k');
  assert.equal(formatCount(294000), '294k');
  assert.equal(formatCount(42100000), '42.1M');
  assert.equal(formatCount(3000000), '3M');
  assert.equal(formatCount(1250000000), '1.3B');
  assert.equal(formatCount(undefined), '0');
});

test('formatDuration reads as hours and minutes', () => {
  assert.equal(formatDuration(45), '45s');
  assert.equal(formatDuration(600), '10m');
  assert.equal(formatDuration(3902), '1h 5m');
  assert.equal(formatDuration(7200), '2h');
  assert.equal(formatDuration(200000), '2d 7h');
  assert.equal(formatDuration(null), '0s');
});

// ---------- folders ----------

test('folder tree nests live folders and sorts siblings by order then name', () => {
  const tree = buildFolderTree(sampleBoard());
  assert.deepEqual(tree.roots.map((node) => node.id), ['d', 'a']);
  const alpha = tree.byId.get('a');
  assert.deepEqual(alpha.children.map((node) => node.id), ['b', 'under-gone']);
  assert.equal(tree.byId.get('c').depth, 3);
  assert.equal(folderPathLabel('c', tree), 'Alpha / Beta / Gamma');
  assert.equal(topLevelFolderId('c', tree), 'a');
  assert.deepEqual(flattenTree(tree).map((node) => node.id), ['d', 'a', 'b', 'c', 'under-gone']);
});

test('a deleted folder is skipped: its subfolders show one level up', () => {
  const tree = buildFolderTree(sampleBoard());
  assert.equal(tree.byId.has('gone'), false);
  assert.equal(tree.byId.get('under-gone').parentId, 'a');
  assert.equal(nearestLiveFolderId('gone', tree.all), 'a');
  assert.equal(nearestLiveFolderId('missing', tree.all), null);
  assert.equal(nearestLiveFolderId(null, tree.all), null);
});

test('a loop of folders is shown at the root instead of hanging', () => {
  const board = { folders: [folder('x', 'y'), folder('y', 'x'), folder('z', 'x')] };
  const tree = buildFolderTree(board);
  assert.deepEqual(tree.roots.map((node) => node.id).sort(), ['x', 'y']);
  assert.equal(tree.byId.get('z').parentId, 'x');
  const deletedLoop = { folders: [folder('x', 'y', { deletedAt: ago(1) }), folder('y', 'x', { deletedAt: ago(1) })] };
  assert.equal(nearestLiveFolderId('x', buildFolderTree(deletedLoop).all), null);
});

test('descendantIds covers the folder and everything below it', () => {
  const tree = buildFolderTree(sampleBoard());
  assert.deepEqual([...descendantIds('a', tree)].sort(), ['a', 'b', 'c', 'under-gone']);
  assert.deepEqual([...descendantIds('nope', tree)], []);
});

test('effective folder: own folder, nearest live ancestor, and forks follow their root', () => {
  const ctx = sampleContext();
  assert.equal(ctx.folderOf.get('t1'), 'a');
  assert.equal(ctx.folderOf.get('t2'), 'c');
  assert.equal(ctx.folderOf.get('t3'), 'a', 'folder was deleted, so the thread shows in its parent');
  assert.equal(ctx.folderOf.get('t4'), null);
  assert.equal(ctx.folderOf.get('f1'), 'a', 'fork with no folder shows in the root thread folder');
  assert.equal(ctx.folderOf.get('f2'), 'a', 'a fork of a fork still follows the root');
});

test('a fork with its own folder keeps it, and a fork of an unlisted root uses its listed ancestor', () => {
  const board = sampleBoard();
  board.threads.f1 = { folderId: 'd' };
  const ctx = sampleContext(board);
  assert.equal(ctx.folderOf.get('f1'), 'd');
  assert.equal(ctx.folderOf.get('f2'), 'a', 'follows the root, not the fork in between');

  const threads = [thread('p', { parentThreadId: null }), thread('k', { isFork: true, parentThreadId: 'p', rootThreadId: 'unlisted' })];
  const tree = buildFolderTree({ folders: [folder('a')] });
  const byId = new Map(threads.map((t) => [t.id, t]));
  const found = effectiveFolderId(threads[1], { board: { threads: { p: { folderId: 'a' } } }, tree, threadsById: byId });
  assert.equal(found, 'a');
});

test('folder moves refuse loops and too much depth', () => {
  const tree = buildFolderTree(sampleBoard());
  assert.equal(canMoveFolder(tree, 'a', 'c').ok, false);
  assert.equal(canMoveFolder(tree, 'a', 'a').ok, false);
  assert.equal(canMoveFolder(tree, 'd', 'c').ok, true);
  assert.equal(canMoveFolder(tree, 'c', null).ok, true);
  assert.equal(canMoveFolder(tree, 'missing', null).ok, false);

  const deep = { folders: ['1', '2', '3', '4', '5', '6'].map((id, i, all) => folder(id, i ? all[i - 1] : null)).concat(folder('loose')) };
  const deepTree = buildFolderTree(deep);
  assert.equal(canMoveFolder(deepTree, 'loose', '5').ok, true);
  assert.equal(canMoveFolder(deepTree, 'loose', '6').ok, false);
  assert.equal(canCreateIn(deepTree, '6'), false);
  assert.equal(canCreateIn(deepTree, '5'), true);
  assert.equal(canCreateIn(deepTree, null), true);
});

test('folder names are trimmed and limited to 64 characters', () => {
  assert.equal(cleanFolderName('  Client   work '), 'Client work');
  assert.equal(cleanFolderName('   '), null);
  assert.equal(cleanFolderName('x'.repeat(65)), null);
});

test('normalizeBoard fills in missing parts', () => {
  assert.deepEqual(normalizeBoard(null), { version: 1, folders: [], stages: [], threads: {}, notes: [], stack: [], prompts: null });
});

// ---------- views, counts, search ----------

test('smart views split sessions into open, lanes, unsorted, settled and hidden', () => {
  const ctx = sampleContext();
  const ids = (id, extra) => filterThreads(ctx.threads, { view: { type: 'smart', id }, ...extra }, ctx).map((t) => t.id);
  assert.deepEqual(ids('open'), ['t1', 't2', 't3', 't6', 't7', 'f1', 'f2']);
  assert.deepEqual(ids('needs-me'), ['t1']);
  assert.deepEqual(ids('stuck'), ['t2']);
  assert.deepEqual(ids('working'), ['t3']);
  assert.deepEqual(ids('review'), ['t6']);
  assert.deepEqual(ids('unsorted'), ['t6', 't7']);
  assert.deepEqual(ids('settled'), ['t5']);
  assert.deepEqual(ids('hidden'), ['t4']);
  assert.deepEqual(ids('open', { showSettled: true }), ['t1', 't2', 't3', 't5', 't6', 't7', 'f1', 'f2']);
});

test('a folder view includes its subfolders; a project view filters by project', () => {
  const ctx = sampleContext();
  const inA = filterThreads(ctx.threads, { view: { type: 'folder', id: 'a' } }, ctx).map((t) => t.id);
  assert.deepEqual(inA, ['t1', 't2', 't3', 'f1', 'f2']);
  const inB = filterThreads(ctx.threads, { view: { type: 'folder', id: 'b' } }, ctx).map((t) => t.id);
  assert.deepEqual(inB, ['t2']);
  const p2 = filterThreads(ctx.threads, { view: { type: 'project', id: 'p2' } }, ctx).map((t) => t.id);
  assert.deepEqual(p2, ['t2']);
  const chips = filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' }, projectIds: ['p2'] }, ctx).map((t) => t.id);
  assert.deepEqual(chips, ['t2']);
});

test('the Settled switch only applies where settled sessions could show', () => {
  assert.equal(settledToggleApplies({ type: 'smart', id: 'open' }), true);
  assert.equal(settledToggleApplies({ type: 'folder', id: 'a' }), true);
  assert.equal(settledToggleApplies({ type: 'smart', id: 'stuck' }), false);
  assert.equal(settledToggleApplies({ type: 'smart', id: 'settled' }), false);
});

test('view counts match the views', () => {
  const counts = viewCounts(sampleContext());
  assert.deepEqual(counts, { today: 0, open: 7, 'needs-me': 1, stuck: 1, working: 1, review: 1, reminders: 0, urgent: 0, priority: 0, claude: 0, unsorted: 2, settled: 1, hidden: 1 });
});

test('the Claude Code view lists open Claude Code sessions; t3Owned tells them apart', () => {
  const threads = [
    ...sampleThreads(),
    thread('c1', { source: 'claude', lane: 'needs-me' }),
    thread('c2', { source: 'claude', lane: 'done', section: 'settled' }),
  ];
  const ctx = sampleContext(sampleBoard(), threads);
  const counts = viewCounts(ctx);
  assert.equal(counts.claude, 1);
  assert.equal(counts['needs-me'], 2, 'a Claude Code session counts in Needs me like any other');
  assert.deepEqual(filterThreads(ctx.threads, { view: { type: 'smart', id: 'claude' } }, ctx).map((item) => item.id), ['c1']);
  assert.deepEqual(filterThreads(ctx.threads, { view: { type: 'smart', id: 'claude' }, showSettled: true }, ctx).map((item) => item.id), ['c1', 'c2']);
  assert.equal(t3Owned(ctx.threadsById.get('c1')), false);
  assert.equal(t3Owned(ctx.threadsById.get('t1')), true);
  assert.equal(settledToggleApplies({ type: 'smart', id: 'claude' }), true);
});

test('project and folder counts only count open sessions', () => {
  const ctx = sampleContext();
  const perProject = projectCounts(ctx.threads, ctx);
  assert.equal(perProject.get('p1'), 6);
  assert.equal(perProject.get('p2'), 1);
  const perFolder = folderCounts(ctx);
  assert.deepEqual(perFolder.get('a'), { count: 5, attention: true });
  assert.deepEqual(perFolder.get('b'), { count: 1, attention: true });
  assert.deepEqual(perFolder.get('d'), { count: 0, attention: false });
  const breakdown = projectBreakdown(ctx.threads, ctx);
  assert.deepEqual(breakdown.map((row) => [row.project.title, row.count]), [['harbor-api', 8], ['lantern-web', 1]]);
});

test('search matches every word across title, project, branch, tickets, PR numbers and folder', () => {
  const ctx = sampleContext();
  const byId = (id) => ctx.threadsById.get(id);
  assert.equal(matchesQuery(byId('t6'), 'IMPORTER tidy', ctx), true);
  assert.equal(matchesQuery(byId('t6'), '#12', ctx), true);
  assert.equal(matchesQuery(byId('t6'), 'web-12', ctx), true, 'branch name');
  assert.equal(matchesQuery(byId('t7'), 'web-7', ctx), true, 'ticket id');
  assert.equal(matchesQuery(byId('t2'), 'lantern', ctx), true, 'project title');
  assert.equal(matchesQuery(byId('t2'), 'gamma', ctx), true, 'folder path');
  assert.equal(matchesQuery(byId('t2'), 'gamma nothing', ctx), false);
  assert.equal(matchesQuery(byId('t2'), '   ', ctx), true);
});

// ---------- sorting and forks ----------

test('sort orders', () => {
  const ctx = sampleContext();
  const open = filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx);
  assert.deepEqual(sortThreads(open, 'activity').map((t) => t.id), ['t3', 'f1', 't1', 't7', 't2', 't6', 'f2']);
  assert.deepEqual(sortThreads(open, 'status').map((t) => t.id), ['t1', 't2', 't3', 't6', 'f1', 't7', 'f2']);
  assert.deepEqual(sortThreads(open, 'title').slice(0, 2).map((t) => t.id), ['f1', 'f2']);
  const created = [thread('old', { createdAt: ago(900) }), thread('new', { createdAt: ago(1) })];
  assert.deepEqual(sortThreads(created, 'created').map((t) => t.id), ['new', 'old']);
  assert.deepEqual(open.map((t) => t.id), ['t1', 't2', 't3', 't6', 't7', 'f1', 'f2'], 'input is not changed');
});

test('forks are placed under their source when both are visible', () => {
  const ctx = sampleContext();
  const open = sortThreads(filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx), 'activity');
  const rows = nestForks(open, ctx).map((row) => `${row.thread.id}:${row.depth}`);
  assert.deepEqual(rows, ['t3:0', 't1:0', 'f1:1', 'f2:2', 't7:0', 't2:0', 't6:0']);
});

test('a fork whose direct parent is filtered out hangs under the nearest visible ancestor', () => {
  const ctx = sampleContext();
  const some = ['t1', 'f2', 't2'].map((id) => ctx.threadsById.get(id));
  assert.deepEqual(nestForks(some, ctx).map((row) => `${row.thread.id}:${row.depth}`), ['t1:0', 'f2:1', 't2:0']);
  const alone = [ctx.threadsById.get('f2')];
  assert.deepEqual(nestForks(alone, ctx).map((row) => row.depth), [0]);
});

test('threads that point at each other are still listed', () => {
  const loop = [thread('a', { parentThreadId: 'b' }), thread('b', { parentThreadId: 'a' })];
  const ctx = buildContext({ threads: loop, board: null, projects: [] });
  assert.equal(nestForks(loop, ctx).length, 2);
});

test('fork families group listed threads by root', () => {
  const families = forkFamilies(sampleContext());
  assert.deepEqual([...families.keys()], ['t1']);
  assert.deepEqual(families.get('t1').map((t) => t.id), ['t1', 'f1', 'f2']);
});

// ---------- board ----------

test('board by status uses the automatic lanes in order and cannot take drops', () => {
  const ctx = sampleContext();
  const columns = boardColumns(ctx.threads, 'status', ctx);
  assert.deepEqual(columns.map((c) => c.title), ['Needs me', 'Stuck', 'Working', 'In review', 'Idle', 'Done']);
  assert.equal(columns.every((c) => c.automatic && !c.canDrop), true);
  assert.deepEqual(columns[4].threads.map((t) => t.id), ['t4', 't7', 'f1', 'f2']);
  const odd = boardColumns([thread('q', { lane: 'something-new' })], 'status', ctx);
  assert.deepEqual(odd[4].threads.map((t) => t.id), ['q'], 'an unknown lane lands in Idle');
});

test('board by my stages starts with Inbox and orders cards by stageOrder', () => {
  const ctx = sampleContext();
  const columns = boardColumns(ctx.threads, 'stages', ctx);
  assert.deepEqual(columns.map((c) => c.id), [INBOX, 'next', 'doing']);
  assert.equal(columns[0].fixed, true);
  assert.deepEqual(columns[2].threads.map((t) => t.id), ['t6', 't2']);
  assert.equal(columns[0].threads.some((t) => t.id === 't7'), true, 'a stage that no longer exists means Inbox');
  assert.deepEqual(columns[0].threads.slice(0, 2).map((t) => t.id), ['t3', 'f1'], 'cards without an order go by recent activity');
});

test('board by folder has one column per top-level folder plus "No folder"', () => {
  const ctx = sampleContext();
  const columns = boardColumns(ctx.threads, 'folder', ctx);
  assert.deepEqual(columns.map((c) => c.id), [NO_FOLDER, 'd', 'a']);
  assert.deepEqual(columns[2].threads.map((t) => t.id), ['t1', 't2', 't3', 'f1', 'f2']);
  assert.equal(columns[0].target, null);
});

test('board by project is read-only', () => {
  const ctx = sampleContext();
  const columns = boardColumns(ctx.threads, 'project', ctx);
  assert.deepEqual(columns.map((c) => c.title), ['harbor-api', 'lantern-web']);
  assert.equal(columns.some((c) => c.canDrop), false);
});

test('a drop lands between its neighbours with one number', () => {
  const ctx = sampleContext();
  const doing = boardColumns(ctx.threads, 'stages', ctx)[2].threads;
  assert.equal(dropStageOrder(doing, ['t7'], 't2', ctx, NOW), 3, 'between 1 and 5');
  assert.equal(dropStageOrder(doing, ['t7'], 't6', ctx, NOW), 0, 'before the first');
  assert.equal(dropStageOrder(doing, ['t7'], null, ctx, NOW), 6, 'after the last');
  assert.equal(dropStageOrder(doing, ['t6'], null, ctx, NOW), 6, 'moving a card down inside its own column');
  assert.equal(dropStageOrder([], ['t7'], null, ctx, NOW), -NOW / 60000);
});

test('unordered cards share the number line, so a drop between them needs one write', () => {
  const ctx = sampleContext();
  const inbox = boardColumns(ctx.threads, 'stages', ctx)[0].threads;
  const [first, second] = inbox;
  const order = dropStageOrder(inbox, ['t2'], second.id, ctx, NOW);
  assert.ok(order > stageSortKey(first, ctx) && order < stageSortKey(second, ctx));
  assert.ok(Math.abs(order) < 1e9, 'fits the store limit for numbers');
  assert.equal(topStageOrder('doing', ['t7'], ctx, NOW), 0);
  assert.equal(topStageOrder('next', ['t7'], ctx, NOW), -NOW / 60000);
});

// ---------- labels ----------

test('status label and reason line', () => {
  const ctx = sampleContext();
  const label = (id) => statusLabel(ctx.threadsById.get(id));
  assert.equal(label('t1'), 'Question');
  assert.equal(label('t2'), 'Failed');
  assert.equal(label('t3'), 'Working');
  assert.equal(label('t5'), 'Settled');
  assert.equal(label('t6'), 'In review');
  assert.equal(statusLabel(thread('x', { status: 'ready', unread: true })), 'Finished');
  assert.equal(statusLabel(thread('x', { status: 'idle' })), 'Idle');
  assert.equal(statusLabel(thread('x', { lane: 'stuck', status: 'ready' })), 'Stuck');
  assert.equal(statusLabel(thread('x', { lane: 'working', status: 'waiting' })), 'Waiting');
  assert.equal(reasonLine(ctx.threadsById.get('t1')), 'Blue or green?');
  assert.equal(reasonLine(ctx.threadsById.get('t2')), 'last run failed');
  assert.equal(reasonLine(ctx.threadsById.get('t4')), null);
});

test('PR tone follows the worst signal', () => {
  assert.equal(prTone({ state: 'merged' }), 'merged');
  assert.equal(prTone({ state: 'closed' }), 'closed');
  assert.equal(prTone({ state: 'open', isDraft: true, checks: 'failing' }), 'failing');
  assert.equal(prTone({ state: 'open', mergeable: 'conflicting', review: 'approved' }), 'failing');
  assert.equal(prTone({ state: 'open', review: 'changes_requested', checks: 'passing' }), 'changes');
  assert.equal(prTone({ state: 'open', isDraft: true }), 'draft');
  assert.equal(prTone({ state: 'open', review: 'approved', checks: 'passing' }), 'approved');
  assert.equal(prTone({ state: 'open', review: 'approved', checks: 'pending' }), 'review');
  assert.equal(prTone({ state: 'open' }), 'review');
  assert.deepEqual(prWords({ state: 'open', isDraft: true, checks: 'failing', review: 'review_required', mergeable: 'conflicting' }),
    ['Draft', 'checks failing', 'review required', 'has conflicts']);
  assert.deepEqual(prWords({ state: 'merged', checks: 'passing' }), ['Merged']);
});

test('ticket tone and ticket id cleaning', () => {
  assert.equal(ticketTone({ stateType: 'started' }), 'started');
  assert.equal(ticketTone({ stateType: 'backlog' }), 'todo');
  assert.equal(ticketTone({ stateType: 'completed' }), 'done');
  assert.equal(ticketTone({}), 'unknown');
  assert.equal(cleanTicketId(' web-12 '), 'WEB-12');
  assert.equal(cleanTicketId('web12'), null);
  assert.equal(cleanTicketId(''), null);
});

// ---------- selection ----------

test('range, toggle and step selection', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  assert.deepEqual(rangeBetween(ids, 'b', 'd'), ['b', 'c', 'd']);
  assert.deepEqual(rangeBetween(ids, 'd', 'b'), ['b', 'c', 'd']);
  assert.deepEqual(rangeBetween(ids, 'zz', 'c'), ['c']);
  assert.deepEqual(rangeBetween(ids, 'a', 'zz'), []);
  assert.deepEqual(toggleId(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(toggleId(['a', 'b'], 'a'), ['b']);
  assert.equal(stepId(ids, 'b', 1), 'c');
  assert.equal(stepId(ids, 'e', 1), 'e');
  assert.equal(stepId(ids, 'a', -1), 'a');
  assert.equal(stepId(ids, null, 1), 'a');
  assert.equal(stepId(ids, null, -1), 'e');
  assert.equal(stepId([], 'a', 1), null);
  assert.deepEqual(pruneIds(['a', 'x'], new Set(ids)), ['a']);
});

test('left and right on the board jump to the next column that has cards', () => {
  const columns = [['a', 'b', 'c'], [], ['d'], ['e', 'f']];
  assert.equal(stepColumn(columns, 'c', 1), 'd');
  assert.equal(stepColumn(columns, 'd', 1), 'e');
  assert.equal(stepColumn(columns, 'f', -1), 'd');
  assert.equal(stepColumn(columns, 'a', -1), 'a');
  assert.equal(stepColumn(columns, 'zz', 1), 'a');
});

// ---------- hash ----------

test('hash round-trips the view state and leaves defaults out', () => {
  assert.equal(buildHash({}), '');
  const state = {
    view: { type: 'folder', id: 'f_ab12' }, mode: 'board', groupBy: 'stages', sort: 'title',
    showSettled: true, threadId: 'th-01', query: 'export csv',
  };
  const hash = buildHash(state);
  assert.deepEqual(parseHash(hash), state);
  assert.deepEqual(parseHash('#view=needs-me&mode=board'), { view: { type: 'smart', id: 'needs-me' }, mode: 'board' });
  assert.deepEqual(parseHash('#mode=nonsense&group=zzz&view=bad:'), {});
  assert.deepEqual(parseHash('#thread='), { threadId: null });
  assert.equal(buildHash({ view: { type: 'smart', id: 'stuck' } }), '#view=stuck');
});

// ---------- optimistic board changes ----------

test('mutations give a new board and leave the old one alone', () => {
  const board = sampleBoard();
  const frozen = JSON.stringify(board);
  const moved = applyMutation(board, { type: 'threads.patch', ids: ['t4', 'new'], patch: { folderId: 'd', hidden: false }, at: ago(0) });
  assert.equal(moved.threads.t4.folderId, 'd');
  assert.equal(moved.threads.t4.hidden, false);
  assert.equal(moved.threads.new.folderId, 'd');
  assert.equal(JSON.stringify(board), frozen);
});

test('folder mutations: create, rename, move, delete, restore', () => {
  let board = sampleBoard();
  board = applyMutation(board, { type: 'folder.create', tempId: 'tmp1', name: 'New', parentId: 'd', at: ago(0) });
  assert.equal(board.folders.at(-1).parentId, 'd');
  board = applyMutation(board, { type: 'folder.update', id: 'tmp1', patch: { name: 'Renamed', color: 'blue' } });
  assert.equal(board.folders.at(-1).name, 'Renamed');
  board = applyMutation(board, { type: 'folder.update', id: 'c', patch: { parentId: null } });
  assert.equal(buildFolderTree(board).roots.map((n) => n.id).includes('c'), true);
  board = applyMutation(board, { type: 'folder.delete', id: 'a', at: ago(0) });
  assert.equal(buildFolderTree(board).byId.has('a'), false);
  assert.equal(buildFolderTree(board).byId.get('b').parentId, null, 'children move up while the folder is deleted');
  board = applyMutation(board, { type: 'folder.restore', id: 'a' });
  assert.equal(buildFolderTree(board).byId.get('b').parentId, 'a');
});

test('note mutations and newest-first order', () => {
  let board = sampleBoard();
  assert.deepEqual(notesFor(board, 't1').map((n) => n.id), ['n2', 'n1']);
  board = applyMutation(board, { type: 'note.add', tempId: 'tmp', threadId: 't1', text: 'third', at: ago(0) });
  assert.deepEqual(notesFor(board, 't1').map((n) => n.id), ['tmp', 'n2', 'n1']);
  board = applyMutation(board, { type: 'note.update', id: 'n1', patch: { done: true } });
  assert.equal(board.notes.find((n) => n.id === 'n1').done, true);
  board = applyMutation(board, { type: 'note.delete', id: 'n2', at: ago(0) });
  assert.deepEqual(notesFor(board, 't1').map((n) => n.id), ['tmp', 'n1']);
});

test('removing a stage sends its cards back to Inbox', () => {
  const board = applyMutation(sampleBoard(), { type: 'stages.set', stages: [{ id: 'next', name: 'Up next' }, { name: 'Review' }] });
  assert.deepEqual(board.stages.map((s) => s.name), ['Up next', 'Review']);
  assert.equal(board.threads.t2.stage, null);
  assert.equal(board.threads.t2.stageOrder, null);
  assert.ok(board.stages[1].id, 'a new stage gets a temporary id');
});

test('pending mutations stack, and an unknown one is ignored', () => {
  const board = applyMutations(sampleBoard(), [
    { type: 'threads.patch', ids: ['t1'], patch: { stage: 'next' } },
    { type: 'threads.patch', ids: ['t1'], patch: { nextAction: 'ask about the menu' } },
    { type: 'unknown' },
  ]);
  assert.equal(board.threads.t1.stage, 'next');
  assert.equal(board.threads.t1.nextAction, 'ask about the menu');
  assert.equal(board.threads.t1.folderId, 'a');
  assert.deepEqual(newFolderIds(sampleBoard(), { folders: [...sampleBoard().folders, folder('fresh')] }), ['fresh']);
});

// ---------- markdown ----------

test('inline markdown: bold, code, links and bare URLs', () => {
  assert.deepEqual(parseInline('plain'), [{ type: 'text', text: 'plain' }]);
  const tokens = parseInline('Run `npm test` then **ship it**, see [docs](https://example.com/a) or https://example.com/b.');
  assert.deepEqual(tokens.map((t) => t.type), ['text', 'code', 'text', 'bold', 'text', 'link', 'text', 'link', 'text']);
  assert.equal(tokens[1].text, 'npm test');
  assert.equal(tokens[3].text, 'ship it');
  assert.deepEqual(tokens[5], { type: 'link', text: 'docs', href: 'https://example.com/a' });
  assert.equal(tokens[7].href, 'https://example.com/b');
  assert.equal(tokens[8].text, '.', 'the full stop is not part of the link');
});

test('unsafe links stay plain text', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,x'), null);
  assert.equal(safeHref('https://example.com'), 'https://example.com');
  assert.equal(safeHref('mailto:a@example.com'), 'mailto:a@example.com');
  const tokens = parseInline('click [here](javascript:alert(1)) <img src=x onerror=alert(1)>');
  assert.equal(tokens.every((t) => t.type === 'text'), true);
  assert.equal(tokens.map((t) => t.text).join(''), 'click [here](javascript:alert(1)) <img src=x onerror=alert(1)>');
});

test('blocks: paragraphs, bullet lists and numbered lists', () => {
  const blocks = parseMarkdown('First line\nsecond line\n\n- one\n- **two**\n\n1. step\n2. next\ntail');
  assert.deepEqual(blocks.map((b) => b.type), ['p', 'ul', 'ol', 'p']);
  assert.equal(blocks[0].lines.length, 2);
  assert.equal(blocks[1].items.length, 2);
  assert.equal(blocks[1].items[1][0].type, 'bold');
  assert.equal(blocks[2].items.length, 2);
  assert.deepEqual(parseMarkdown(''), []);
  assert.deepEqual(parseMarkdown(null), []);
});

// ---------- store helpers ----------

test('store merges patches and tells listeners', () => {
  const store = createStore({ a: 1, b: 2 });
  const seen = [];
  const stop = store.subscribe((state) => seen.push(state.a));
  store.set({ a: 2 });
  store.set((state) => ({ a: state.a + 1 }));
  store.set(null);
  stop();
  store.set({ a: 99 });
  assert.deepEqual(seen, [2, 3]);
  assert.deepEqual(store.get(), { a: 99, b: 2 });
});

test('reconnect backoff doubles and is capped', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 10].map((n) => backoffMs(n)), [1000, 2000, 4000, 8000, 15000, 15000]);
});

test('timeline pages merge by ordinal, oldest first, fresh copy wins', () => {
  const shown = [{ ordinal: 3, text: 'c' }, { ordinal: 4, text: 'old' }];
  const merged = mergeTimeline(shown, [{ ordinal: 1, text: 'a' }, { ordinal: 4, text: 'new' }]);
  assert.deepEqual(merged.map((i) => [i.ordinal, i.text]), [[1, 'a'], [3, 'c'], [4, 'new']]);
  assert.deepEqual(mergeTimeline(null, null), []);
});

test('tool rows read like "Bash ×4 · Edit ×2"', () => {
  assert.equal(toolSummary({ Edit: 2, Bash: 4 }), 'Bash ×4 · Edit ×2');
  assert.equal(toolSummary({ Read: 1 }), 'Read');
  assert.equal(toolSummary({}), 'Tools');
  assert.equal(toolSummary(undefined), 'Tools');
});

// ---------- sort direction, more sorts, reminders ----------

import { dueReminderIds, remindAtMs, reminderDue, sortDirection, sortDirectionLabel, t3Owned } from '../public/lib/threads.js';
import { reminderPresets, toLocalInput, untilLabel, whenLabel } from '../public/lib/time.js';

test('a sort runs in its own direction unless one is asked for', () => {
  assert.equal(sortDirection('activity'), 'desc');
  assert.equal(sortDirection('title'), 'asc');
  assert.equal(sortDirection('title', 'desc'), 'desc');
  assert.equal(sortDirection('nonsense'), 'desc');
  assert.equal(sortDirectionLabel('activity'), 'Newest first');
  assert.equal(sortDirectionLabel('activity', 'asc'), 'Oldest first');
  assert.equal(sortDirectionLabel('reminder'), 'Soonest first');
});

test('every sort can be turned around', () => {
  const ctx = sampleContext();
  const open = filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx);
  const ids = (sort, dir) => sortThreads(open, sort, { dir, ctx }).map((t) => t.id);
  assert.deepEqual(ids('activity', 'asc'), ['f2', 't6', 't2', 't7', 't1', 'f1', 't3']);
  assert.deepEqual(ids('activity', 'desc'), ids('activity'));
  assert.deepEqual(ids('status', 'desc'), ['f1', 't7', 'f2', 't6', 't3', 't2', 't1'], 'idle first, needs-me last; newest first inside a lane');
  assert.deepEqual(ids('project').slice(-1), ['t2'], 'lantern-web sorts after harbor-api');
  assert.deepEqual(ids('project', 'desc').slice(0, 1), ['t2']);
  assert.deepEqual(sortThreads(open, 'nonsense').map((t) => t.id), ids('activity'));
});

test('sessions without a folder or a reminder go last in both directions', () => {
  const board = sampleBoard();
  board.threads.t1 = { ...board.threads.t1, remindAt: new Date(NOW + 3600000).toISOString() };
  board.threads.t7 = { ...board.threads.t7, remindAt: new Date(NOW - 60000).toISOString() };
  const ctx = sampleContext(board);
  const open = filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx);
  const ids = (sort, dir) => sortThreads(open, sort, { dir, ctx }).map((t) => t.id);
  assert.deepEqual(ids('reminder').slice(0, 2), ['t7', 't1']);
  assert.deepEqual(ids('reminder', 'desc').slice(0, 2), ['t1', 't7']);
  assert.equal(ids('reminder').length, open.length);
  const noFolder = open.filter((t) => ctx.folderOf.get(t.id) == null).map((t) => t.id);
  assert.ok(noFolder.length > 0);
  assert.deepEqual(ids('folder').slice(-noFolder.length).sort(), [...noFolder].sort());
  assert.deepEqual(ids('folder', 'desc').slice(-noFolder.length).sort(), [...noFolder].sort());
});

test('reminders: the view, the count and what is due', () => {
  const board = sampleBoard();
  board.threads.t1 = { ...board.threads.t1, remindAt: new Date(NOW + 3600000).toISOString() };
  board.threads.t5 = { remindAt: new Date(NOW - 60000).toISOString() };
  board.threads.t4 = { hidden: true, remindAt: new Date(NOW - 60000).toISOString() };
  const ctx = sampleContext(board);
  const t = (id) => ctx.threadsById.get(id);
  assert.equal(remindAtMs(t('t1'), ctx), NOW + 3600000);
  assert.equal(remindAtMs(t('t2'), ctx), null);
  assert.equal(reminderDue(t('t1'), ctx, NOW), false);
  assert.equal(reminderDue(t('t5'), ctx, NOW), true);
  assert.deepEqual(dueReminderIds(ctx, NOW), ['t5'], 'a hidden session stays quiet');
  assert.deepEqual(dueReminderIds(ctx, NOW + 2 * 3600000).sort(), ['t1', 't5']);
  const listed = filterThreads(ctx.threads, { view: { type: 'smart', id: 'reminders' } }, ctx).map((x) => x.id).sort();
  assert.deepEqual(listed, ['t1', 't5'], 'settled sessions with a reminder are listed too');
  assert.equal(viewCounts(ctx).reminders, 2);
  assert.equal(settledToggleApplies({ type: 'smart', id: 'reminders' }), false);
});

test('reminder labels and quick choices', () => {
  assert.equal(untilLabel(NOW - 1000, NOW), 'due');
  assert.equal(untilLabel(NOW, NOW), 'due');
  assert.equal(untilLabel(NOW + 20 * 60000, NOW), 'in 20m');
  assert.equal(untilLabel(NOW + 3 * 3600000, NOW), 'in 3h');
  assert.equal(untilLabel(NOW + 5 * 86400000, NOW), 'in 5d');
  assert.equal(untilLabel(null, NOW), '');
  const noon = new Date(2030, 4, 1, 12, 0, 0).getTime(); // a Wednesday
  const presets = reminderPresets(noon);
  assert.deepEqual(presets.map((p) => p.id), ['1h', '3h', 'evening', 'tomorrow', 'monday']);
  const byId = Object.fromEntries(presets.map((p) => [p.id, new Date(p.at)]));
  assert.equal(byId['1h'].getTime(), noon + 3600000);
  assert.deepEqual([byId.evening.getDate(), byId.evening.getHours()], [1, 18]);
  assert.deepEqual([byId.tomorrow.getDate(), byId.tomorrow.getHours()], [2, 9]);
  assert.deepEqual([byId.monday.getDay(), byId.monday.getDate(), byId.monday.getHours()], [1, 6, 9]);
  assert.ok(presets.every((p) => p.at > noon));
  const late = reminderPresets(new Date(2030, 4, 1, 19, 0, 0).getTime());
  assert.ok(!late.some((p) => p.id === 'evening'), 'no "this evening" once the evening has begun');
  const sunday = reminderPresets(new Date(2030, 4, 5, 12, 0, 0).getTime());
  assert.ok(!sunday.some((p) => p.id === 'monday'), 'on Sunday, "tomorrow morning" is Monday already');
  assert.match(whenLabel(noon + 3600000, noon), /^today /);
  assert.match(whenLabel(byId.tomorrow.getTime(), noon), /^tomorrow /);
  assert.equal(toLocalInput(noon), '2030-05-01T12:00');
});

test('the sort direction travels in the link', () => {
  assert.deepEqual(parseHash('#sort=reminder&dir=desc'), { sort: 'reminder', sortDir: 'desc' });
  assert.deepEqual(parseHash('#sort=title&dir=sideways'), { sort: 'title' });
  assert.equal(buildHash({ sort: 'project', sortDir: 'desc' }), '#sort=project&dir=desc');
  assert.equal(buildHash({ sort: 'activity', sortDir: null }), '');
});

// ---------- the list keeps the sort: forks are marked, not moved ----------

import { listRows } from '../public/lib/threads.js';

test('list rows stay strictly in sorted order and forks name their source', () => {
  const ctx = sampleContext();
  const open = filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx);
  for (const [sort, dir] of [['activity', undefined], ['activity', 'asc'], ['title', undefined], ['status', 'desc']]) {
    const sorted = sortThreads(open, sort, { dir, ctx });
    const rows = listRows(sorted, ctx);
    assert.deepEqual(rows.map((row) => row.thread.id), sorted.map((t) => t.id), `${sort} ${dir ?? ''}`);
    assert.ok(rows.every((row) => row.depth === 0));
  }
  const rows = listRows(sortThreads(open, 'activity'), ctx);
  const byId = Object.fromEntries(rows.map((row) => [row.thread.id, row.forkOf]));
  assert.equal(byId.t1, null);
  assert.equal(byId.f1, ctx.threadsById.get('t1').title);
  assert.equal(byId.f2, ctx.threadsById.get('f1').title);
  const orphan = listRows([thread('lone', { isFork: true, parentThreadId: 'gone-parent', rootThreadId: 'gone-parent' })], ctx);
  assert.equal(orphan[0].forkOf, 'another session');
});

// ---------- tags: a session under several folders ----------

import { effectiveFolderIds, ownFolderIds } from '../public/lib/folders.js';
import { folderLabels } from '../public/lib/threads.js';

function taggedBoard() {
  const board = sampleBoard();
  // t1 is under Alpha and under Alpha / Beta / Gamma and under Delta; t7 has old-style single data.
  board.threads.t1 = { folderId: 'a', folderIds: ['a', 'c', 'd'] };
  board.threads.t7 = { ...board.threads.t7, folderId: 'd' };
  return board;
}

test('a session shows under every tag it carries, and in none twice', () => {
  const ctx = sampleContext(taggedBoard());
  assert.deepEqual(ctx.foldersOf.get('t1'), ['a', 'c', 'd']);
  assert.equal(ctx.folderOf.get('t1'), 'a', 'the first tag is still "the folder" for older code');
  assert.deepEqual(ctx.foldersOf.get('t7'), ['d'], 'data from before tags reads as one tag');
  assert.deepEqual(ctx.foldersOf.get('t6'), []);
  assert.deepEqual(folderLabels(ctx.threadsById.get('t1'), ctx), ['Alpha', 'Alpha / Beta / Gamma', 'Delta']);

  const inView = (id) => filterThreads(ctx.threads, { view: { type: 'folder', id } }, ctx).map((t) => t.id);
  for (const id of ['a', 'b', 'c', 'd']) assert.ok(inView(id).includes('t1'), `t1 shows in ${id}`);
  assert.ok(!filterThreads(ctx.threads, { view: { type: 'smart', id: 'unsorted' } }, ctx).some((t) => t.id === 't1'));

  const counts = folderCounts(ctx);
  const plain = folderCounts(sampleContext());
  assert.equal(counts.get('a').count, plain.get('a').count, 'two tags under Alpha count once for Alpha');
  assert.equal(counts.get('d').count, plain.get('d').count + 4, 't1, its two forks (they show their source\'s tags) and t7 are new under Delta');

  const columns = boardColumns(filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx), 'folder', ctx);
  const holding = columns.filter((column) => column.threads.some((t) => t.id === 't1')).map((column) => column.title);
  assert.deepEqual(holding.sort(), ['Alpha', 'Delta'], 'one card per top-level tag');
  assert.ok(columns.find((column) => column.title === 'No tag').threads.every((t) => (ctx.foldersOf.get(t.id) ?? []).length === 0));
});

test('a deleted tag hands its sessions to the tag above; a fork without tags shows its source\'s', () => {
  const board = taggedBoard();
  board.threads.t1 = { folderIds: ['gone', 'under-gone', 'a'] };
  const ctx = sampleContext(board);
  assert.deepEqual(ctx.foldersOf.get('t1'), ['a', 'under-gone'], 'the deleted one resolves to Alpha, which is then listed once');
  assert.deepEqual(ctx.foldersOf.get('f1'), ['a', 'under-gone'], 'the fork inherits');
  board.threads.f1 = { folderIds: ['d'] };
  assert.deepEqual(sampleContext(board).foldersOf.get('f1'), ['d'], 'its own tags win');
  assert.deepEqual(ownFolderIds({ folderId: 'x' }), ['x']);
  assert.deepEqual(ownFolderIds({ folderId: 'x', folderIds: [] }), []);
  assert.deepEqual(ownFolderIds(undefined), []);
  assert.deepEqual(effectiveFolderIds({ id: 'nobody' }, { board, tree: ctx.tree, threadsById: ctx.threadsById }), []);
});

test('tag changes show at once: add, take away, whole list, the old single folder', () => {
  const board = taggedBoard();
  const patch = (ids, change) => applyMutation(board, { type: 'threads.patch', ids, patch: change });
  assert.deepEqual(patch(['t6'], { addFolderIds: ['a'] }).threads.t6.folderIds, ['a']);
  assert.deepEqual(patch(['t1'], { addFolderIds: ['a', 'b'] }).threads.t1.folderIds, ['a', 'c', 'd', 'b']);
  const removed = patch(['t1', 't7'], { removeFolderIds: ['d', 'a'] });
  assert.deepEqual([removed.threads.t1.folderIds, removed.threads.t1.folderId], [['c'], 'c']);
  assert.deepEqual([removed.threads.t7.folderIds, removed.threads.t7.folderId], [[], null]);
  assert.deepEqual(patch(['t1'], { folderIds: ['b'] }).threads.t1.folderIds, ['b']);
  assert.deepEqual(patch(['t1'], { folderId: null }).threads.t1.folderIds, []);
  assert.deepEqual(patch(['t1'], { removeFolderIds: ['a'], addFolderIds: ['b'] }).threads.t1.folderIds, ['c', 'd', 'b']);
  assert.deepEqual(board.threads.t1.folderIds, ['a', 'c', 'd'], 'the board passed in is not changed');
  assert.deepEqual(patch(['t1'], { stage: 'doing' }).threads.t1.folderIds, ['a', 'c', 'd'], 'other changes leave tags alone');
});

// ---------- computers ----------

import { machineCounts, machineId, machineName } from '../public/lib/threads.js';

test('sessions can be told apart, viewed, sorted and grouped by computer', () => {
  const near = { id: 'env-near', name: 'Near Mac', local: true };
  const far = { id: 'env-far', name: 'Far Mac', local: false };
  const threads = sampleThreads().map((t) => ({ ...t, machine: ['t2', 't6', 't5'].includes(t.id) ? far : near }));
  const ctx = sampleContext(sampleBoard(), threads);
  assert.equal(machineId(ctx.threadsById.get('t2')), 'env-far');
  assert.equal(machineName(ctx.threadsById.get('t1')), 'Near Mac');
  assert.equal(machineId({ id: 'old' }), 'local', 'data without a computer still works');
  assert.deepEqual([...machineCounts(ctx)].sort(), [['env-far', 2], ['env-near', 5]], 'open sessions only: the settled and the hidden one are not counted');

  const inView = (showSettled) => filterThreads(ctx.threads, { view: { type: 'machine', id: 'env-far' }, showSettled }, ctx).map((t) => t.id).sort();
  assert.deepEqual(inView(false), ['t2', 't6']);
  assert.deepEqual(inView(true), ['t2', 't5', 't6']);
  assert.equal(settledToggleApplies({ type: 'machine', id: 'env-far' }), true);

  const open = filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx);
  assert.deepEqual(sortThreads(open, 'machine', { ctx }).slice(0, 2).map((t) => t.id).sort(), ['t2', 't6'], 'Far before Near');
  assert.deepEqual(sortThreads(open, 'machine', { ctx, dir: 'desc' }).slice(-2).map((t) => t.id).sort(), ['t2', 't6']);
  const columns = boardColumns(open, 'machine', ctx);
  assert.deepEqual(columns.map((column) => [column.title, column.threads.length, column.canDrop]), [['Far Mac', 2, false], ['Near Mac', 5, false]]);
  assert.deepEqual(parseHash('#view=machine:env-far&mode=board&group=machine&sort=machine'), { view: { type: 'machine', id: 'env-far' }, mode: 'board', groupBy: 'machine', sort: 'machine' });
});

import { shortMachineName } from '../public/lib/threads.js';

test('a computer name is shortened by dropping the owner in front', () => {
  assert.equal(shortMachineName('Anna’s MacBook Pro (2)'), 'MacBook Pro (2)');
  assert.equal(shortMachineName("Anna's MacBook Pro"), 'MacBook Pro');
  assert.equal(shortMachineName('Studio'), 'Studio');
  assert.equal(shortMachineName('Anna’s '), 'Anna’s');
  assert.equal(shortMachineName(null), '');
});

// ---------- sections in the list ----------

import { groupThreads } from '../public/lib/threads.js';

test('the list is cut into sections that keep the sort order inside', () => {
  const near = { id: 'env-near', name: 'Near Mac', local: true };
  const far = { id: 'env-far', name: 'A Far Mac', local: false };
  const threads = sampleThreads().map((t) => ({ ...t, machine: ['t2', 't6'].includes(t.id) ? far : near }));
  const board = sampleBoard();
  board.threads.t7 = { ...board.threads.t7, folderIds: ['d', 'a'] };
  const ctx = sampleContext(board, threads);
  const open = sortThreads(filterThreads(ctx.threads, { view: { type: 'smart', id: 'open' } }, ctx), 'activity');
  const shape = (by) => groupThreads(open, by, ctx).map((group) => [group.title, group.threads.map((t) => t.id)]);

  assert.deepEqual(shape('machine'), [['Near Mac', ['t3', 'f1', 't1', 't7', 'f2']], ['A Far Mac', ['t2', 't6']]], 'this computer first, even when another name sorts before it');
  assert.deepEqual(shape('project'), [['harbor-api', ['t3', 'f1', 't1', 't7', 't6', 'f2']], ['lantern-web', ['t2']]]);
  assert.deepEqual(shape('status').map(([title]) => title), ['Needs me', 'Stuck', 'Working', 'In review', 'Idle'], 'lanes in their order, empty ones left out');
  const byTag = shape('folder');
  assert.equal(byTag.at(-1)[0], 'No tag');
  assert.deepEqual(byTag.find(([title]) => title === 'Delta')[1], ['t7'], 'a session with two tags sits under its first');
  assert.equal(byTag.flatMap(([, ids]) => ids).length, open.length, 'every session shows once');
  assert.deepEqual(shape('none'), [['', open.map((t) => t.id)]]);
  assert.deepEqual(groupThreads([], 'machine', ctx), []);
  assert.deepEqual(groupThreads([], 'none', ctx), []);
  assert.deepEqual(parseHash('#by=status'), { listGroup: 'status' });
  assert.equal(buildHash({ listGroup: 'machine' }), '', 'grouping by computer is the default and stays out of the link');
  assert.equal(buildHash({ listGroup: 'none' }), '#by=none');
});

import { railProjects } from '../public/lib/threads.js';

test('the rail leaves out projects with no open session, except the one being looked at', () => {
  const projects = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const counts = new Map([['a', 3], ['c', 0]]);
  assert.deepEqual(railProjects(projects, counts), { shown: [{ id: 'a' }], hiddenCount: 2 });
  assert.deepEqual(railProjects(projects, counts, { currentId: 'b' }).shown.map((p) => p.id), ['a', 'b']);
  assert.deepEqual(railProjects(projects, counts, { showEmpty: true }), { shown: projects, hiddenCount: 0 });
  assert.deepEqual(railProjects([], counts), { shown: [], hiddenCount: 0 });
});

test('a preview link in words keeps the path, so two links on one host can be told apart', async () => {
  const { previewWords } = await import('../public/lib/threads.js');
  assert.deepEqual(previewWords({ url: 'https://pr-12.preview.example.test', host: 'pr-12.preview.example.test', kind: 'app', pr: 12, repo: 'acme/harbor-api' }),
    { kind: 'Page', address: 'pr-12.preview.example.test', from: 'harbor-api #12' });
  assert.deepEqual(previewWords({ url: 'https://pr-12.api.example.test/api', host: 'pr-12.api.example.test', kind: 'api', pr: 12, repo: 'acme/harbor-api' }),
    { kind: 'API', address: 'pr-12.api.example.test/api', from: 'harbor-api #12' });
  assert.deepEqual(previewWords({ url: 'https://pr-12.api.example.test/', host: 'pr-12.api.example.test', kind: 'api' }),
    { kind: 'API', address: 'pr-12.api.example.test', from: '' });
  assert.deepEqual(previewWords({ host: 'only-host.example.test' }), { kind: 'Page', address: 'only-host.example.test', from: '' });
  assert.deepEqual(previewWords(null), { kind: 'Page', address: '', from: '' });
});

test('a place for Back and Forward is the view and list or board; sort, search and selection are not', async () => {
  const { placeKey } = await import('../public/lib/hash.js');
  const open = placeKey({ view: { type: 'smart', id: 'open' }, mode: 'list' });
  assert.equal(placeKey({}), open);
  assert.equal(placeKey(null), open);
  assert.equal(placeKey({ view: { type: 'smart', id: 'open' }, mode: 'list', sort: 'title', sortDir: 'desc', listGroup: 'none', showSettled: true, panelOpen: true }), open);
  assert.notEqual(placeKey({ view: { type: 'folder', id: 'f1' }, mode: 'list' }), open);
  assert.notEqual(placeKey({ view: { type: 'smart', id: 'open' }, mode: 'board' }), open);
  assert.notEqual(placeKey({ view: { type: 'folder', id: 'f1' } }), placeKey({ view: { type: 'project', id: 'f1' } }));
  assert.equal(placeKey({ view: { type: 'smart', id: 'open' }, mode: 'nonsense' }), open);
});

test('a PR in lines for its hover card, each with how good or bad it is', async () => {
  const { prStatusLines, prTone } = await import('../public/lib/threads.js');
  const lines = (pr) => prStatusLines(pr).map((line) => `${line.label}: ${line.text} (${line.tone})`);
  assert.deepEqual(lines({ state: 'open', checks: 'passing', review: 'review_required', mergeable: 'mergeable' }),
    ['State: Open (plain)', 'Checks: Passing (good)', 'Review: Waiting for review (wait)', 'Merge: No conflicts (good)']);
  assert.deepEqual(lines({ state: 'open', isDraft: true, checks: 'failing', review: 'changes_requested', mergeable: 'conflicting' }),
    ['State: Draft (plain)', 'Checks: Failing (bad)', 'Review: Changes requested (bad)', 'Merge: Has conflicts (bad)']);
  assert.deepEqual(lines({ state: 'open', checks: 'pending', review: 'approved' }), ['State: Open (plain)', 'Checks: Running (wait)', 'Review: Approved (good)']);
  assert.deepEqual(lines({ state: 'open' }), ['State: Open (plain)', 'Checks: None reported (plain)', 'Review: None yet (plain)']);
  assert.deepEqual(lines({ state: 'merged', checks: 'failing' }), ['State: Merged (good)']);
  assert.deepEqual(lines(null), []);
  // Open and waiting for review keeps its own tone; the stylesheet draws it plain, not purple like merged.
  assert.equal(prTone({ state: 'open', checks: 'passing', review: 'review_required' }), 'review');
});

test('moving a view in the left bar: before another, to the end, or out to "Other"', async () => {
  const { moveRailView, DEFAULT_RAIL_VIEWS } = await import('../public/lib/threads.js');
  const bar = ['today', 'open', 'needs-me', 'working'];
  assert.deepEqual(moveRailView(bar, 'working', 'open'), ['today', 'working', 'open', 'needs-me']);
  assert.deepEqual(moveRailView(bar, 'today', null), ['open', 'needs-me', 'working', 'today']);
  assert.deepEqual(moveRailView(bar, 'open', 'other'), ['today', 'needs-me', 'working']);
  assert.deepEqual(moveRailView(bar, 'settled', 'needs-me'), ['today', 'open', 'settled', 'needs-me', 'working'], 'one from "Other" comes back where it is dropped');
  assert.deepEqual(moveRailView(bar, 'nonsense', 'open'), bar, 'an unknown view changes nothing');
  assert.deepEqual(moveRailView(null, 'urgent', 'today'), ['urgent', ...DEFAULT_RAIL_VIEWS.filter((id) => id !== 'urgent')]);
});

test('placing a tag above, below or inside another', async () => {
  const { placeFolder, buildFolderTree } = await import('../public/lib/folders.js');
  const f = (id, parentId, order) => ({ id, parentId, name: id, color: null, order, createdAt: null, deletedAt: null });
  const tree = buildFolderTree({ folders: [f('garden', null, 0), f('billing', null, 1), f('ui', 'garden', 0), f('speed', 'garden', 1), f('harness', null, 2)] });
  // Billing below Garden's last root sibling? Below Harness: the end of the top level.
  assert.deepEqual(placeFolder(tree, 'billing', 'harness', 'after'), { ok: true, reason: null, parentId: null, order: 3 });
  // Above Garden: before the first.
  assert.deepEqual(placeFolder(tree, 'billing', 'garden', 'before'), { ok: true, reason: null, parentId: null, order: -1 });
  // Between UI and Speed inside Garden.
  assert.deepEqual(placeFolder(tree, 'billing', 'ui', 'after'), { ok: true, reason: null, parentId: 'garden', order: 0.5 });
  // Inside: as before.
  const inside = placeFolder(tree, 'harness', 'billing', 'inside');
  assert.deepEqual([inside.ok, inside.parentId, inside.order], [true, 'billing', undefined]);
  // Not into itself, not onto itself.
  assert.equal(placeFolder(tree, 'garden', 'ui', 'after').ok, false);
  assert.equal(placeFolder(tree, 'garden', 'garden', 'before').ok, false);
});

test('a command for each agent: /skill for Claude Code, $skill for Codex; plain messages unchanged', async () => {
  const { commandFor, DEFAULT_PROMPTS } = await import('../public/lib/prompts.js');
  assert.equal(commandFor('/situation', 'claude-opus-5-5'), '/situation');
  assert.equal(commandFor('/situation', 'gpt-5.5-codex'), '$situation');
  assert.equal(commandFor('/resolve-pr-comments please', 'gpt-5.5'), '$resolve-pr-comments please');
  assert.equal(commandFor('$situation', 'claude-sonnet-5-5'), '/situation');
  assert.equal(commandFor('What is left?', 'gpt-5.5-codex'), 'What is left?');
  assert.equal(commandFor('/situation', null), '/situation');
  // The defaults are plain messages: no one's private skills, so they work for anyone.
  assert.ok(DEFAULT_PROMPTS.every((p) => !/^[/$]/.test(p.text)));
  assert.deepEqual(DEFAULT_PROMPTS.map((p) => commandFor(p.text, 'gpt-5.5')), DEFAULT_PROMPTS.map((p) => p.text));
});

import { isStarred, starredThreads } from '../public/lib/threads.js';

test('starred sessions: in the order they were starred, settled and hidden ones too', () => {
  const board = sampleBoard();
  board.threads.t3 = { ...board.threads.t3, starredAt: new Date(NOW - 1000).toISOString() };
  board.threads.t1 = { ...board.threads.t1, starredAt: new Date(NOW - 5000).toISOString() };
  board.threads.t4 = { hidden: true, starredAt: new Date(NOW).toISOString() };
  const ctx = sampleContext(board);
  assert.deepEqual(starredThreads(ctx).map((x) => x.id), ['t1', 't3', 't4']);
  assert.equal(isStarred(ctx.threadsById.get('t1'), ctx), true);
  assert.equal(isStarred(ctx.threadsById.get('t2'), ctx), false);
  assert.deepEqual(starredThreads(sampleContext(sampleBoard())), []);
});

test('install: what Settings offers in each browser', async () => {
  const { installView } = await import('../public/lib/install.js');
  const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
  const safari = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
  assert.equal(installView({ standalone: true, canPrompt: true, ua: chrome }), 'installed');
  assert.equal(installView({ canPrompt: true, ua: chrome }), 'ready');
  assert.equal(installView({ ua: safari }), 'safari');
  assert.equal(installView({ ua: chrome }), 'other', 'a Chromium browser that offers no install (like Dia)');
});

test("a refused settle says T3 Code's reason in plain words", () => {
  const why = 'Thread 31a8 is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.';
  assert.equal(refusalText('settle', ['31a8'], { '31a8': why }),
    'T3 Code did not settle this session. It is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.');
  assert.equal(refusalText('settle', ['a', 'b'], {}), 'T3 Code did not settle 2 sessions');
  assert.equal(refusalText('pin', ['a'], undefined), 'T3 Code did not pin this session');
});

import { handOff } from '../public/lib/links.js';

test('handOff: only the installed app on this Mac sends http(s) links to the server', () => {
  const href = 'https://linear.app/x/issue/E-1';
  assert.equal(handOff({ installed: true, host: '127.0.0.1', href }), true);
  assert.equal(handOff({ installed: true, host: 'localhost', href: 'http://example.test/' }), true);
  assert.equal(handOff({ installed: false, host: '127.0.0.1', href }), false, 'a normal tab already opens in that browser');
  assert.equal(handOff({ installed: true, host: 'board-mac.example.ts.net', href }), false, 'the other Mac');
  assert.equal(handOff({ installed: true, host: '127.0.0.1', href: 't3code://thread/1' }), false);
});

test('modelName: Claude models read as their family and version; others keep T3 Code\'s name and provider', async () => {
  const { modelName } = await import('../public/components/Popover.js');
  assert.equal(modelName({ provider: 'claudeAgent', model: 'claude-opus-5-5' }), 'Opus 5.5 · Claude');
  assert.equal(modelName({ provider: 'claudeAgent', model: 'claude-opus-5' }), 'Opus 5 · Claude');
  assert.equal(modelName({ provider: 'codex', model: 'gpt-6.2-sol' }), 'gpt-6.2-sol · Codex');
  assert.equal(modelName({ provider: 'other', model: 'x-1' }), 'x-1 · other');
});

import { agentRequest } from '../public/lib/agentHelp.js';

test('agentRequest: ready requests for an agent, with the board\'s real folder when known', () => {
  const pair = agentRequest('pair', { folder: '/Users/sam/code/t3-board' });
  assert.match(pair, /`\/Users\/sam\/code\/t3-board\/bin\/t3-board pair --copy`/);
  assert.match(pair, /setup/);
  assert.match(agentRequest('pair'), /On the Mac that runs the board/, 'from another Mac: no path');
  const linear = agentRequest('linear', { folder: '/x', error: 'linear failed: 401 Unauthorized' });
  assert.match(linear, /401 Unauthorized/);
  assert.match(linear, /brew install schpet\/tap\/linear/);
  assert.match(linear, /ask me for it, do not make one yourself/);
  assert.match(linear, /`\/x\/bin\/t3-board doctor`/);
  assert.match(agentRequest('github'), /gh auth login/);
  assert.match(agentRequest('t3'), /~\/\.t3\/bin\/t3/);
  assert.match(agentRequest('anything'), /doctor/);
  assert.ok(!/local-key/.test([pair, linear].join()), 'never the key');
});

test('agentRequest: with a request id from the page, the agent approves it, nothing to paste', () => {
  const text = agentRequest('pair', { folder: '/x', ask: 'ab'.repeat(16) });
  assert.match(text, new RegExp(`\`/x/bin/t3-board pair --approve ${'ab'.repeat(16)}\``));
  assert.doesNotMatch(text, /--copy/);
});

test('bug context: the app version from the user agent, the view, the page\'s recent errors', async () => {
  const { appVersion, bugContext, noteError } = await import('../public/lib/bugReport.js');
  assert.equal(appVersion('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 T3BoardApp/0.2.0'), '0.2.0');
  assert.equal(appVersion('Mozilla/5.0 Chrome/140'), null);
  noteError('first');
  noteError('second');
  const context = bugContext({ view: '#view=smart:today', userAgent: 'x T3BoardApp/1.2.3' });
  assert.equal(context.app, '1.2.3');
  assert.match(context.errors.at(-1), /second$/);
  for (let i = 0; i < 40; i += 1) noteError(`e${i}`);
  assert.equal(bugContext().errors.length, 30, 'at most 30');
  assert.match(agentRequest('clone'), /t3 project add ~\/t3-board/);
});

// ---------- Claude Code chats from another Mac: where a click may open them ----------

const MAC_A = { id: 'env-test-mac-a', name: 'Test Mac A', local: true };
const MAC_B = { id: 'env-test-mac-b', name: 'Test Mac B', local: false };
const t3Row = (machine = MAC_A) => thread('t3-1', { machine, openUrl: 't3code://threads/env/t3-1' });
const claudeRow = (machine, extra = {}) => thread('claude:s-1', {
  source: 'claude', machine, openUrl: 'claude://resume?session=s-1',
  claude: { sessionId: 's-1', cwd: '/work/app', resume: "cd '/work/app' && claude --resume s-1" }, ...extra,
});

test('canOpenHere: a T3 Code session opens as before, wherever the page is (not on a phone, not without a link)', () => {
  assert.equal(canOpenHere(t3Row(), { machineId: MAC_A.id }), true);
  assert.equal(canOpenHere(t3Row(MAC_B), { machineId: MAC_A.id }), true, 'T3 Code says where it lives');
  assert.equal(canOpenHere(t3Row(), { machineId: null }), true);
  assert.equal(canOpenHere(t3Row(), { machineId: MAC_A.id }, true), false, 'a phone never follows the link');
  assert.equal(canOpenHere({ ...t3Row(), openUrl: null }, { machineId: MAC_A.id }), false);
});

test('canOpenHere: a Claude Code chat opens only on the Mac it lives on', () => {
  assert.equal(canOpenHere(claudeRow(MAC_A), { machineId: MAC_A.id }), true, 'same Mac');
  assert.equal(canOpenHere(claudeRow(MAC_B), { machineId: MAC_B.id }), true, "the other Mac's page opens its own chats");
  assert.equal(canOpenHere(claudeRow(MAC_B), { machineId: MAC_A.id }), false, 'another Mac');
  assert.equal(canOpenHere(claudeRow(MAC_A), { machineId: MAC_B.id }), false, "the board's own chats, seen from the other Mac");
  assert.equal(canOpenHere(claudeRow(MAC_A), { machineId: null }), false, 'an unknown viewer opens none');
  assert.equal(canOpenHere(claudeRow(MAC_A), null), false, 'no viewer at all');
  assert.equal(canOpenHere(claudeRow(MAC_A), { machineId: MAC_A.id }, true), false, 'a phone');
});

test('livesOn: "On <Mac>" only for a Claude Code chat that cannot open here', () => {
  assert.equal(livesOn(claudeRow(MAC_B), { machineId: MAC_A.id }), 'Test Mac B');
  assert.equal(livesOn(claudeRow(MAC_A), { machineId: MAC_B.id }), 'Test Mac A');
  assert.equal(livesOn(claudeRow(MAC_A), { machineId: MAC_A.id }), null);
  assert.equal(livesOn(t3Row(MAC_B), { machineId: MAC_A.id }), null, 'a T3 Code session keeps its own words');
  assert.equal(livesOn(claudeRow(MAC_B), { machineId: MAC_A.id }, true), null, 'a phone has its own words');
  assert.equal(livesOn(claudeRow({ id: 'x', local: false }), { machineId: MAC_A.id }), 'another Mac');
});

test('elsewhereMarks: the computer chip for another Mac\'s Claude Code chat, and "as of" while that Mac is quiet', () => {
  const heard = '2026-03-10T11:02:00.000Z';
  assert.deepEqual(elsewhereMarks(claudeRow(MAC_B), NOW), { chip: 'Test Mac B', asOf: '' }, 'fresh: no "as of"');
  assert.deepEqual(elsewhereMarks(claudeRow(MAC_B, { asOf: heard }), NOW), { chip: 'Test Mac B', asOf: `as of ${clockLabel(heard, NOW)}` });
  assert.deepEqual(elsewhereMarks(claudeRow(MAC_A), NOW), { chip: null, asOf: '' }, "the board's own chats carry no chip");
  assert.deepEqual(elsewhereMarks(t3Row(MAC_B), NOW), { chip: null, asOf: '' }, 'T3 Code sessions keep the computer mark they had');
  assert.equal(elsewhereMarks(claudeRow({ id: 'b', name: "Someone's MacBook Air", local: false }), NOW).chip, 'MacBook Air', 'short name');
});

test('clockLabel: the time alone today, with the day otherwise', () => {
  const at = new Date(NOW);
  at.setHours(9, 5, 0, 0);
  const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  assert.equal(clockLabel(at.toISOString(), at.getTime() + 3600000), time);
  assert.ok(clockLabel(at.toISOString(), at.getTime() + 3 * 86400000).endsWith(time));
  assert.notEqual(clockLabel(at.toISOString(), at.getTime() + 3 * 86400000), time, 'another day names the day');
  assert.equal(clockLabel(null, NOW), '');
});

// ---------- Settle for Claude Code chats: the board's own mark (settleBy / settleState / settleWhere) ----------

import { farSettle, settleBy, settleState, settleWhere } from '../public/lib/threads.js';

test('settleBy: a Claude Code chat (any Mac) on the board, a T3 Code session here in T3 Code, one elsewhere by its sender', () => {
  assert.equal(settleBy(claudeRow(MAC_A)), 'board');
  assert.equal(settleBy(claudeRow(MAC_B)), 'board', 'another Mac\'s chat too');
  assert.equal(settleBy(t3Row()), 't3');
  assert.equal(settleBy(t3Row(MAC_B)), 'far');
  assert.equal(settleBy(undefined), null);
});

const B_SENDS = [{ id: MAC_B.id, name: 'Test Mac B', local: false, settle: { ok: true, why: null } }];
const B_QUIET = [{ id: MAC_B.id, name: 'Test Mac B', local: false, settle: { ok: false, why: 'Test Mac B did not answer (asleep or offline?)' } }];

test('settleState: Claude Code chats need no T3 Code; one here needs T3 Code; one elsewhere needs that Mac\'s sender', () => {
  assert.deepEqual(settleState([claudeRow(MAC_A), claudeRow(MAC_B)], false), { ok: true, why: null }, 'T3 Code down: chats still settle');
  assert.deepEqual(settleState([claudeRow(MAC_A), t3Row()], true), { ok: true, why: null }, 'mixed');
  assert.deepEqual(settleState([claudeRow(MAC_A), t3Row()], false), { ok: false, why: 'T3 Code not reachable' });
  assert.deepEqual(settleState([claudeRow(MAC_A), t3Row(MAC_B)], true), { ok: false, why: 'on Test Mac B: settle it in T3 Code there' }, 'no word from the server');
  assert.deepEqual(settleState([claudeRow(MAC_A), t3Row(MAC_B)], true, B_SENDS), { ok: true, why: null }, 'its sender can');
  assert.deepEqual(settleState([t3Row(MAC_B)], false, B_SENDS), { ok: true, why: null }, 'T3 Code down here does not matter for it');
  assert.deepEqual(settleState([t3Row(), t3Row(MAC_B)], true, B_QUIET), { ok: false, why: 'Test Mac B did not answer (asleep or offline?)' });
  assert.deepEqual(settleState([], true), { ok: false, why: null });
});

test('farSettle: the server\'s word on that computer, else a plain refusal', () => {
  assert.deepEqual(farSettle(t3Row(MAC_B), B_SENDS), { ok: true, why: null });
  assert.deepEqual(farSettle(t3Row(MAC_B), B_QUIET), { ok: false, why: 'Test Mac B did not answer (asleep or offline?)' });
  assert.deepEqual(farSettle(t3Row({ id: 'x', name: "Someone's MacBook Air", local: false }), B_SENDS), { ok: false, why: 'on MacBook Air: settle it in T3 Code there' });
});

test('settleWhere: the toast says where it happened', () => {
  assert.equal(settleWhere([claudeRow(MAC_A), claudeRow(MAC_B)]), ' on the board');
  assert.equal(settleWhere([t3Row()]), ' in T3 Code');
  assert.equal(settleWhere([t3Row(MAC_B)]), ' in T3 Code on Test Mac B');
  assert.equal(settleWhere([t3Row(), claudeRow(MAC_A)]), '');
  assert.equal(settleWhere([t3Row(), t3Row(MAC_B)]), '');
});
