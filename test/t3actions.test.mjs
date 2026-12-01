// The settle path against fakes: no real T3, no real token, no socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createT3Actions, buildCommand, parseIssued, parseStarted, isRefName, refusalReason } from '../server/t3actions.mjs';

const FAKE_TOKEN = 'fake-token-for-tests';

const made = [];
test.after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

function fakeHome({ cli = true, runtime = { port: 45123 } } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 't3-actions-'));
  made.push(home);
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, 'userdata'), { recursive: true });
  if (cli) fs.writeFileSync(path.join(home, 'bin', 't3'), '#!/bin/sh\n');
  if (runtime) fs.writeFileSync(path.join(home, 'userdata', 'server-runtime.json'), JSON.stringify(runtime));
  return home;
}

function harness({ answers = () => true, ticketOk = true, home = fakeHome() } = {}) {
  const calls = { run: [], fetch: [], dispatch: [] };
  const actions = createT3Actions({
    t3Home: home,
    run: async (file, args) => {
      calls.run.push(args);
      if (args[2] === 'issue') return JSON.stringify({ sessionId: 'sess-1', token: FAKE_TOKEN });
      return '';
    },
    fetchImpl: async (url, init) => {
      calls.fetch.push({ url, init });
      return { ok: ticketOk, json: async () => ({ ticket: 'ticket-1' }) };
    },
    dispatch: async (input) => {
      calls.dispatch.push(input);
      return new Map(input.commands.map((command) => [command.threadId, answers(command)]));
    },
  });
  return { actions, calls };
}

test('settle sends one settle command per session and revokes the token', async () => {
  const { actions, calls } = harness();
  const result = await actions.organize(['a', 'b', 'a'], 'settle');
  assert.deepEqual(result, { action: 'settle', done: ['a', 'b'], failed: [] });
  assert.equal(calls.dispatch.length, 1);
  assert.equal(calls.dispatch[0].port, 45123);
  assert.deepEqual(calls.dispatch[0].commands.map((c) => [c.type, c.threadId]), [['thread.settle', 'a'], ['thread.settle', 'b']]);
  assert.notEqual(calls.dispatch[0].commands[0].commandId, calls.dispatch[0].commands[1].commandId);
  const issue = calls.run[0];
  assert.deepEqual(issue.slice(0, 3), ['auth', 'session', 'issue']);
  assert.deepEqual(issue.slice(issue.indexOf('--scope'), issue.indexOf('--scope') + 2), ['--scope', 'orchestration:operate']);
  assert.deepEqual(issue.slice(issue.indexOf('--ttl'), issue.indexOf('--ttl') + 2), ['--ttl', '2m']);
  assert.deepEqual(calls.run.at(-1), ['auth', 'session', 'revoke', 'sess-1']);
  assert.equal(calls.fetch[0].url, 'http://127.0.0.1:45123/api/auth/websocket-ticket/rpc');
});

test('unsettle carries the user reason', () => {
  assert.deepEqual(buildCommand('unsettle', 't', 'c'), { type: 'thread.unsettle', commandId: 'c', threadId: 't', reason: 'user' });
  assert.deepEqual(buildCommand('settle', 't', 'c'), { type: 'thread.settle', commandId: 'c', threadId: 't' });
});

test('a refused session is reported as failed, the rest as done', async () => {
  const { actions } = harness({ answers: (command) => command.threadId !== 'bad' });
  const result = await actions.organize(['ok', 'bad'], 'settle');
  assert.deepEqual(result, { action: 'settle', done: ['ok'], failed: ['bad'] });
});

test("T3 Code's reason for a refusal comes back with the failed session", async () => {
  const why = 'Thread bad is still running background agents or commands, and settling would end them.';
  const { actions } = harness({ answers: (command) => (command.threadId === 'bad' ? why : true) });
  const result = await actions.organize(['ok', 'bad'], 'settle');
  assert.deepEqual(result, { action: 'settle', done: ['ok'], failed: ['bad'], reasons: { bad: why } });
});

test('the refusal reason is read from the Exit frame', () => {
  const exit = { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'OrchestrationV2DispatchCommandError', message: ' Busy. ' } }] };
  assert.equal(refusalReason(exit), 'Busy.');
  assert.equal(refusalReason({ _tag: 'Failure', cause: [{ _tag: 'Die' }] }), '');
  assert.equal(refusalReason(undefined), '');
});

