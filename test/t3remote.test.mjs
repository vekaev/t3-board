// The reader for another computer's T3 Code, against a made-up API answer. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanMachineUrl, openRemote, rowsFromShell } from '../server/t3remote.mjs';
import { deriveThread } from '../server/derive.mjs';

const NOW = Date.parse('2030-03-01T12:00:00.000Z');
const ago = (minutes) => new Date(NOW - minutes * 60000).toISOString();
const ENV = 'env-other-0001';

function shellThread(id, extra = {}) {
  return {
    id, projectId: 'p-far', title: `Session ${id}`, modelSelection: { model: 'model-x' }, branch: null, worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id }, pullRequests: [],
    latestRunId: `run:thread:${id}:ordinal:2`, latestRunRequestedAt: ago(30), latestRunStartedAt: ago(30), latestRunCompletedAt: ago(20),
    activeRunId: null, activityRunStatus: null, activityRunStartedAt: null, status: 'completed', lastErrorClass: null,
    pendingRuntimeRequest: null, pendingBackgroundTasks: [], latestUserAuthoredMessageAt: ago(31), itemCount: 12,
    createdAt: ago(600), updatedAt: ago(20), archivedAt: null, deletedAt: null,
    settledOverride: null, settledAt: null, snoozedUntil: null, pinnedAt: null, lastVisitedAt: ago(10),
    ...extra,
  };
}

function sampleShell() {
  return {
    snapshotSequence: 41,
    projects: [{ id: 'p-far', title: 'far-project', workspaceRoot: '/work/far', pinnedAt: null, archivedAt: null }, { id: 'p-old', title: 'old', archivedAt: ago(5) }],
    threads: [
      shellThread('ready'),
      shellThread('working', { status: 'running', activeRunId: 'run:x', activityRunStatus: 'running', activityRunStartedAt: ago(2), latestRunCompletedAt: null }),
      shellThread('asks', { pendingRuntimeRequest: { id: 'r1', kind: 'user_input', createdAt: ago(3), blocking: true } }),
      shellThread('approve', { pendingRuntimeRequest: { id: 'r2', kind: 'approval', createdAt: ago(3), blocking: true } }),
      shellThread('settled', { settledOverride: 'settled', settledAt: ago(100) }),
      shellThread('never-ran', { status: 'idle', latestRunId: null, latestRunRequestedAt: null, latestRunStartedAt: null, latestRunCompletedAt: null }),
      shellThread('fork', { lineage: { parentThreadId: 'ready', relationshipToParent: 'fork', rootThreadId: 'ready' } }),
      shellThread('with-pr', { pullRequests: [{ host: 'github.com', repository: 'org/repo', number: 7, url: 'https://github.com/org/repo/pull/7', source: 'branch', snapshot: { state: 'open', title: 'A change', isDraft: false, checksState: 'passing', reviewDecision: 'approved', mergeability: 'mergeable', headBranch: 'me/web-12-thing', syncedAt: ago(4) } }] }),
      shellThread('waits', { pendingBackgroundTasks: [{ taskId: 'b1', awaited: true }, { taskId: 'b2', awaited: false }] }),
      shellThread('side-task-only', { pendingBackgroundTasks: [{ taskId: 'b3', awaited: false }] }),
      shellThread('parent'),
      shellThread('child', { status: 'running', activeRunId: 'run:c', lineage: { parentThreadId: 'parent', relationshipToParent: 'subagent', rootThreadId: 'parent' } }),
      shellThread('side', { lineage: { parentThreadId: 'ready', relationshipToParent: null, rootThreadId: 'ready', sideChat: true } }),
      shellThread('archived', { archivedAt: ago(1) }),
      shellThread('deleted', { deletedAt: ago(1) }),
    ],
  };
}

