// The sender on another Mac ("Test Mac B") against a real test board in remote mode. Made-up transcripts in a
// temp folder (claudefixture.mjs), never ~/.claude; temp board homes, never ~/.t3-board; no Keychain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../server/server.mjs';
import { openClaudeSessions } from '../server/claudecode.mjs';
import { maskSecrets } from '../server/derive.mjs';
import { checkOrganizeJob, cleanTarget, fitDetail, machineIdentity, openSender } from '../server/sender.mjs';
import { createT3Actions } from '../server/t3actions.mjs';
import { openSenders } from '../server/senders.mjs';
import { buildFixture } from './fixture.mjs';
import { buildClaudeFixture, claudeIds, shownClaudeIds } from './claudefixture.mjs';
import { B_IP, MAC_B } from './senderfixture.mjs';

const A = { host: 'board.example.ts.net', ownerLogin: 'owner@example.test' };
const TARGET = `https://${A.host}`;
const FAST = { debounceMs: 20, gapMs: 20, callMs: 5000, backoffMs: [20, 20, 20] };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `t3-board-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * fetch as it arrives through `tailscale serve`: the board's Host, the owner's login and B's address added.
 * `base()` says where the test board listens now (it changes when the board restarts).
 */
function tailnetFetch(base) {
  return (url, { method = 'GET', headers = {}, body, signal } = {}) => new Promise((resolve, reject) => {
    const to = new URL(base());
    const req = http.request({
      hostname: to.hostname, port: to.port, method, path: new URL(url).pathname, agent: false, setHost: false, signal,
      headers: { ...headers, host: A.host, 'tailscale-user-login': A.ownerLogin, 'x-forwarded-for': B_IP, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, ok: res.statusCode >= 200 && res.statusCode < 300, json: async () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function json(base, target, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${target}`, { method, headers: { 'x-t3-board': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
}

/** A test board in remote mode, and B let in through a code from it: `{ board, token, boardHome }`. */
async function boardWithB(t, name, { boardHome } = {}) {
  const dir = tempDir(t, name);
  const fixture = buildFixture(path.join(dir, 't3'));
  const home = boardHome ?? path.join(dir, 'board');
  const board = await startServer({ port: 0, t3Home: fixture.t3Home, boardHome: home, noIntegrations: true, pollMs: 25, remote: A, localName: 'Board Mac' });
  t.after(() => board.close());
  const { body } = await json(board.url, '/api/senders/code', { method: 'POST', body: {} });
  const joined = await tailnetFetch(() => board.url)(`${TARGET}/api/push/join`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-t3-board': '1' },
    body: JSON.stringify({ protocol: 1, code: body.code, machine: MAC_B, ips: [] }),
  });
  assert.equal(joined.status, 200);
  return { board, token: (await joined.json()).token, boardHome: home, fixture };
}

async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await sleep(15);
  }
  throw new Error('timed out');
}

const bRows = (state) => state.threads.filter((thread) => thread.machine.id === MAC_B.id);