test('the token is revoked even when T3 refuses the ticket, and never shows in the error', async () => {
  const { actions, calls } = harness({ ticketOk: false });
  await assert.rejects(actions.organize(['a'], 'settle'), (error) => {
    assert.equal(error.status, 502);
    assert.ok(!error.message.includes(FAKE_TOKEN));
    return true;
  });
  assert.deepEqual(calls.run.at(-1), ['auth', 'session', 'revoke', 'sess-1']);
  assert.equal(calls.dispatch.length, 0);
});

test('bad input is refused before anything is asked of T3', async () => {
  const { actions, calls } = harness();
  assert.throws(() => actions.organize(['a'], 'archive'), /settle, unsettle, rename, retitle, pin, unpin/);
  assert.throws(() => actions.organize([], 'settle'), /non-empty/);
  assert.throws(() => actions.organize([1], 'settle'), /thread ids/);
  assert.throws(() => actions.organize(Array.from({ length: 51 }, (_, i) => `t${i}`), 'settle'), /at most 50/);
  assert.equal(calls.run.length, 0);
});

test('status says why actions are unavailable', async () => {
  assert.deepEqual(harness().actions.status(), { ok: true, error: null });
  assert.equal(harness({ home: fakeHome({ cli: false }) }).actions.status().ok, false);
  const stopped = harness({ home: fakeHome({ runtime: null }) });
  assert.equal(stopped.actions.status().ok, false);
  await assert.rejects(stopped.actions.organize(['a'], 'settle'), (error) => error.status === 503);
  assert.equal(stopped.calls.run.length, 0);
});

test('calls run one at a time', async () => {
  let running = 0; let peak = 0;
  const home = fakeHome();
  const actions = createT3Actions({
    t3Home: home,
    run: async (file, args) => (args[2] === 'issue' ? JSON.stringify({ sessionId: 's', token: FAKE_TOKEN }) : ''),
    fetchImpl: async () => ({ ok: true, json: async () => ({ ticket: 't' }) }),
    dispatch: async (input) => {
      running += 1; peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
      return new Map(input.commands.map((command) => [command.threadId, true]));
    },
  });
  await Promise.all([actions.organize(['a'], 'settle'), actions.organize(['b'], 'unsettle')]);
  assert.equal(peak, 1);
});

test('the token is found, used and revoked when the command prints other lines around the JSON', async () => {
  const home = fakeHome();
  const runs = [];
  const actions = createT3Actions({
    t3Home: home,
    run: async (file, args) => {
      runs.push(args);
      return args[2] === 'issue' ? `notice: a new version is available\n{"sessionId":"sess-9","token":"${FAKE_TOKEN}"}\ndone\n` : '';
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({ ticket: 't' }) }),
    dispatch: async (input) => new Map(input.commands.map((command) => [command.threadId, true])),
  });
  assert.deepEqual(await actions.organize(['a'], 'settle'), { action: 'settle', done: ['a'], failed: [] });
  assert.deepEqual(runs.at(-1), ['auth', 'session', 'revoke', 'sess-9']);
  assert.equal(parseIssued('no json here'), null);
  assert.equal(parseIssued('{"sessionId":"s"}'), null, 'no token, nothing to use');
  assert.equal(parseIssued('{broken'), null);
});

test('output without a token is a 502 and nothing is sent to T3', async () => {
  const home = fakeHome();
  let dispatched = 0;
  const actions = createT3Actions({
    t3Home: home,
    run: async () => 'something went wrong',
    fetchImpl: async () => ({ ok: true, json: async () => ({ ticket: 't' }) }),
    dispatch: async () => { dispatched += 1; return new Map(); },
  });
  await assert.rejects(actions.organize(['a'], 'settle'), (error) => error.status === 502);
  assert.equal(dispatched, 0);
});

test('a socket that never opened is a 502, and the token is still revoked', async () => {
  const { actions, calls } = (() => {
    const calls = { run: [] };
    const actions = createT3Actions({
      t3Home: fakeHome(),
      run: async (file, args) => { calls.run.push(args); return args[2] === 'issue' ? JSON.stringify({ sessionId: 's1', token: FAKE_TOKEN }) : ''; },
      fetchImpl: async () => ({ ok: true, json: async () => ({ ticket: 't' }) }),
      dispatch: async () => null,
    });
    return { actions, calls };
  })();
  await assert.rejects(actions.organize(['a'], 'settle'), (error) => error.status === 502 && !error.message.includes(FAKE_TOKEN));
  assert.deepEqual(calls.run.at(-1), ['auth', 'session', 'revoke', 's1']);
});