test('the API list becomes rows the status rules understand', () => {
  const rows = rowsFromShell(sampleShell());
  assert.deepEqual(rows.map((row) => row.id), ['ready', 'working', 'asks', 'approve', 'settled', 'never-ran', 'fork', 'with-pr', 'waits', 'side-task-only', 'parent'],
    'subagents, side chats, archived and deleted sessions are left out');
  const derived = Object.fromEntries(rows.map((row) => [row.id, deriveThread(row, { now: NOW, environmentId: ENV })]));
  assert.equal(derived.ready.status, 'ready');
  assert.equal(derived.working.status, 'working');
  assert.equal(derived.asks.status, 'input');
  assert.equal(derived.approve.status, 'approval');
  assert.equal(derived.settled.section, 'settled');
  assert.equal(derived['never-ran'].status, 'idle');
  assert.equal(derived.waits.status, 'waiting');
  assert.equal(derived['side-task-only'].status, 'ready', 'a task nobody waits for does not hold the session');
  assert.equal(derived.parent.status, 'waiting', 'a live helper session holds its parent');
  assert.equal(derived.fork.isFork, true);
  assert.equal(derived.ready.stuck, null, 'no "got no answer" alarm without message times');
  assert.equal(derived.ready.openUrl, `t3code://threads/${ENV}/ready`);
  assert.equal(derived.ready.runCount ?? rows[0].runCount, 3);
  assert.deepEqual([derived['with-pr'].prs[0].number, derived['with-pr'].prs[0].state, derived['with-pr'].prs[0].checks], [7, 'open', 'passing']);
  assert.equal(rows[0].lastUserText, null);
  assert.deepEqual(rowsFromShell(null), []);
  assert.deepEqual(rowsFromShell({ threads: 'x' }), []);
});

test('addresses are cleaned to an origin', () => {
  assert.equal(cleanMachineUrl(' https://mac-2.example-tailnet.ts.net/some/path?x=1 '), 'https://mac-2.example-tailnet.ts.net');
  assert.equal(cleanMachineUrl('http://100.64.0.9:3773'), 'http://100.64.0.9:3773');
  assert.equal(cleanMachineUrl('ftp://x'), null);
  assert.equal(cleanMachineUrl('https://user:pw@host.example'), null);
  assert.equal(cleanMachineUrl('not an address'), null);
  assert.throws(() => openRemote({ url: 'nope', token: 't' }), /web address/);
});

function fakeApi({ shell = sampleShell(), identity = { environmentId: ENV, label: 'Far Mac', orchestrationProtocolVersion: 2 }, listStatus = 200 } = {}) {
  const api = { calls: [], shell, identity, listStatus };
  api.fetch = async (url, init = {}) => {
    const path = url.replace('https://far.example-tailnet.ts.net', '');
    api.calls.push({ path, auth: init.headers?.authorization ?? null, protocol: init.headers?.['x-t3-orchestration-protocol'] ?? null });
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    if (path === '/.well-known/t3/environment') return json(200, api.identity);
    if (path.startsWith('/api/orchestration/shell')) return json(api.listStatus, api.shell);
    if (path === '/api/auth/session') return json(200, { expiresAt: '2030-03-20T00:00:00.000Z' });
    return json(404, {});
  };
  return api;
}

test('a computer is read with its token, and changes are announced once', async () => {
  const api = fakeApi();
  let asked = 0;
  const remote = openRemote({ url: 'https://far.example-tailnet.ts.net/', token: async () => { asked += 1; return 'secret-token-value'; }, fetchImpl: api.fetch, clock: () => NOW });
  let changes = 0;
  remote.onChange(() => { changes += 1; });
  assert.equal(remote.status().ok, false);
  assert.equal(remote.name, 'far', 'before the first read: the first part of the address');
  await remote.refresh();
  assert.deepEqual(remote.status(), { ok: true, error: null, refreshedAt: new Date(NOW).toISOString(), expiresAt: '2030-03-20T00:00:00.000Z', live: false });
  assert.equal(remote.environmentId, ENV);
  assert.equal(remote.name, 'Far Mac');
  assert.equal(remote.threadRows().length, 11);
  assert.deepEqual(remote.projects(), [{ id: 'p-far', title: 'far-project', workspaceRoot: '/work/far', pinned: false }]);
  assert.equal(changes, 1);
  const list = api.calls.find((call) => call.path.startsWith('/api/orchestration/shell'));
  assert.deepEqual([list.auth, list.protocol], ['Bearer secret-token-value', '2']);
  assert.equal(api.calls.find((call) => call.path === '/.well-known/t3/environment').auth, null, 'the name is asked without the token');

  await remote.refresh();
  assert.equal(changes, 1, 'the same snapshot is not a change');
  api.shell = { ...sampleShell(), snapshotSequence: 42 };
  await remote.refresh();
  assert.equal(changes, 2);
  assert.equal(asked, 3, 'the token is read at each try');
  remote.close();
});

