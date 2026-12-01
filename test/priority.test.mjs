// Priority rules (public/lib/priority.js): importance, urgent, deadline, the four boxes. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { QUADRANTS, URGENT_WINDOW_MS, deadlinePresets, dueLabel, priorityKey, priorityOf, quadrantPatch } from '../public/lib/priority.js';
import { boardColumns, buildContext, filterThreads, groupThreads, sortThreads, viewCounts } from '../public/lib/threads.js';
import { buildHash, parseHash } from '../public/lib/hash.js';

const NOW = new Date(2026, 2, 10, 12, 0, 0).getTime(); // a Tuesday, noon, local time
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();

test('nothing set: not important, not urgent, in "later"', () => {
  for (const entry of [undefined, null, {}, { importance: 0, urgent: false, dueAt: null }, { importance: 9, urgent: 'yes', dueAt: 'soon' }]) {
    const p = priorityOf(entry, NOW);
    assert.deepEqual(
      { importance: p.importance, urgent: p.urgent, dueAt: p.dueAt, quadrant: p.quadrant, any: p.any },
      { importance: 0, urgent: false, dueAt: null, quadrant: 'later', any: false },
    );
  }
});

test('the four boxes come from important or not, urgent or not', () => {
  assert.equal(priorityOf({ importance: 2, urgent: true }, NOW).quadrant, 'do');
  assert.equal(priorityOf({ importance: 1 }, NOW).quadrant, 'plan');
  assert.equal(priorityOf({ urgent: true }, NOW).quadrant, 'quick');
  assert.equal(priorityOf({}, NOW).quadrant, 'later');
  assert.deepEqual(QUADRANTS.map((box) => box.id), ['do', 'plan', 'quick', 'later']);
});

test('a deadline that is close or passed makes a session urgent by itself', () => {
  const far = priorityOf({ importance: 1, dueAt: iso(NOW + URGENT_WINDOW_MS + HOUR) }, NOW);
  assert.deepEqual([far.urgent, far.urgentBy, far.overdue, far.quadrant], [false, null, false, 'plan']);
  const close = priorityOf({ importance: 1, dueAt: iso(NOW + URGENT_WINDOW_MS - HOUR) }, NOW);
  assert.deepEqual([close.urgent, close.urgentBy, close.overdue, close.quadrant], [true, 'deadline', false, 'do']);
  const passed = priorityOf({ dueAt: iso(NOW - HOUR) }, NOW);
  assert.deepEqual([passed.urgent, passed.urgentBy, passed.overdue, passed.quadrant], [true, 'deadline', true, 'quick']);
  // The same session becomes urgent as time goes by.
  const entry = { importance: 3, dueAt: iso(NOW + 5 * 24 * HOUR) };
  assert.equal(priorityOf(entry, NOW).quadrant, 'plan');
  assert.equal(priorityOf(entry, NOW + 4 * 24 * HOUR).quadrant, 'do');
  assert.equal(priorityOf({ urgent: true, dueAt: iso(NOW + 900 * HOUR) }, NOW).urgentBy, 'mark');
});

test('the sort key: box first, then importance, then the nearer deadline; nothing set has no key', () => {
  const key = (entry) => priorityKey(priorityOf(entry, NOW));
  const order = [
    { importance: 3, urgent: true },
    { importance: 2, urgent: true, dueAt: iso(NOW + HOUR) },
    { importance: 2, urgent: true, dueAt: iso(NOW + 30 * HOUR) },
    { importance: 2, urgent: true },
    { importance: 3 },
    { importance: 1, dueAt: iso(NOW + 400 * HOUR) },
    { importance: 1 },
    { urgent: true },
    { dueAt: iso(NOW + 400 * HOUR) },
  ];
  const keys = order.map(key);
  assert.deepEqual([...keys].sort((a, b) => a - b), keys);
  assert.equal(new Set(keys).size, keys.length);
  assert.equal(key({}), null);
});