test('a runtime file left by a T3 Code that is gone counts as not running', async () => {
  const dead = harness({ home: fakeHome({ runtime: { port: 45123, pid: 2147483646 } }) });
  assert.deepEqual(dead.actions.status(), { ok: false, error: 'T3 Code is not running' });
  await assert.rejects(dead.actions.organize(['a'], 'settle'), (error) => error.status === 503);
  assert.equal(dead.calls.run.length, 0);
  const alive = harness({ home: fakeHome({ runtime: { port: 45123, pid: process.pid } }) });
  assert.equal(alive.actions.status().ok, true);
});

test('rename sends T3 Code the new name; retitle asks T3 Code to write one itself', async () => {
  assert.deepEqual(buildCommand('rename', 't', 'c', { title: 'New name' }), { type: 'thread.metadata.update', commandId: 'c', threadId: 't', title: 'New name' });
  assert.deepEqual(buildCommand('retitle', 't', 'c'), { type: 'thread.metadata.update', commandId: 'c', threadId: 't', regenerateTitle: true });
  const { actions, calls } = harness();
  assert.deepEqual(await actions.organize(['t1'], 'rename', { title: '  Oven   camera fix ' }), { action: 'rename', done: ['t1'], failed: [] });
  assert.deepEqual(calls.dispatch[0].commands.map((command) => [command.type, command.threadId, command.title]), [['thread.metadata.update', 't1', 'Oven camera fix']]);
  assert.deepEqual(calls.run.at(-1), ['auth', 'session', 'revoke', 'sess-1'], 'the token is revoked after a rename too');
  assert.deepEqual(await actions.organize(['t1', 't2'], 'retitle'), { action: 'retitle', done: ['t1', 't2'], failed: [] });
  assert.ok(calls.dispatch[1].commands.every((command) => command.regenerateTitle === true && !('title' in command)));
});

test('a rename needs one session and a name of at most 200 characters', () => {
  const { actions, calls } = harness();
  assert.throws(() => actions.organize(['t1'], 'rename', { title: '   ' }), /new name/);
  assert.throws(() => actions.organize(['t1'], 'rename'), /new name/);
  assert.throws(() => actions.organize(['t1'], 'rename', { title: 'x'.repeat(201) }), /at most 200/);
  assert.throws(() => actions.organize(['t1', 't2'], 'rename', { title: 'x' }), /one session/);
  assert.equal(calls.run.length, 0);
});

test('send: the text goes to `t3 thread send <id> -` on stdin, once per session; a refused one is reported', async () => {
  const runs = [];
  const actions = createT3Actions({
    t3Home: fakeHome(),
    run: async (file, args, options = {}) => {
      runs.push({ args, input: options.input });
      if (args[2] === 'bad') throw Object.assign(new Error('nope'), { status: 502 });
      return '';
    },
  });
  const result = await actions.send(['t1', 'bad', 't1'], '  What is going on?\n\nKeep it short.  ');
  assert.deepEqual(result, { action: 'send', done: ['t1'], failed: ['bad'] });
  assert.deepEqual(runs.map((r) => r.args), [['thread', 'send', 't1', '-'], ['thread', 'send', 'bad', '-']]);
  assert.equal(runs[0].input, 'What is going on?\n\nKeep it short.', 'the text is on stdin, never in the arguments');
  assert.ok(runs.every((r) => !r.args.some((arg) => arg.includes('What is going on'))));
});

test('send: an empty, too long or badly addressed message is refused before T3 is asked', () => {
  const runs = [];
  const actions = createT3Actions({ t3Home: fakeHome(), run: async (file, args) => { runs.push(args); return ''; } });
  assert.throws(() => actions.send(['t1'], '   '), /message is needed/);
  assert.throws(() => actions.send(['t1'], 'x'.repeat(8001)), /at most 8000/);
  assert.throws(() => actions.send([], 'hi'), /non-empty/);
  assert.throws(() => actions.send(Array.from({ length: 21 }, (_, i) => `t${i}`), 'hi'), /at most 20/);
  assert.equal(runs.length, 0);
});

test('send: T3 Code not running is a 503', async () => {
  const actions = createT3Actions({ t3Home: fakeHome({ runtime: null }), run: async () => '' });
  await assert.rejects(actions.send(['t1'], 'hi'), (error) => error.status === 503);
});