test('a refused token, a missing token and a wrong kind of server are said in plain words; old data stays', async () => {
  const api = fakeApi();
  const remote = openRemote({ url: 'https://far.example-tailnet.ts.net', token: 'secret-token-value', fetchImpl: api.fetch, clock: () => NOW });
  await remote.refresh();
  api.listStatus = 401;
  await remote.refresh();
  assert.equal(remote.status().ok, false);
  assert.match(remote.status().error, /access token was refused/);
  assert.ok(!remote.status().error.includes('secret-token-value'));
  assert.equal(remote.threadRows().length, 11, 'what was read last is kept');

  const none = openRemote({ url: 'https://far.example-tailnet.ts.net', token: async () => null, fetchImpl: api.fetch });
  await none.refresh();
  assert.match(none.status().error, /no access token saved/);

  const old = openRemote({ url: 'https://far.example-tailnet.ts.net', token: 't', fetchImpl: fakeApi({ identity: { environmentId: ENV, orchestrationProtocolVersion: 1 } }).fetch });
  await old.refresh();
  assert.match(old.status().error, /too old or too new/);

  const down = openRemote({ url: 'https://far.example-tailnet.ts.net', token: 't', fetchImpl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); } });
  await down.refresh();
  assert.match(down.status().error, /could not connect/);
});

// ---------- one session's conversation, and live changes ----------

import { detailFromProjection } from '../server/t3remote.mjs';