test('the sender pushes B\'s chats; they show on the board with machine B; a panel reads one through the long-poll', async (t) => {
  const { board, token } = await boardWithB(t, 'sender-rows');
  const claude = openClaudeSessions({ home: buildClaudeFixture(tempDir(t, 'b-claude')).home, mask: maskSecrets });
  const stateFile = path.join(tempDir(t, 'b-home'), 'sender-state.json');
  const sender = openSender({ target: TARGET, machine: MAC_B, token, claude, fetchImpl: tailnetFetch(() => board.url), stateFile, timing: FAST });
  t.after(() => { sender.stop(); claude.close(); });
  await sender.start();

  const state = await until(async () => { const { body } = await json(board.url, '/api/state'); return bRows(body).length ? body : null; });
  assert.deepEqual(bRows(state).map((thread) => thread.id).sort(), shownClaudeIds.map((id) => `claude:${id}`).sort());
  assert.ok(bRows(state).every((thread) => thread.machine.name === 'Test Mac B' && thread.source === 'claude' && thread.asOf === null));
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.target, TARGET);
  assert.match(saved.lastOkAt, /^\d{4}-/);
  assert.equal(saved.rows, claude.rows().length);
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

  const detail = await json(board.url, `/api/threads/${encodeURIComponent(`claude:${claudeIds.cli}`)}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.elsewhere, true);
  assert.equal(detail.body.canPage, true);
  assert.ok(detail.body.timeline.length > 0, 'the chat came from B');
  assert.equal(detail.body.elsewhereError, undefined);
});

test('after the board restarts without B\'s rows, its wait says resend and B pushes them again', async (t) => {
  const dir = tempDir(t, 'sender-restart');
  const boardHome = path.join(dir, 'board');
  const first = await boardWithB(t, 'sender-restart-a', { boardHome });
  let base = first.board.url;
  const claude = openClaudeSessions({ home: buildClaudeFixture(tempDir(t, 'b-claude')).home, mask: maskSecrets });
  const sender = openSender({ target: TARGET, machine: MAC_B, token: first.token, claude, fetchImpl: tailnetFetch(() => base), timing: FAST });
  t.after(() => { sender.stop(); claude.close(); });
  await sender.start();
  await until(async () => bRows((await json(base, '/api/state')).body).length > 0);

  await first.board.close();
  fs.rmSync(path.join(boardHome, 'pushed'), { recursive: true, force: true });
  const second = await startServer({ port: 0, t3Home: first.fixture.t3Home, boardHome, noIntegrations: true, pollMs: 25, remote: A });
  t.after(() => second.close());
  assert.equal(bRows((await json(second.url, '/api/state')).body).length, 0, 'nothing stored on the new board');
  base = second.url;
  const state = await until(async () => { const { body } = await json(base, '/api/state'); return bRows(body).length ? body : null; });
  assert.equal(bRows(state).length, shownClaudeIds.length, 'the token was kept, and B sent everything again');
});

test('401: the board stopped showing B; the sender stops, says so in its state file and notifies once', async (t) => {
  const { board, token } = await boardWithB(t, 'sender-401');
  const claude = openClaudeSessions({ home: buildClaudeFixture(tempDir(t, 'b-claude')).home, mask: maskSecrets });
  const stateFile = path.join(tempDir(t, 'b-home'), 'sender-state.json');
  const told = [];
  const sender = openSender({ target: TARGET, machine: MAC_B, token, claude, fetchImpl: tailnetFetch(() => board.url), stateFile, notify: (text) => told.push(text), timing: FAST, boardName: 'Board Mac' });
  t.after(() => { sender.stop(); claude.close(); });
  await sender.start();
  await until(async () => bRows((await json(board.url, '/api/state')).body).length > 0);
  assert.equal((await json(board.url, `/api/senders/${MAC_B.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(await sender.done, 'removed');
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.removed, true);
  assert.match(saved.lastError, /removed/);
  assert.equal(told.length, 1);
  assert.match(told[0], /no longer shown on Board Mac/);
  assert.equal(bRows((await json(board.url, '/api/state')).body).length, 0);
});

/** A Claude reader stand-in: fixed rows and one chat. */
function standIn({ rows = [], detail = null } = {}) {
  return { rows: () => rows, detail: async () => detail, onChange: () => () => {}, refresh: async () => {} };
}

test('after a failed call the sender waits 5, 15, then 60 s, and 60 s again', async (t) => {
  const delays = [];
  let calls = 0;
  let sender;
  const fetchImpl = async () => { calls += 1; throw new Error('no route to host'); };
  const sleepFake = async (ms) => { delays.push(ms); if (delays.length >= 5) sender.stop(); };
  sender = openSender({ target: TARGET, machine: MAC_B, token: 'A'.repeat(43), claude: standIn(), fetchImpl, sleep: sleepFake, timing: { callMs: 1000 } });
  await sender.start();
  assert.equal(await sender.done, 'stopped');
  assert.deepEqual(delays, [5000, 15_000, 60_000, 60_000, 60_000]);
  assert.equal(calls, 5);
  assert.match(sender.state().lastError, /no route to host/);
});