test('pin and unpin are T3 Code\'s own thread.pin and thread.unpin', () => {
  assert.deepEqual(buildCommand('pin', 't', 'c'), { type: 'thread.pin', commandId: 'c', threadId: 't' });
  assert.deepEqual(buildCommand('unpin', 't', 'c'), { type: 'thread.unpin', commandId: 'c', threadId: 't' });
});

test('start: `t3 thread start --json` with the message on stdin; the new id comes back', async () => {
  const runs = [];
  const actions = createT3Actions({
    t3Home: fakeHome(),
    run: async (file, args, options = {}) => { runs.push({ args, input: options.input }); return 'note\n{"threadId":"th_new","projectId":"p1"}\n'; },
  });
  const result = await actions.start({ projectId: 'p1', message: '  Debug audio isolator  ', title: ' Debug   audio ', base: 'main' });
  assert.deepEqual(result, { action: 'start', threadId: 'th_new' });
  assert.deepEqual(runs[0].args, ['thread', 'start', '--json', '--title', 'Debug audio', '--worktree', 'main', 'p1', '-']);
  assert.equal(runs[0].input, 'Debug audio isolator');
  const plain = await actions.start({ projectId: 'p1', message: 'hi' });
  assert.equal(plain.threadId, 'th_new');
  assert.deepEqual(runs[1].args, ['thread', 'start', '--json', 'p1', '-'], 'no title, no worktree: the project folder');
  await actions.start({ projectId: 'p1', message: 'hi', provider: 'claudeAgent', model: 'claude-opus-5-5' });
  assert.deepEqual(runs[2].args, ['thread', 'start', '--json', '--provider', 'claudeAgent', '--model', 'claude-opus-5-5', 'p1', '-']);
});

test('start: a model needs its provider, and odd names never reach the command line', () => {
  const runs = [];
  const actions = createT3Actions({ t3Home: fakeHome(), run: async (file, args) => { runs.push(args); return ''; } });
  assert.throws(() => actions.start({ projectId: 'p1', message: 'hi', model: 'claude-opus-5-5' }), /needs its provider/);
  assert.throws(() => actions.start({ projectId: 'p1', message: 'hi', provider: 'codex' }), /needs its provider/);
  for (const bad of ['--json', 'a b', 'x;rm', '']) {
    assert.throws(() => actions.start({ projectId: 'p1', message: 'hi', provider: 'codex', model: bad || ' ' }), /not allowed/);
  }
  assert.equal(runs.length, 0);
});

test('start: a bad project, message, name or worktree base is refused before T3 is asked', () => {
  const runs = [];
  const actions = createT3Actions({ t3Home: fakeHome(), run: async (file, args) => { runs.push(args); return ''; } });
  assert.throws(() => actions.start({ projectId: 'p1', message: '  ' }), /message is needed/);
  assert.throws(() => actions.start({ projectId: '', message: 'hi' }), /project is needed/);
  assert.throws(() => actions.start({ projectId: '--json', message: 'hi' }), /project is needed/);
  assert.throws(() => actions.start({ projectId: 'p1', message: 'hi', title: 'x'.repeat(201) }), /at most 200/);
  for (const base of ['-rf', 'a b', 'a..b', ';rm']) assert.throws(() => actions.start({ projectId: 'p1', message: 'hi', base }), /worktree base/);
  assert.equal(runs.length, 0);
});

test('start: no id in the answer is an error; T3 Code not running is a 503', async () => {
  const silent = createT3Actions({ t3Home: fakeHome(), run: async () => 'Thread started\n' });
  await assert.rejects(silent.start({ projectId: 'p1', message: 'hi' }), (error) => error.status === 502);
  const off = createT3Actions({ t3Home: fakeHome({ runtime: null }), run: async () => '' });
  await assert.rejects(off.start({ projectId: 'p1', message: 'hi' }), (error) => error.status === 503);
});

test('parseStarted and isRefName', () => {
  assert.equal(parseStarted('{"threadId":"t1"}'), 't1');
  assert.equal(parseStarted('nothing'), null);
  assert.equal(parseStarted('{"threadId":5}'), null);
  for (const ok of ['main', 'origin/main', 'release-1.2', 'v1.0', 'a1b2c3d']) assert.ok(isRefName(ok), ok);
  for (const bad of ['', '-x', 'a b', 'a..b', 'x;y', 'x'.repeat(201)]) assert.ok(!isRefName(bad), bad);
});
