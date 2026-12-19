// One status for the board and the list behind it (public/lib/status.js). Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { boardStatus, claudeWords } from '../public/lib/status.js';
import { clockLabel } from '../public/lib/time.js';

const NOW = Date.parse('2026-03-10T12:00:00.000Z');
const ago = (seconds) => new Date(NOW - seconds * 1000).toISOString();
const DAY = 86400000;

function healthy() {
  return {
    stateOk: true, conn: 'live', lastOkAt: NOW - 4000, loadError: null,
    data: {
      integrations: { linear: { ok: true, refreshedAt: ago(120), error: null }, github: { ok: true, refreshedAt: ago(60), error: null } },
      machines: [
        { id: 'm1', name: 'Desk Mac', local: true, ok: true, error: null, refreshedAt: null, expiresAt: null },
        { id: 'm2', name: 'Travel Mac', local: false, ok: true, error: null, refreshedAt: ago(5), expiresAt: new Date(NOW + 30 * DAY + 3600000).toISOString() },
      ],
      t3: { actions: { ok: true, error: null } },
    },
  };
}

test('all well: one word, no problems, a line per source', () => {
  const status = boardStatus(healthy(), NOW);
  assert.deepEqual([status.level, status.word, status.issues], ['ok', 'Live', 0]);
  assert.deepEqual(status.lines.map((line) => [line.name, line.level]), [
    ['Board', 'ok'], ['Linear', 'ok'], ['GitHub', 'ok'], ['Desk Mac', 'ok'], ['Travel Mac', 'ok'], ['Settle', 'ok'],
  ]);
  const text = Object.fromEntries(status.lines.map((line) => [line.name, line.text]));
  assert.match(text.Board, /^live, updated /);
  assert.match(text.Linear, /^connected, refreshed 2m/);
  assert.equal(text['Desk Mac'], 'this computer');
  assert.match(text['Travel Mac'], /^read .*; access runs out in 30 days$/);
  assert.equal(text.Settle, 'T3 Code answers');
});

