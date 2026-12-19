// The board's own Settle / Unsettle for Claude Code chats (server/claudesettle.mjs): pure rules, made-up rows.
import test from 'node:test';
import assert from 'node:assert/strict';

import { applySettleMark, MARK_GONE_MS, settleMarkFor, tidySettleMarks } from '../server/claudesettle.mjs';
import { deriveThread } from '../server/derive.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const ago = (ms) => iso(NOW - ms);

/** A chat's raw row as claudecode.mjs or a sender gives it: only what the rules read. */
function chat({ lastActivityAt = ago(DAY), settled = false, archived = false } = {}) {
  return { id: 'claude:abc', lastActivityAt, settledOverride: settled ? 'settled' : null, settledAt: settled ? ago(0) : null, archived };
}

const markOf = (action, raw, at = NOW) => settleMarkFor(action, { natural: raw.settledOverride === 'settled', lastActivityAt: raw.lastActivityAt, archived: raw.archived }, iso(at));

test('Settle on an open chat writes a "settled" mark that settles it now', () => {
  const raw = chat();
  const mark = markOf('settle', raw);
  assert.deepEqual(mark, { state: 'settled', at: iso(NOW), lastActivityAt: raw.lastActivityAt, archived: false, goneAt: null });
  const out = applySettleMark(raw, mark, NOW);
  assert.deepEqual([out.settledOverride, out.settledAt, out.boardSettle], ['settled', iso(NOW), 'settled']);
  // As a thread: the settled section, the done lane, nothing asks for the owner.
  const thread = deriveThread({ ...out, runStatus: 'completed', pendingInputCount: 1, pendingQuestion: 'Which one?' }, { now: NOW });
  assert.deepEqual([thread.section, thread.lane, thread.needsMe], ['settled', 'done', null]);
});

test('activity after the settle brings it back to Open; activity up to it does not', () => {
  const raw = chat({ lastActivityAt: ago(DAY) });
  const mark = markOf('settle', raw);
  assert.equal(applySettleMark({ ...raw, lastActivityAt: raw.lastActivityAt }, mark, NOW + DAY).settledOverride, 'settled', 'no new activity: stays settled');
  const later = applySettleMark({ ...raw, lastActivityAt: iso(NOW + 1000) }, mark, NOW + DAY);
  assert.deepEqual([later.settledOverride, later.boardSettle], [null, null], 'a newer message: open again');
  // The chat's own clock is compared with itself: a chat on a Mac whose clock runs behind still settles.
  const behind = chat({ lastActivityAt: ago(-5 * 60_000) });
  assert.equal(applySettleMark(behind, markOf('settle', behind), NOW).settledOverride, 'settled');
});

test('Settle on a chat settled by itself, or Unsettle on an open one, needs no mark', () => {
  assert.equal(markOf('settle', chat({ settled: true })), null);
  assert.equal(markOf('settle', chat({ settled: true, archived: true })), null);
  assert.equal(markOf('unsettle', chat()), null);
  assert.throws(() => markOf('pin', chat()), /settle or unsettle/);
  assert.deepEqual(applySettleMark(chat(), null, NOW), { ...chat(), boardSettle: null });
});

test('Unsettle over "idle past the threshold": open, until it is quiet 30 days counted from the later of activity and unsettle', () => {
  const raw = chat({ lastActivityAt: ago(40 * DAY), settled: true });
  const mark = markOf('unsettle', raw);
  assert.equal(mark.state, 'open');
  const now = applySettleMark(raw, mark, NOW);
  assert.deepEqual([now.settledOverride, now.settledAt, now.boardSettle], [null, null, 'open']);
  assert.equal(applySettleMark(raw, mark, NOW + 29 * DAY).settledOverride, null, '29 days after the unsettle: still open');
  const again = applySettleMark(raw, mark, NOW + 31 * DAY);
  assert.deepEqual([again.settledOverride, again.settledAt, again.boardSettle], ['settled', iso(NOW + 30 * DAY), null], 'idle again');
});

test('Unsettle over "archived in the Claude app": open while archived, settled when archived again after an unarchive', () => {
  const raw = chat({ settled: true, archived: true });
  let mark = markOf('unsettle', raw);
  assert.deepEqual([mark.state, mark.archived], ['open', true]);
  assert.equal(applySettleMark(raw, mark, NOW + DAY).settledOverride, null, 'still archived there: kept open');
  // Unarchived in the app: open by itself; the tidying remembers it is no longer archived.
  const unarchived = chat({ archived: false });
  const tidy = tidySettleMarks({ [raw.id]: mark }, new Map([[raw.id, { natural: false, lastActivityAt: unarchived.lastActivityAt, archived: false }]]), NOW + DAY);
  assert.deepEqual(tidy, { [raw.id]: { ...mark, archived: false } });
  mark = tidy[raw.id];
  assert.equal(applySettleMark(unarchived, mark, NOW + DAY).settledOverride, null);
  // Archived again: settled.
  const rearchived = chat({ settled: true, archived: true });
  assert.equal(applySettleMark(rearchived, mark, NOW + 2 * DAY).settledOverride, 'settled');
  // Unsettled while open and archived later (never archived at the unsettle): settled at once.
  const idle = chat({ lastActivityAt: ago(40 * DAY), settled: true });
  const open = markOf('unsettle', idle);
  assert.equal(applySettleMark({ ...idle, archived: true }, open, NOW).settledOverride, 'settled');
});

test('tidying: a gone chat keeps its mark 30 days, then it goes; back in time, it stays; a spent "settled" mark goes', () => {
  const settled = markOf('settle', chat());
  const marks = { 'claude:gone': settled, 'claude:here': settled, 'claude:moved': settled };
  const info = new Map([
    ['claude:here', { natural: false, lastActivityAt: chat().lastActivityAt, archived: false }],
    ['claude:moved', { natural: false, lastActivityAt: iso(NOW + 1000), archived: false }],
  ]);
  const first = tidySettleMarks(marks, info, NOW);
  assert.deepEqual(first, { 'claude:gone': { ...settled, goneAt: iso(NOW) }, 'claude:moved': null });
  const after = { 'claude:gone': first['claude:gone'], 'claude:here': settled };
  assert.deepEqual(tidySettleMarks(after, info, NOW + MARK_GONE_MS - 1000), {}, 'not yet 30 days');
  assert.deepEqual(tidySettleMarks(after, info, NOW + MARK_GONE_MS + 1000), { 'claude:gone': null }, '30 days gone: dropped');
  const back = new Map([...info, ['claude:gone', { natural: false, lastActivityAt: chat().lastActivityAt, archived: false }]]);
  assert.deepEqual(tidySettleMarks(after, back, NOW + DAY), { 'claude:gone': settled }, 'listed again: goneAt cleared');
  assert.deepEqual(tidySettleMarks({}, info, NOW), {});
});
