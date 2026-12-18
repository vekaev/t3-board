// One status for the board and the list behind it (public/lib/status.js). Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { boardStatus } from '../public/lib/status.js';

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
    claude: { ok: false, lastSeenAt: ago(7200), error: 'last heard 09:02' }, claudeOnly: true,
  });
  let status = boardStatus(input, NOW);
  let line = status.lines.find((item) => item.name === 'Test Mac B');
  assert.deepEqual([line.level, line.text], ['warn', 'Claude Code chats: last heard 2h ago']);
  assert.deepEqual([status.level, status.issues], ['warn', 1]);

  // Heard from again: fine.
  input.data.machines[2] = { ...input.data.machines[2], ok: true, error: null, refreshedAt: ago(5), claude: { ok: true, lastSeenAt: ago(5), error: null } };
  status = boardStatus(input, NOW);
  line = status.lines.find((item) => item.name === 'Test Mac B');
  assert.deepEqual([line.level, line.text, status.issues], ['ok', 'Claude Code chats: heard 5s ago', 0]);

  // A Mac whose T3 Code the board reads too: its own line, plus the chats when they are stale.
  const both = healthy();
  both.data.machines[1].claude = { ok: false, lastSeenAt: ago(600), error: 'last heard 11:50' };
  line = boardStatus(both, NOW).lines.find((item) => item.name === 'Travel Mac');
  assert.equal(line.level, 'warn');
  assert.match(line.text, /^read .*; access runs out in 30 days; Claude Code chats: last heard 10m ago$/);
});