test('a source in trouble makes the mark a warning and is counted', () => {
  const input = healthy();
  input.data.integrations.linear = { ok: false, refreshedAt: ago(600), error: 'not signed in' };
  input.data.machines[1] = { ...input.data.machines[1], ok: false, error: 'not reachable' };
  const status = boardStatus(input, NOW);
  assert.deepEqual([status.level, status.word, status.issues], ['warn', 'Live', 2]);
  const linear = status.lines.find((line) => line.id === 'linear');
  assert.equal(linear.level, 'bad');
  assert.match(linear.text, /^not signed in \(refreshed 10m/);
  const travel = status.lines.find((line) => line.name === 'Travel Mac');
  assert.deepEqual([travel.level, travel.text.startsWith('not reachable; last read')], ['bad', true]);
});

test('an access that runs out soon is a warning, one that ran out says so', () => {
  const input = healthy();
  input.data.machines[1].expiresAt = new Date(NOW + 3 * DAY + 1000).toISOString();
  let status = boardStatus(input, NOW);
  assert.deepEqual([status.level, status.issues], ['warn', 1]);
  assert.match(status.lines.find((line) => line.name === 'Travel Mac').text, /access runs out in 3 days$/);
  input.data.machines[1].expiresAt = new Date(NOW + DAY + 1000).toISOString();
  assert.match(boardStatus(input, NOW).lines.find((line) => line.name === 'Travel Mac').text, /in 1 day$/);
  input.data.machines[1].expiresAt = new Date(NOW - DAY).toISOString();
  assert.match(boardStatus(input, NOW).lines.find((line) => line.name === 'Travel Mac').text, /its access has run out$/);
});

test('settle not available is a warning, not an outage', () => {
  const input = healthy();
  input.data.t3.actions = { ok: false, error: 'T3 Code is not running' };
  const status = boardStatus(input, NOW);
  assert.deepEqual([status.level, status.word, status.issues], ['warn', 'Live', 1]);
  assert.equal(status.lines.at(-1).text, 'T3 Code is not running');
});

test('offline, connecting and no data yet', () => {
  const offline = boardStatus({ ...healthy(), stateOk: false, loadError: 'HTTP 502' }, NOW);
  assert.deepEqual([offline.level, offline.word], ['bad', 'Offline']);
  assert.match(offline.lines[0].text, /^HTTP 502; last data /);
  const reconnecting = boardStatus({ ...healthy(), conn: 'reconnecting' }, NOW);
  assert.deepEqual([reconnecting.level, reconnecting.word, reconnecting.issues], ['warn', 'Reconnecting', 0]);
  const first = boardStatus({ stateOk: false, conn: 'connecting', lastOkAt: null, data: null }, NOW);
  assert.deepEqual([first.level, first.lines.length], ['bad', 1]);
  assert.match(first.lines[0].text, /no data yet$/);
  assert.equal(boardStatus(null, NOW).lines.length, 1);
  assert.equal(boardStatus({ stateOk: true, conn: 'weird', data: {} }, NOW).word, 'Connecting');
});

test('a locked browser says Locked, not Offline', () => {
  const status = boardStatus({ stateOk: false, conn: 'connecting', loadError: 'locked', data: null }, NOW);
  assert.deepEqual([status.word, status.level], ['Locked', 'warn']);
  assert.match(status.lines[0].text, /pairing code/);
});

test('Linear or GitHub not set up (off, or the command missing) is a grey line, not a problem', async () => {
  const { notSetUp } = await import('../public/lib/status.js');
  const input = healthy();
  input.data.integrations = { linear: { ok: false, error: 'linear CLI not found', refreshedAt: null }, github: { ok: false, error: 'off', refreshedAt: null } };
  const status = boardStatus(input, NOW);
  assert.equal(status.issues, 0);
  assert.equal(status.level, 'ok');
  assert.deepEqual(status.lines.filter((line) => ['linear', 'github'].includes(line.id)).map((line) => line.level), ['off', 'off']);
  assert.match(status.lines.find((line) => line.id === 'linear').text, /not set up/);
  assert.equal(notSetUp({ ok: false, error: 'linear failed: not logged in' }), false, 'a real failure stays a problem');
  input.data.integrations.linear = { ok: false, error: 'linear failed: not logged in', refreshedAt: null };
  assert.equal(boardStatus(input, NOW).issues, 1);
});

test('a Mac that sends its Claude Code chats turns amber while it is not heard from, never red', () => {
  const input = healthy();
  input.data.machines.push({
    id: 'm3', name: 'Test Mac B', local: false, ok: false, error: 'last heard 09:02', refreshedAt: ago(7200), expiresAt: null,
    claude: { ok: false, lastSeenAt: ago(7200), error: 'last heard 09:02', state: 'stale', chats: 3 }, claudeOnly: true,
  });
  let status = boardStatus(input, NOW);
  let line = status.lines.find((item) => item.name === 'Test Mac B');
  assert.equal(line.level, 'warn');
  assert.equal(line.text, `Claude Code: last heard ${clockLabel(ago(7200), NOW)} (asleep or offline?)`);
  assert.deepEqual([status.level, status.issues], ['warn', 1]);
  assert.equal(status.lines.filter((item) => item.id.endsWith(':m3')).length, 1, 'a Mac known only from its sender has one line');

  // Heard from again: fine.
  input.data.machines[2] = { ...input.data.machines[2], ok: true, error: null, refreshedAt: ago(5), claude: { ok: true, lastSeenAt: ago(5), error: null, state: 'sending', chats: 3 } };
  status = boardStatus(input, NOW);
  line = status.lines.find((item) => item.name === 'Test Mac B');
  assert.deepEqual([line.level, line.text, status.issues], ['ok', 'Claude Code: sending', 0]);

  // A Mac whose T3 Code the board reads too: its own line, and its Claude Code line under it.
  const both = healthy();
  both.data.machines[1].claude = { ok: false, lastSeenAt: ago(600), error: 'last heard 11:50', state: 'stale', chats: 2 };
  status = boardStatus(both, NOW);
  line = status.lines.find((item) => item.name === 'Travel Mac');
  assert.equal(line.level, 'ok', 'its T3 Code is read fine');
  assert.match(line.text, /^read .*; access runs out in 30 days$/);
  const sub = status.lines[status.lines.indexOf(line) + 1];
  assert.deepEqual([sub.id, sub.sub, sub.level], ['claude:m2', true, 'warn']);
  assert.match(sub.text, /^Claude Code: last heard .* \(asleep or offline\?\)$/);
  assert.equal(status.issues, 1);

  // An older server sends `claude` without `state`: read from `ok`.
  both.data.machines[1].claude = { ok: true, lastSeenAt: ago(10), error: null };
  assert.equal(boardStatus(both, NOW).lines.find((item) => item.id === 'claude:m2').text, 'Claude Code: sending');
});

test('Claude Code on every computer: this Mac\'s chats, off with why, and a computer whose chats do not come in', () => {
  const input = healthy();
  input.data.machines[0].claude = { ok: true, lastSeenAt: null, error: null, state: 'local', chats: 12 };
  input.data.machines[1].claude = { ok: null, lastSeenAt: null, error: null, state: 'none', chats: 0 };
  let status = boardStatus(input, NOW);
  assert.deepEqual(status.lines.map((item) => [item.name, item.level]), [
    ['Board', 'ok'], ['Linear', 'ok'], ['GitHub', 'ok'], ['Desk Mac', 'ok'], ['', 'ok'], ['Travel Mac', 'ok'], ['', 'off'], ['Settle', 'ok'],
  ]);
  const here = status.lines.find((item) => item.id === 'claude:m1');
  assert.equal(here.text, 'Claude Code: 12 chats');
  const far = status.lines.find((item) => item.id === 'claude:m2');
  assert.deepEqual([far.text, far.join], ['Claude Code: not connected', true]);
  assert.match(far.hint, /join command/);
  assert.deepEqual([status.level, status.issues], ['ok', 0], 'not connected is not a problem, only a fact');

  // On a phone: no join command (it is made on the board and run on that Mac), a hint instead.
  status = boardStatus({ ...input, phone: true }, NOW);
  const onPhone = status.lines.find((item) => item.id === 'claude:m2');
  assert.equal(onPhone.join, false);
  assert.equal(onPhone.hint, 'do this from that Mac\'s browser (Settings → Other computers)');

  input.data.machines[0].claude = { ok: null, lastSeenAt: null, error: null, state: 'off', chats: 0, why: 'switched off on this Mac (T3_BOARD_NO_CLAUDE=1)' };
  input.data.machines[1].claude = { ok: true, lastSeenAt: ago(1), error: null, state: 'local', chats: 1 };
  status = boardStatus(input, NOW);
  assert.equal(status.lines.find((item) => item.id === 'claude:m1').text, 'Claude Code: off (switched off on this Mac (T3_BOARD_NO_CLAUDE=1))');
  assert.equal(status.lines.find((item) => item.id === 'claude:m1').level, 'off');
  assert.equal(status.lines.find((item) => item.id === 'claude:m2').text, 'Claude Code: 1 chat');
});

test('claudeWords: the same words for the left bar, or null from an older server', () => {
  assert.equal(claudeWords({ id: 'm1', local: true }, NOW), null);
  assert.equal(claudeWords({ claude: { state: 'sending', ok: true, lastSeenAt: null } }, NOW).text, 'Claude Code: sending');
  // Fresh means heard within the minute (the server says so); the page's copy of when is only as new as its last
  // /api/state, so an age here would grow on a quiet board while the Mac is fine: no age while sending.
  assert.equal(claudeWords({ claude: { state: 'sending', ok: true, lastSeenAt: ago(600) } }, NOW).text, 'Claude Code: sending');
  assert.equal(claudeWords({ claude: { state: 'stale', ok: false, lastSeenAt: null } }, NOW).text, 'Claude Code: last heard never (asleep or offline?)');
});