test('a deadline in words', () => {
  const at = (days, hour) => { const d = new Date(NOW); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d.getTime(); };
  assert.equal(dueLabel(at(0, 18), NOW), 'due today');
  assert.equal(dueLabel(at(1, 9), NOW), 'due tomorrow');
  assert.match(dueLabel(at(3, 18), NOW), /^due \p{L}+/u);
  assert.match(dueLabel(at(20, 18), NOW), /^due .*\d/);
  assert.equal(dueLabel(NOW - 20 * 60000, NOW), 'overdue');
  assert.equal(dueLabel(NOW - 5 * HOUR, NOW), 'overdue 5h');
  assert.equal(dueLabel(NOW - 50 * HOUR, NOW), 'overdue 2d');
  assert.equal(dueLabel(null, NOW), '');
});

test('one-click deadlines are in the future, at 18:00, and in order', () => {
  const presets = deadlinePresets(NOW);
  assert.deepEqual(presets.map((p) => p.id), ['today', 'tomorrow', 'friday', 'week', 'month']);
  for (const preset of presets) {
    assert.ok(preset.at > NOW, preset.id);
    assert.equal(new Date(preset.at).getHours(), 18, preset.id);
  }
  assert.equal(new Date(presets[2].at).getDay(), 5);
  assert.deepEqual(presets.map((p) => p.at), [...presets.map((p) => p.at)].sort((a, b) => a - b));
  // Late in the day there is no "Today"; on a Thursday or Friday no separate "Friday".
  const late = new Date(NOW); late.setHours(19);
  assert.equal(deadlinePresets(late.getTime()).some((p) => p.id === 'today'), false);
  const thursday = new Date(NOW); thursday.setDate(thursday.getDate() + 2);
  assert.equal(deadlinePresets(thursday.getTime()).some((p) => p.id === 'friday'), false);
});

test('a card dropped on a box gets what the box asks for, and keeps its level when it can', () => {
  assert.deepEqual(quadrantPatch({}, 'do', NOW), { patch: { importance: 1, urgent: true }, stuck: false });
  assert.deepEqual(quadrantPatch({ importance: 3 }, 'do', NOW), { patch: { urgent: true }, stuck: false });
  assert.deepEqual(quadrantPatch({ importance: 3, urgent: true }, 'plan', NOW), { patch: { urgent: false }, stuck: false });
  assert.deepEqual(quadrantPatch({ importance: 2, urgent: true }, 'quick', NOW), { patch: { importance: 0 }, stuck: false });
  assert.deepEqual(quadrantPatch({ importance: 2, urgent: true }, 'later', NOW), { patch: { importance: 0, urgent: false }, stuck: false });
  assert.equal(quadrantPatch({ importance: 2, urgent: true }, 'do', NOW), null);
  assert.equal(quadrantPatch({}, 'later', NOW), null);
  assert.equal(quadrantPatch({}, 'nowhere', NOW), null);
});

test('a drop cannot make a session with a close deadline "not urgent"; it says so', () => {
  const close = iso(NOW + 3 * HOUR);
  assert.deepEqual(quadrantPatch({ importance: 1, dueAt: close }, 'plan', NOW), { patch: {}, stuck: true });
  assert.deepEqual(quadrantPatch({ importance: 1, urgent: true, dueAt: close }, 'later', NOW), { patch: { importance: 0, urgent: false }, stuck: true });
  // Its deadline is kept: only the owner changes that.
  assert.equal('dueAt' in quadrantPatch({ importance: 1, dueAt: close }, 'later', NOW).patch, false);
});

// ---------- in the page's lists ----------

const thread = (id, minutesAgo = 10, extra = {}) => ({
  id, title: `Session ${id}`, projectId: 'p1', lane: 'idle', lastActivityAt: iso(NOW - minutesAgo * 60000), createdAt: iso(NOW - 9e6), ...extra,
});