test('a success starts the waits over; 426 waits 6 hours and notifies once', async (t) => {
  const delays = [];
  const told = [];
  let step = 0;
  let sender;
  const answers = [() => { throw new Error('down'); }, () => ({ status: 200, body: { ok: true, version: 'x' } }), () => { throw new Error('down'); },
    () => ({ status: 426, body: { error: 'update the sender: t3-board send update' } }), () => ({ status: 426, body: { error: 'update' } })];
  const fetchImpl = async () => {
    step += 1;
    const answer = answers[Math.min(step - 1, answers.length - 1)]();
    return { status: answer.status, ok: answer.status === 200, json: async () => answer.body };
  };
  const sleepFake = async (ms) => { delays.push(ms); if (delays.length >= 4) sender.stop(); };
  sender = openSender({ target: TARGET, machine: MAC_B, token: 'A'.repeat(43), claude: standIn(), fetchImpl, sleep: sleepFake, notify: (text) => told.push(text), timing: { callMs: 1000 } });
  await sender.start();
  await sender.done;
  assert.deepEqual(delays, [5000, 5000, 6 * 3600_000, 6 * 3600_000], 'push failed; push ok, so the next failure waits 5 s again; then two 426s');
  assert.equal(told.length, 1);
  assert.match(told[0], /t3-board send update/);
});

test('an oversized chat is cut down to fit, oldest items first, and marked partial', async (t) => {
  const timeline = Array.from({ length: 60 }, (_, i) => ({ ordinal: i, kind: 'assistant', text: `${i} ${'x'.repeat(40_000)}`, at: null }));
  const big = { pendingQuestions: [], timeline, runs: null, tokens: null, lastWords: { user: null, agent: null }, subagents: [], partial: false };
  assert.ok(Buffer.byteLength(JSON.stringify(big)) > 1.5 * 1024 * 1024);
  const fitted = fitDetail(big);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 1.5 * 1024 * 1024);
  assert.equal(fitted.partial, true);
  assert.equal(fitted.timeline.at(-1).ordinal, 59, 'the newest stay');
  assert.ok(fitted.timeline.length < 60);
  assert.equal(fitDetail({ ...big, timeline: timeline.slice(0, 2) }).partial, false, 'a small one is left as it is');

  // Through the sender: what it posts for a wanted chat fits.
  const posted = [];
  let waits = 0;
  let sender;
  const fetchImpl = async (url, { body }) => {
    const route = url.split('/').pop();
    const sent = JSON.parse(body);
    if (route === 'detail') { posted.push({ size: Buffer.byteLength(body), sent }); sender.stop(); }
    const answer = route === 'wait' && (waits += 1) === 1 ? { want: [{ reqId: 'r1', sessionId: 'b0b0-1', before: null }] } : route === 'rows' ? { ok: true } : {};
    if (route === 'wait' && waits > 1) await sleep(50);
    return { status: 200, ok: true, json: async () => answer };
  };
  sender = openSender({ target: TARGET, machine: MAC_B, token: 'A'.repeat(43), claude: standIn({ detail: big }), fetchImpl, timing: FAST });
  await sender.start();
  await sender.done;
  assert.equal(posted.length, 1);
  assert.ok(posted[0].size <= 1.6 * 1024 * 1024);
  assert.equal(posted[0].sent.detail.partial, true);
  assert.equal(posted[0].sent.reqId, 'r1');
});

test('the board address: https with a host name, or this Mac itself over http; nothing else', () => {
  assert.equal(cleanTarget('https://board.example.ts.net/'), 'https://board.example.ts.net');
  assert.equal(cleanTarget('http://127.0.0.1:4555'), 'http://127.0.0.1:4555');
  assert.equal(cleanTarget('http://board.example.ts.net'), null);
  assert.equal(cleanTarget('https://user:pw@board.example.ts.net'), null);
  assert.equal(cleanTarget('https://board.example.ts.net/api'), null);
  assert.equal(cleanTarget('board'), null);
});