function sampleProjection() {
  const item = (position, fields) => ({ position, visibility: 'local', item: { id: `i${position}`, nodeId: `n${position}`, status: 'completed', startedAt: '2030-03-01T10:00:00.000Z', updatedAt: '2030-03-01T10:01:00.000Z', ...fields } });
  return {
    hasMoreHistory: true,
    projection: {
      visibleTurnItems: [
        item(3, { type: 'command_execution', input: 'ls' }),
        item(0, { type: 'user_message', text: 'Make the tests pass', createdBy: 'user' }),
        item(1, { type: 'reasoning', text: 'thinking' }),
        item(2, { type: 'assistant_message', text: 'Looking at the failures now' }),
        item(4, { type: 'dynamic_tool', toolName: 'device_open' }),
        item(5, { type: 'command_execution' }),
        item(6, { type: 'checkpoint' }),
        item(7, { type: 'user_message', text: 'Context handed over', createdBy: 'agent' }),
        item(8, { type: 'user_input_request', questions: [{ header: 'Pick', question: 'Which branch?', options: [{ label: 'main', description: 'the default' }] }] }),
        item(9, { type: 'assistant_message', text: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 here' }),
      ],
      runs: [
        { status: 'completed', startedAt: '2030-03-01T10:00:00.000Z', completedAt: '2030-03-01T10:00:30.000Z' },
        { status: 'failed', startedAt: '2030-03-01T11:00:00.000Z', completedAt: '2030-03-01T11:00:10.000Z' },
        { status: 'running', startedAt: '2030-03-01T12:00:00.000Z', completedAt: null },
      ],
      providerTurns: [{ turnTokenUsage: { inputTokens: 100, outputTokens: 20 } }, { turnTokenUsage: { inputTokens: 5, outputTokens: 1 } }, {}],
      runtimeRequests: [
        { kind: 'user_input', status: 'pending', nodeId: 'n8', createdAt: '2030-03-01T12:00:00.000Z' },
        { kind: 'approval', status: 'pending', nodeId: 'nope', createdAt: '2030-03-01T12:01:00.000Z' },
        { kind: 'user_input', status: 'resolved', nodeId: 'n8' },
        { kind: 'auth_refresh', status: 'pending' },
      ],
      subagents: [{ title: 'Check the docs', status: 'completed', progress: null }, { title: 'Run the build', status: 'running', progress: '2 of 5' }],
      messages: [
        { role: 'user', createdBy: 'user', text: 'Make the tests pass', createdAt: '2030-03-01T10:00:00.000Z' },
        { role: 'user', createdBy: 'agent', text: 'Context handed over', createdAt: '2030-03-01T11:30:00.000Z' },
        { role: 'assistant', text: 'First answer', createdAt: '2030-03-01T10:01:00.000Z' },
        { role: 'assistant', text: '**Done.**\n\n- fixed the parser\n- token ghp_abcdefghijklmnopqrstuvwxyz0123456789', createdAt: '2030-03-01T12:00:00.000Z' },
      ],
    },
  };
}

test('a session from another computer reads like a local one: tools folded, reasoning left out, secrets masked', () => {
  const mask = (text) => text.replace(/ghp_\w+/g, '••••');
  const detail = detailFromProjection(sampleProjection(), { mask });
  assert.deepEqual(detail.timeline.map((entry) => [entry.kind, entry.text]), [
    ['user', 'Make the tests pass'],
    ['assistant', 'Looking at the failures now'],
    ['tools', 'Bash ×2, device_open'],
    ['notice', 'Context handed over'],
    ['question', 'Which branch?'],
    ['assistant', 'token •••• here'],
  ]);
  assert.deepEqual(detail.runs, { count: 3, failed: 1, workSeconds: 40, lastError: null });
  assert.deepEqual(detail.tokens, { input: 105, output: 21 });
  assert.deepEqual(detail.pendingQuestions.map((q) => [q.header, q.question, q.options.length]), [['Pick', 'Which branch?', 1], ['Approval', 'Waiting for your approval', 0]]);
  assert.deepEqual(detail.subagents.map((agent) => [agent.title, agent.done, agent.total, agent.progress]), [['Check the docs', 1, 1, null], ['Run the build', 0, 1, '2 of 5']]);
  assert.equal(detail.partial, true);
  assert.equal(detail.lastWords.user.text, 'Make the tests pass', 'an agent notice in the user role is not my message');
  assert.equal(detail.lastWords.agent.text, '**Done.**\n\n- fixed the parser\n- token ••••');
  assert.equal(detail.lastWords.agent.cut, false);
});

test('an odd or empty answer gives an empty conversation, not a crash', () => {
  for (const answer of [null, {}, { projection: { visibleTurnItems: [null, { item: null }, { item: { type: 5 } }] } }]) {
    const detail = detailFromProjection(answer);
    assert.deepEqual([detail.timeline, detail.pendingQuestions, detail.subagents, detail.runs.count, detail.partial], [[], [], [], 0, false]);
  }
});

test('one session is read with the token; a session that computer does not know is null', async () => {
  const api = fakeApi();
  const inner = api.fetch;
  api.fetch = async (url, init) => {
    if (url.includes('/api/orchestration/threads/known')) {
      api.calls.push({ path: url, auth: init.headers?.authorization ?? null });
      return { ok: true, status: 200, json: async () => sampleProjection() };
    }
    return inner(url, init);
  };
  const remote = openRemote({ url: 'https://far.example-tailnet.ts.net', token: 'tok', fetchImpl: api.fetch, clock: () => NOW, live: false });
  const detail = await remote.detail('known');
  assert.equal(detail.timeline[0].text, 'Make the tests pass');
  assert.match(api.calls.at(-1).path, /\/api\/orchestration\/threads\/known\/bounded$/);
  assert.equal(api.calls.at(-1).auth, 'Bearer tok');
  assert.equal(await remote.detail('unknown'), null);
  remote.close();
});

// A WebSocket stand-in: the test plays T3 Code's side.
function fakeSockets() {
  const made = [];
  class FakeSocket {
    constructor(url) { this.url = url; this.sent = []; made.push(this); setTimeout(() => this.onopen?.(), 0); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { if (this.closed) return; this.closed = true; this.onclose?.({ code: 1000 }); }
    push(message) { this.onmessage?.({ data: JSON.stringify(message) }); }
  }
  return { FakeSocket, made };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('live: a change over there is fetched at once; the first list does not count; a dropped line comes back', async () => {
  const api = fakeApi();
  const inner = api.fetch;
  let tickets = 0;
  api.fetch = async (url, init) => {
    if (url.endsWith('/api/auth/websocket-ticket/rpc')) {
      tickets += 1;
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.authorization, 'Bearer tok');
      return { ok: true, status: 200, json: async () => ({ ticket: `t${tickets}`, expiresAt: null }) };
    }
    return inner(url, init);
  };
  const { FakeSocket, made } = fakeSockets();
  const remote = openRemote({ url: 'https://far.example-tailnet.ts.net', token: 'tok', fetchImpl: api.fetch, clock: Date.now, pollMs: 3600000, WebSocketImpl: FakeSocket });
  remote.start();
  await tick(20);
  assert.equal(made.length, 1);
  assert.equal(made[0].url, 'wss://far.example-tailnet.ts.net/ws?orchestrationProtocol=2&wsTicket=t1');
  assert.deepEqual(made[0].sent.map((message) => message.tag), ['orchestration.subscribeShell']);
  const lists = () => api.calls.filter((call) => call.path.startsWith('/api/orchestration/shell')).length;
  const before = lists();
  made[0].push({ _tag: 'Chunk', requestId: '1', values: [{ kind: 'snapshot', snapshot: {} }] });
  assert.equal(remote.status().live, true);
  await tick(500);
  assert.equal(lists(), before, 'the first chunk is the list as it is: nothing to fetch');
  made[0].push({ _tag: 'Chunk', requestId: '1', values: [{ kind: 'event' }] });
  made[0].push({ _tag: 'Chunk', requestId: '1', values: [{ kind: 'event' }] });
  await tick(600);
  assert.equal(lists(), before + 1, 'two changes in a row: one fetch');
  made[0].close();
  assert.equal(remote.status().live, false);
  await tick(2300);
  assert.equal(made.length, 2, 'the line is opened again');
  remote.close();
  await tick(10);
  assert.equal(made[1].closed, true);
});

test('a fresh read waits for the one already running, then reads again: a change made meanwhile is seen', async () => {
  const api = fakeApi();
  const plain = api.fetch;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let shellReads = 0;
  api.fetch = async (url, init) => {
    if (url.includes('/api/orchestration/shell')) {
      shellReads += 1;
      // The first read is slow and answers with the list from before the change.
      if (shellReads === 1) { const before = structuredClone(api.shell); await gate; return { ok: true, status: 200, json: async () => before }; }
    }
    return plain(url, init);
  };
  const remote = openRemote({ url: 'https://far.example-tailnet.ts.net/', token: async () => 'secret-token-value', fetchImpl: api.fetch, clock: () => NOW });
  const older = remote.refresh();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(remote.refresh(), older, 'a plain refresh joins the read already running');
  // Meanwhile the session is settled there.
  api.shell = { ...api.shell, threads: api.shell.threads.map((thread) => (thread.id === 'ready' ? { ...thread, settledOverride: 'settled', settledAt: ago(0) } : thread)) };
  const fresh = remote.refresh({ fresh: true });
  assert.equal(remote.refresh({ fresh: true }), fresh, 'two fresh asks share one follow-up read');
  release();
  await fresh;
  assert.equal(shellReads, 2);
  assert.equal(remote.threadRows().find((row) => row.id === 'ready').settledOverride, 'settled');
  await remote.refresh({ fresh: true });
  assert.equal(shellReads, 3, 'nothing running: a fresh read is a plain read');
  remote.close();
});