function sample() {
  const threads = [thread('plain', 1), thread('do', 2), thread('plan', 3), thread('quick', 4), thread('due', 5), thread('top', 6), thread('settled', 7, { section: 'settled' }), thread('hidden', 8)];
  const board = { folders: [], stages: [], notes: [], threads: {
    do: { importance: 1, urgent: true },
    plan: { importance: 2 },
    quick: { urgent: true },
    due: { dueAt: iso(NOW + 10 * HOUR) },
    top: { importance: 3, urgent: true, dueAt: iso(NOW - HOUR) },
    settled: { urgent: true },
    hidden: { urgent: true, hidden: true },
  } };
  return buildContext({ threads, projects: [{ id: 'p1', title: 'harbor-api' }], board, now: NOW });
}

test('sort by priority and by deadline; sessions with nothing set go last either way', () => {
  const ctx = sample();
  const open = ctx.threads.filter((t) => !['settled', 'hidden'].includes(t.id));
  const ids = (sort, dir) => sortThreads(open, sort, { ctx, dir }).map((t) => t.id);
  assert.deepEqual(ids('priority'), ['top', 'do', 'plan', 'due', 'quick', 'plain']);
  assert.deepEqual(ids('priority', 'desc'), ['quick', 'due', 'plan', 'do', 'top', 'plain']);
  assert.deepEqual(ids('deadline'), ['top', 'due', 'plain', 'do', 'plan', 'quick']);
  assert.deepEqual(ids('deadline', 'desc').slice(0, 2), ['due', 'top']);
});

test('the Urgent view and its count: open sessions that are marked or have a close deadline', () => {
  const ctx = sample();
  const urgent = filterThreads(ctx.threads, { view: { type: 'smart', id: 'urgent' } }, ctx).map((t) => t.id).sort();
  assert.deepEqual(urgent, ['do', 'due', 'quick', 'top']);
  assert.equal(viewCounts(ctx).urgent, 4);
});

test('the list in sections and the board in columns by box', () => {
  const ctx = sample();
  const open = ctx.threads.filter((t) => !['settled', 'hidden'].includes(t.id));
  const sections = groupThreads(open, 'priority', ctx);
  assert.deepEqual(sections.map((g) => [g.key, g.threads.map((t) => t.id).sort()]), [
    ['do', ['do', 'top']], ['plan', ['plan']], ['quick', ['due', 'quick']], ['later', ['plain']],
  ]);
  assert.match(sections[0].title, /Do now/);
  const columns = boardColumns(open, 'priority', ctx);
  assert.deepEqual(columns.map((c) => [c.id, c.kind, c.canDrop, c.threads.length]), [
    ['do', 'quadrant', true, 2], ['plan', 'quadrant', true, 1], ['quick', 'quadrant', true, 2], ['later', 'quadrant', true, 1],
  ]);
  // An empty box is still a column (to drop on), but not a section in the list.
  const few = boardColumns([open[0]], 'priority', ctx);
  assert.equal(few.length, 4);
  assert.equal(groupThreads([open[0]], 'priority', ctx).length, 1);
});

test('priority in links: sort, sections and board grouping survive a reload', () => {
  const hash = buildHash({ mode: 'board', groupBy: 'priority', sort: 'priority', listGroup: 'priority' });
  assert.deepEqual(parseHash(hash), { mode: 'board', groupBy: 'priority', sort: 'priority', listGroup: 'priority' });
  assert.equal(parseHash('#sort=deadline').sort, 'deadline');
  assert.deepEqual(parseHash('#view=urgent').view, { type: 'smart', id: 'urgent' });
});

test('the Priority view: open sessions with any priority set, counted', () => {
  const ctx = sample();
  const ids = filterThreads(ctx.threads, { view: { type: 'smart', id: 'priority' } }, ctx).map((t) => t.id).sort();
  assert.deepEqual(ids, ['do', 'due', 'plan', 'quick', 'top']);
  assert.equal(viewCounts(ctx).priority, 5);
});