test('B is known by T3 Code\'s environment id when it has one, else a saved sender id', (t) => {
  const dir = tempDir(t, 'identity');
  const env = { T3_HOME: path.join(dir, 't3'), T3_BOARD_MACHINE_NAME: 'Test Mac B' };
  const made = machineIdentity(env);
  assert.match(made.id, /^sender-[0-9a-f-]{36}$/);
  assert.equal(made.name, 'Test Mac B');
  assert.equal(machineIdentity(env, { machine: made }).id, made.id, 'the saved one is kept');
  fs.mkdirSync(path.join(dir, 't3', 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(dir, 't3', 'userdata', 'environment-id'), `${MAC_B.id}\n`);
  assert.equal(machineIdentity(env, { machine: made }).id, MAC_B.id);
  fs.writeFileSync(path.join(dir, 't3', 'userdata', 'environment-id'), 'bad id!\n');
  assert.match(machineIdentity(env).id, /^sender-/);
});

test('no token from the Keychain (it did not answer at login): run exits non-zero, so launchd tries again', async (t) => {
  const dir = tempDir(t, 'no-token');
  const boardHome = path.join(dir, 'board-home');
  fs.mkdirSync(boardHome, { recursive: true });
  fs.writeFileSync(path.join(boardHome, 'sender.json'), JSON.stringify({ version: 1, target: TARGET, machine: MAC_B, board: { name: 'Board Mac' } }));
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'sender.mjs');
  // A stand-in for `security` that finds nothing, as when securityd is not up yet; HOME is the temp folder.
  const env = { HOME: dir, T3_BOARD_HOME: boardHome, T3_HOME: path.join(dir, 't3'), T3_BOARD_SECURITY: '/usr/bin/false', PATH: '/usr/bin:/bin' };
  const run = () => new Promise((resolve) => execFile(process.execPath, [script, 'run'], { env, timeout: 15_000 }, (error) => resolve(error ? error.code : 0)));
  assert.notEqual(await run(), 0, 'KeepAlive { SuccessfulExit: false } restarts only a run that failed');
  const state = JSON.parse(fs.readFileSync(path.join(boardHome, 'sender-state.json'), 'utf8'));
  assert.match(state.lastError, /no token in the Keychain/);
  assert.equal(state.removed, false);
  assert.notEqual(await run(), 0);
  const lines = fs.readFileSync(path.join(boardHome, 'logs', 'sender.log'), 'utf8').trim().split('\n');
  assert.equal(lines.filter((line) => /no token in the Keychain/.test(line)).length, 1, 'one log line per change of state, not one per try');
});

// ---------- Settle on B: the board asks through B's wait; B carries it out with T3 Code's own API ----------

test('checkOrganizeJob: only settle and unsettle, 1 to 50 plain ids', () => {
  assert.equal(checkOrganizeJob({ action: 'settle', ids: ['t-1'] }), null);
  assert.equal(checkOrganizeJob({ action: 'unsettle', ids: Array.from({ length: 50 }, (_, i) => `t-${i}`) }), null);
  for (const action of ['rename', 'retitle', 'pin', 'unpin', 'send', 'start', 'project.add', undefined, 'SETTLE']) {
    assert.match(checkOrganizeJob({ action, ids: ['t-1'] }), /only Settle and Unsettle/, String(action));
  }
  assert.match(checkOrganizeJob({ action: 'settle', ids: Array.from({ length: 51 }, (_, i) => `t-${i}`) }), /at most 50/);
  assert.match(checkOrganizeJob({ action: 'settle', ids: [] }), /no sessions/);
  assert.match(checkOrganizeJob({ action: 'settle', ids: 'all' }), /no sessions/);
  assert.match(checkOrganizeJob({ action: 'settle', ids: ['ok', 7] }), /not a session id/);
  assert.match(checkOrganizeJob({ action: 'settle', ids: ['a\nb'] }), /not a session id/);
  assert.match(checkOrganizeJob({ action: 'settle', ids: ['x'.repeat(201)] }), /not a session id/);
  assert.match(checkOrganizeJob(null), /not a request/);
});

/** B's T3 Code as t3actions sees it, all stand-ins: a `t3` command file, a runtime file, run / fetch / dispatch fakes. */
function fakeT3OnB(t, { refuse = [] } = {}) {
  const home = tempDir(t, 'b-t3');
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(home, 'bin', 't3'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(home, 'userdata', 'server-runtime.json'), JSON.stringify({ port: 45999 }));
  const calls = { run: [], dispatch: [] };
  const actions = createT3Actions({
    t3Home: home,
    run: async (file, args) => { calls.run.push(args); return args[2] === 'issue' ? JSON.stringify({ sessionId: 'sess-b', token: 'fake-b-token' }) : ''; },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ticket: 'ticket-b' }) }),
    dispatch: async ({ commands }) => { calls.dispatch.push(commands); return new Map(commands.map((command) => [command.threadId, refuse.includes(command.threadId) ? 'still running background commands' : true])); },
  });
  return { actions, calls };
}

/** B's T3 Code as the board reads it (a stand-in of t3remote): the sessions B settles. */
function bRemote(rows) {
  const remote = {
    url: 'https://b.example.ts.net', environmentId: MAC_B.id, name: 'Test Mac B', refreshes: 0,
    threadRows: () => rows, projects: () => [], status: () => ({ ok: true, error: null, refreshedAt: null, expiresAt: null }),
    onChange: () => () => {}, start() {}, close() {}, refresh: async () => { remote.refreshes += 1; },
  };
  return remote;
}

function farRowOf(id) {
  const at = new Date(Date.now() - 600_000).toISOString();
  return {
    id, projectId: 'p-b', title: `B ${id}`, createdAt: at, updatedAt: at, branch: null, worktreePath: null, model: 'm',
    parentThreadId: null, rootThreadId: id, relationship: null, forkedFromThreadId: null, settledOverride: null, settledAt: null,
    snoozedUntil: null, pinnedAt: null, lastVisitedAt: null, pullRequests: [], runStatus: 'completed', runRequestedAt: at,
    runStartedAt: at, runCompletedAt: at, runFailureClass: null, liveRunStatus: null, liveRunRequestedAt: null, oldestQueuedAt: null,
    runCount: 1, pendingInputCount: 0, pendingApprovalCount: 0, pendingQuestion: null, itemCount: 1, lastItemAt: at,
    pendingBackgroundCount: 0, subagentTotal: 0, subagentLive: 0, lastUserText: null, lastUserAt: at, lastAssistantText: null,
    lastAssistantTail: null, lastAssistantAt: at,
  };
}

test('Settle of B\'s T3 Code sessions from the board: B\'s sender runs it with a 2-minute token, revokes it, logs one line', async (t) => {
  const dir = tempDir(t, 'far-settle');
  const fixture = buildFixture(path.join(dir, 't3'));
  const remote = bRemote([farRowOf('b-t3-1'), farRowOf('b-t3-2')]);
  const board = await startServer({
    port: 0, t3Home: fixture.t3Home, boardHome: path.join(dir, 'board'), noIntegrations: true, pollMs: 25, remote: A, localName: 'Board Mac',
    remotes: [remote], senders: openSenders({ home: path.join(dir, 'senders'), waitMs: 2000 }),
  });
  t.after(() => board.close());
  const { body: code } = await json(board.url, '/api/senders/code', { method: 'POST', body: {} });
  const joined = await tailnetFetch(() => board.url)(`${TARGET}/api/push/join`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-t3-board': '1' },
    body: JSON.stringify({ protocol: 1, code: code.code, machine: MAC_B, ips: [] }),
  });
  const { token } = await joined.json();
  const t3 = fakeT3OnB(t, { refuse: ['b-t3-2'] });
  const lines = [];
  const sender = openSender({ target: TARGET, machine: MAC_B, token, claude: standIn(), fetchImpl: tailnetFetch(() => board.url), timing: FAST, actions: t3.actions, log: (line) => lines.push(line) });
  t.after(() => sender.stop());
  await sender.start();
  // Its waits say it can: the page may offer Settle for B's sessions.
  const ready = await until(async () => {
    const machine = (await json(board.url, '/api/state')).body.machines.find((item) => item.id === MAC_B.id);
    return machine?.settle?.ok ? machine : null;
  });
  assert.deepEqual(ready.settle, { ok: true, why: null });

  const result = await json(board.url, '/api/threads/organize', { method: 'POST', body: { ids: ['b-t3-1', 'b-t3-2'], action: 'settle' } });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { action: 'settle', done: ['b-t3-1'], failed: ['b-t3-2'], reasons: { 'b-t3-2': 'still running background commands' } });
  assert.deepEqual(t3.calls.dispatch.map((commands) => commands.map((command) => [command.type, command.threadId])), [[['thread.settle', 'b-t3-1'], ['thread.settle', 'b-t3-2']]]);
  const issue = t3.calls.run[0];
  assert.deepEqual(issue.slice(0, 3), ['auth', 'session', 'issue']);
  assert.ok(issue.join(' ').includes('--scope orchestration:operate --ttl 2m'));
  assert.deepEqual(t3.calls.run.at(-1), ['auth', 'session', 'revoke', 'sess-b']);
  assert.ok(remote.refreshes >= 1, 'the board read B\'s list again');
  const organized = lines.filter((line) => line.startsWith('organize:'));
  assert.deepEqual(organized, ['organize: settle 2 sessions: 1 done, 1 not']);
  assert.ok(!lines.join('\n').includes('fake-b-token'), 'no token in the log');
});

test('the sender carries out only settle and unsettle of at most 50, says what it can, and answers every request', async (t) => {
  const asked = [];
  const posted = [];
  const waits = [];
  let sender;
  const actions = {
    status: () => ({ ok: true, error: null }),
    organize: async (ids, action) => { asked.push({ ids, action }); return { action, done: ids, failed: [] }; },
  };
  const jobs = [
    { reqId: 'r1', action: 'rename', ids: ['t-1'] },
    { reqId: 'r2', action: 'settle', ids: Array.from({ length: 51 }, (_, i) => `t-${i}`) },
    { reqId: 'r3', action: 'unsettle', ids: ['t-1', 't-2'] },
    { reqId: 'bad id!', action: 'settle', ids: ['t-3'] },
    { reqId: 'r4', action: 'send', ids: ['t-1'], message: 'rm -rf' },
  ];
  const fetchImpl = async (url, { body }) => {
    const route = url.split('/').pop();
    const sent = JSON.parse(body);
    if (route === 'wait') waits.push(sent);
    if (route === 'organize') { posted.push(sent); if (posted.length === 4) setTimeout(() => sender.stop(), 10); }
    const answer = route === 'wait' && waits.length === 1 ? { organize: jobs } : route === 'rows' ? { ok: true } : {};
    if (route === 'wait' && waits.length > 1) await sleep(30);
    return { status: 200, ok: true, json: async () => answer };
  };
  const lines = [];
  sender = openSender({ target: TARGET, machine: MAC_B, token: 'A'.repeat(43), claude: standIn(), fetchImpl, timing: FAST, actions, log: (line) => lines.push(line) });
  await sender.start();
  await sender.done;
  assert.deepEqual(waits[0].can, ['organize']);
  assert.deepEqual(waits[0].t3, { ok: true, error: null });
  assert.deepEqual(asked, [{ ids: ['t-1', 't-2'], action: 'unsettle' }], 'only the one allowed request reached T3 Code');
  const byId = Object.fromEntries(posted.map((item) => [item.reqId, item]));
  assert.deepEqual(Object.keys(byId).sort(), ['r1', 'r2', 'r3', 'r4'], 'a request with a bad id is dropped; every other is answered');
  assert.match(byId.r1.error, /only Settle and Unsettle/);
  assert.match(byId.r2.error, /at most 50/);
  assert.match(byId.r4.error, /only Settle and Unsettle/);
  assert.deepEqual([byId.r3.done, byId.r3.failed], [['t-1', 't-2'], []]);
  assert.equal(lines.filter((line) => line.startsWith('organize:')).length, 4, 'one log line per request');

  // Without T3 Code actions (no T3 Code on that Mac) it says nothing about settling, and refuses any request.
  const plainWaits = [];
  let plainPosted = null;
  let other;
  const plainFetch = async (url, { body }) => {
    const route = url.split('/').pop();
    const sent = JSON.parse(body);
    if (route === 'wait') plainWaits.push(sent);
    if (route === 'organize') { plainPosted = sent; setTimeout(() => other.stop(), 10); }
    const answer = route === 'wait' && plainWaits.length === 1 ? { organize: [{ reqId: 'r9', action: 'settle', ids: ['t-1'] }] } : {};
    if (route === 'wait' && plainWaits.length > 1) await sleep(30);
    return { status: 200, ok: true, json: async () => answer };
  };
  other = openSender({ target: TARGET, machine: MAC_B, token: 'A'.repeat(43), claude: standIn(), fetchImpl: plainFetch, timing: FAST });
  await other.start();
  await other.done;
  assert.equal(plainWaits[0].can, undefined);
  assert.match(plainPosted.error, /does not settle/);
});

test('the sender says when T3 Code on its Mac cannot be asked', async (t) => {
  const waits = [];
  let sender;
  const fetchImpl = async (url, { body }) => {
    if (url.endsWith('/wait')) { waits.push(JSON.parse(body)); sender.stop(); }
    return { status: 200, ok: true, json: async () => ({}) };
  };
  const actions = { status: () => ({ ok: false, error: 'T3 Code is not running' }), organize: async () => { throw new Error('never'); } };
  sender = openSender({ target: TARGET, machine: MAC_B, token: 'A'.repeat(43), claude: standIn(), fetchImpl, timing: FAST, actions });
  await sender.start();
  await sender.done;
  assert.deepEqual(waits[0].t3, { ok: false, error: 'T3 Code is not running' });
});
