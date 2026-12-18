import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decide, freshMemory, parseTailscaleStatus, serveHasBoard, parseSleepDisabled, appleString, regexEscape,
  probeAll, tick, configFromEnv, RETRY_AFTER_MS, detectT3App, t3UrlFromRuntime, run, answersHttp, t3Running,
} from '../server/keepawake.mjs';
import { createServer } from 'node:http';
import { writeFile, mkdir } from 'node:fs/promises';

const MIN = 60_000;
const healthy = (now = 0) => ({
  now,
  tailscale: { answers: true, backend: 'Running', serve: true },
  remote: { host: 'example.tailnet.ts.net' },
  t3: { running: true, answers: true },
  board: { answers: true, loaded: true },
});
const kinds = (actions) => actions.map((a) => `${a.part}:${a.kind}`);

// Runs probes through decide() one per minute, carrying memory, and returns every action.
function runChecks(probes, start = 0) {
  let memory = freshMemory();
  const all = [];
  probes.forEach((probe, i) => {
    const out = decide({ ...probe, now: start + i * MIN }, memory, {});
    memory = out.memory;
    all.push(out.actions);
  });
  return { all, memory };
}

test('all fine: nothing to do', () => {
  const { actions, problems } = decide(healthy(), freshMemory(), {});
  assert.deepEqual(actions, []);
  assert.deepEqual(problems, []);
});

test('Tailscale not answering: open the app on the 2nd miss, not the 1st', () => {
  const down = { ...healthy(), tailscale: { answers: false, backend: null, serve: null } };
  const { all } = runChecks([down, down]);
  assert.deepEqual(kinds(all[0]), []);
  assert.deepEqual(kinds(all[1]), ['tsapp:open-app']);
  assert.equal(all[1][0].app, 'Tailscale');
});

test('Tailscale stopped: tailscale up at once, then not again within 5 minutes', () => {
  const stopped = { ...healthy(), tailscale: { answers: true, backend: 'Stopped', serve: true } };
  const { all } = runChecks([stopped, stopped, stopped, stopped, stopped, stopped]);
  assert.deepEqual(kinds(all[0]), ['tailscale:tailscale-up']);
  assert.deepEqual(kinds(all[1]), []);
  assert.deepEqual(kinds(all[4]), []);
  assert.deepEqual(kinds(all[5]), ['tailscale:tailscale-up', 'tailscale:notify'], 'tries again after RETRY_AFTER_MS, and says so at the 6th check');
  assert.equal(RETRY_AFTER_MS, 5 * MIN);
});

test('Tailscale logged out: one notification, no fix, and a note when it comes back', () => {
  const out = { ...healthy(), tailscale: { answers: true, backend: 'NeedsLogin', serve: null } };
  const { all } = runChecks([out, out, out, healthy()]);
  assert.deepEqual(kinds(all[0]), ['tailscale:notify']);
  assert.match(all[0][0].text, /log in/);
  assert.deepEqual(kinds(all[1]), []);
  assert.deepEqual(kinds(all[2]), []);
  assert.deepEqual(kinds(all[3]), ['tailscale:log']);
});

test('Starting: wait, do nothing', () => {
  const starting = { ...healthy(), tailscale: { answers: true, backend: 'Starting', serve: null } };
  const { all } = runChecks([starting, starting, starting]);
  assert.deepEqual(all.flat(), []);
});

test('the board\'s tailscale serve gone: set again, only in remote mode and while Tailscale runs', () => {
  const noServe = { ...healthy(), tailscale: { answers: true, backend: 'Running', serve: false } };
  const twice = runChecks([noServe, noServe]);
  assert.deepEqual(kinds(twice.all[0]), [], 'one missing check may be someone switching remote access off');
  assert.deepEqual(kinds(twice.all[1]), ['serve:tailscale-serve']);
  assert.deepEqual(decide({ ...noServe, remote: null }, freshMemory(), {}).actions, [], 'not in remote mode');
  const unknown = { ...healthy(), tailscale: { answers: true, backend: 'Running', serve: null } };
  assert.deepEqual(decide(unknown, freshMemory(), {}).actions, [], 'serve status unreadable: leave it');
  const stoppedNoServe = { ...healthy(), tailscale: { answers: true, backend: 'Stopped', serve: false } };
  assert.deepEqual(kinds(decide(stoppedNoServe, freshMemory(), {}).actions), ['tailscale:tailscale-up']);
});

test('T3 Code not running: open it on the 2nd miss (an update restarting it is not a miss twice)', () => {
  const gone = { ...healthy(), t3: { running: false, answers: false } };
  const once = runChecks([gone, healthy(), gone, healthy()]);
  assert.deepEqual(once.all.flat(), [], 'single misses never open it');
  const { all } = runChecks([gone, gone]);
  assert.deepEqual(kinds(all[1]), ['t3:open-app']);
  assert.equal(all[1][0].app, 'T3 Code (Nightly)');
  assert.equal(decide({ ...gone, now: 0 }, { ...freshMemory(), misses: { ...freshMemory().misses, t3: 1 } }, { t3App: 'T3 Code' }).actions[0].app, 'T3 Code');
});

test('T3 Code running but silent: a notification after 5 checks, never a restart', () => {
  const silent = { ...healthy(), t3: { running: true, answers: false } };
  const { all } = runChecks([silent, silent, silent, silent, silent, silent, silent]);
  assert.deepEqual(kinds(all.slice(0, 4).flat()), []);
  assert.deepEqual(kinds(all[4]), ['t3port:notify']);
  assert.deepEqual(kinds(all.slice(5).flat()), []);
  assert.ok(!all.flat().some((a) => a.kind === 'open-app' || a.kind === 'kickstart'));
});

test('the board silent: kickstart on the 2nd miss; stopped on purpose: left alone', () => {
  const silent = { ...healthy(), board: { answers: false, loaded: true } };
  const { all } = runChecks([silent, silent]);
  assert.deepEqual(kinds(all[0]), []);
  assert.deepEqual(kinds(all[1]), ['board:kickstart']);
  const stopped = { ...healthy(), board: { answers: false, loaded: false } };
  assert.deepEqual(runChecks([stopped, stopped, stopped]).all.flat(), []);
});

test('a part that will not come back: fixes every 5 minutes and one notification', () => {
  const silent = { ...healthy(), board: { answers: false, loaded: true } };
  const { all } = runChecks(Array.from({ length: 12 }, () => silent));
  const fixes = all.map((a, i) => (a.some((x) => x.kind === 'kickstart') ? i : null)).filter((i) => i !== null);
  assert.deepEqual(fixes, [1, 6, 11]);
  assert.equal(all.flat().filter((a) => a.kind === 'notify').length, 1);
});

test('decide does not change the memory it was given', () => {
  const memory = freshMemory();
  const before = JSON.stringify(memory);
  decide({ ...healthy(), board: { answers: false, loaded: true } }, memory, {});
  assert.equal(JSON.stringify(memory), before);
});

test('parsing tailscale and pmset output', () => {
  assert.equal(parseTailscaleStatus('{"BackendState":"Running","Self":{}}'), 'Running');
  assert.equal(parseTailscaleStatus('{"BackendState":"NeedsLogin"}'), 'NeedsLogin');
  assert.equal(parseTailscaleStatus('failed to connect to local tailscaled'), null);
  assert.equal(parseTailscaleStatus(''), null);
  const serve = JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { 'mac.example.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3774' } } } } });
  assert.equal(serveHasBoard(serve, 3774), true);
  assert.equal(serveHasBoard(serve, 3775), false);
  assert.equal(serveHasBoard('{}', 3774), false);
  assert.equal(serveHasBoard('not json', 3774), null);
  assert.equal(serveHasBoard(JSON.stringify({ Web: { x: { Handlers: { '/': { Proxy: 'http://localhost:3774/' } } } } }), 3774), true);
  assert.equal(parseSleepDisabled('System-wide power settings:\n SleepDisabled\t\t1\nCurrently in use:\n sleep 1'), true);
  assert.equal(parseSleepDisabled('System-wide power settings:\n SleepDisabled\t\t0\n'), false);
  assert.equal(parseSleepDisabled('Currently in use:\n sleep 1'), false);
  assert.equal(appleString('say "hi" \\ there'), '"say \\"hi\\" \\\\ there"');
  assert.equal(regexEscape('T3 Code (Nightly)'), 'T3 Code \\(Nightly\\)');
  assert.ok(new RegExp(`${regexEscape('T3 Code (Nightly)')}\\.app/Contents/MacOS/`).test('/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)'));
  assert.ok(!new RegExp(`${regexEscape('T3 Code (Nightly)')}\\.app/Contents/MacOS/`).test('/Applications/T3 Code (Nightly)Xapp/Contents/MacOS/x'));
});

// A made-up system: every command and URL answers from a table.
function fakeSystem({ backend = 'Running', serve = true, t3 = true, t3answers = true, board = true, loaded = true } = {}) {
  const calls = [];
  return {
    calls,
    async run(cmd, args) {
      calls.push([cmd, ...args].join(' '));
      if (args[0] === 'status') return backend ? { ok: backend === 'Running', stdout: JSON.stringify({ BackendState: backend }) } : { ok: false, stdout: '', stderr: 'failed to connect' };
      if (args[0] === 'serve' && args[1] === 'status') return { ok: true, stdout: serve ? JSON.stringify({ Web: { h: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3774' } } } } }) : '{}' };
      if (cmd === '/bin/ps') return { ok: true, stdout: `  1 /sbin/launchd\n${t3 ? '123 /Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)\n' : ''}` };
      if (cmd.endsWith('launchctl') && args[0] === 'print') return { ok: loaded, stdout: '' };
      if (cmd.endsWith('pmset')) return { ok: true, stdout: ' SleepDisabled\t\t0\n' };
      return { ok: true, stdout: '' };
    },
    async answersHttp(url) {
      calls.push(`GET ${url}`);
      return url.includes('3773') ? t3answers : board;
    },
  };
}

test('probeAll reads the system; tick acts, logs and writes the status file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepawake-'));
  try {
    const config = { ...configFromEnv({ HOME: dir, T3_BOARD_HOME: dir, T3_KEEPAWAKE_TAILSCALE: '/fake/tailscale' }), uid: 501, noSleepGuard: true };
    const sys = fakeSystem({ backend: 'Stopped', t3: false });
    const probe = await probeAll(config, sys);
    assert.equal(probe.tailscale.backend, 'Stopped');
    assert.equal(probe.tailscale.answers, true, 'a stopped Tailscale still answers');
    assert.equal(probe.t3.running, false);
    assert.equal(probe.remote, null, 'no remote.json: no remote mode');
    assert.equal(probe.lidSleepOff, false);

    let memory = await tick(config, freshMemory(), sys, 0);
    memory = await tick(config, memory, sys, MIN);
    assert.ok(sys.calls.includes('/fake/tailscale up'));
    assert.ok(sys.calls.includes('/usr/bin/open -g -a T3 Code (Nightly)'));
    assert.equal(sys.calls.filter((c) => c === '/fake/tailscale up').length, 1);
    const log = await readFile(join(dir, 'logs', 'keepawake.log'), 'utf8');
    assert.match(log, /tailscale-up: Tailscale was switched off/);
    assert.match(log, /open-app: T3 Code was not running/);
    const state = JSON.parse(await readFile(join(dir, 'keepawake.json'), 'utf8'));
    assert.equal(state.tailscale.backend, 'Stopped');
    assert.equal(state.awake, 'off');

    const dry = { ...config, dryRun: true };
    const sys2 = fakeSystem({ board: false });
    let m2 = await tick(dry, freshMemory(), sys2, 0);
    m2 = await tick(dry, m2, sys2, MIN);
    assert.ok(!sys2.calls.some((c) => c.includes('kickstart')), 'dry run does nothing');
    assert.match(await readFile(join(dir, 'logs', 'keepawake.log'), 'utf8'), /\[dry run\] kickstart/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the app reopened but Tailscale stopped: tailscale up at once, not 5 minutes later', () => {
  const down = { ...healthy(), tailscale: { answers: false, backend: null, serve: null } };
  const stopped = { ...healthy(), tailscale: { answers: true, backend: 'Stopped', serve: true } };
  const { all } = runChecks([down, down, stopped, stopped]);
  assert.deepEqual(kinds(all[1]), ['tsapp:open-app']);
  assert.deepEqual(kinds(all[2]), ['tailscale:tailscale-up'], 'its own wait, not the app\'s');
  assert.ok(!all.flat().some((a) => a.kind === 'notify'), 'no "even after tailscale up" before it was tried');
});

test('the installed T3 Code build and its port are found', () => {
  const has = (paths) => (p) => paths.includes(p);
  assert.equal(detectT3App('/h', has(['/Applications/T3 Code (Nightly).app'])), 'T3 Code (Nightly)');
  assert.equal(detectT3App('/h', has(['/Applications/T3 Code.app'])), 'T3 Code');
  assert.equal(detectT3App('/h', has(['/h/Applications/T3 Code.app'])), 'T3 Code');
  assert.equal(detectT3App('/h', has([])), 'T3 Code (Nightly)');
  assert.equal(t3UrlFromRuntime('{"port":4000}'), 'http://127.0.0.1:4000/.well-known/t3/environment');
  assert.equal(t3UrlFromRuntime('{"port":"x"}'), 'http://127.0.0.1:3773/.well-known/t3/environment');
  assert.equal(t3UrlFromRuntime(''), 'http://127.0.0.1:3773/.well-known/t3/environment');
});

test('probeAll asks T3 Code on the port from server-runtime.json, and wants its real answer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keepawake-'));
  try {
    await mkdir(join(dir, 't3', 'userdata'), { recursive: true });
    await writeFile(join(dir, 't3', 'userdata', 'server-runtime.json'), '{"port":4567}');
    const config = { ...configFromEnv({ HOME: dir, T3_BOARD_HOME: dir, T3_HOME: join(dir, 't3'), T3_KEEPAWAKE_TAILSCALE: '/fake/tailscale' }), uid: 501 };
    const seen = [];
    const sys = { ...fakeSystem(), async answersHttp(url, opts) { seen.push([url, opts?.expect ?? null]); return true; } };
    await probeAll(config, sys);
    assert.deepEqual(seen[0], ['http://127.0.0.1:4567/.well-known/t3/environment', '"serverVersion"']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('answersHttp with expect: a page with 200 is not T3 Code\'s server', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/.well-known/t3/environment') { res.setHeader('content-type', 'application/json'); res.end('{"serverVersion":"1"}'); }
    else res.end('<html>app</html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await answersHttp(`${base}/.well-known/t3/environment`, { expect: '"serverVersion"' }), true);
    assert.equal(await answersHttp(`${base}/other`, { expect: '"serverVersion"' }), false);
    assert.equal(await answersHttp(`${base}/other`), true);
    assert.equal(await answersHttp('http://127.0.0.1:1/'), false);
  } finally {
    server.close();
  }
});

test('run: output and exit code; on timeout the whole process group goes, child included', async () => {
  const ok = await run('/bin/sh', ['-c', 'echo hi; exit 3']);
  assert.equal(ok.stdout, 'hi\n');
  assert.equal(ok.code, 3);
  assert.equal(ok.ok, false);
  assert.equal((await run('/no/such/program', [])).ok, false);
  const slow = await run('/bin/sh', ['-c', '/bin/sleep 30 & echo $!; wait'], { timeoutMs: 500 });
  assert.equal(slow.ok, false);
  assert.equal(slow.code, 124);
  const sleepPid = Number(slow.stdout.trim());
  assert.ok(sleepPid > 0, 'the shell printed its child\'s pid');
  await new Promise((r) => setTimeout(r, 200));
  let alive = true;
  try { process.kill(sleepPid, 0); } catch { alive = false; }
  if (alive) process.kill(sleepPid, 'SIGKILL');
  assert.equal(alive, false, 'the sleep under the shell was killed too');
});

test('the board\'s sender run by T3 Code\'s binary (as plain Node) is not T3 Code', async () => {
  const app = 'T3 Code (Nightly)';
  const bin = '/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code (Nightly)';
  const sender = `4242 ${bin} /Users/someone/.t3-board/sender-app/server/sender.mjs run`;
  assert.equal(t3Running(`  1 /sbin/launchd\n${sender}\n`, app), false);
  assert.equal(t3Running(`${sender}\n  77 ${bin}\n`, app), true);
  assert.equal(t3Running(`  77 ${bin.replace('Nightly)', 'Nightly)X').replace('.app', 'Xapp')}\n`, app), false);

  const sys = fakeSystem();
  const run = sys.run;
  sys.run = async (cmd, args) => (cmd === '/bin/ps' ? { ok: true, stdout: `${sender}\n` } : run(cmd, args));
  const dir = await mkdtemp(join(tmpdir(), 'keepawake-sender-'));
  try {
    const probe = await probeAll({ ...configFromEnv({ HOME: dir, T3_BOARD_HOME: dir, T3_KEEPAWAKE_TAILSCALE: '/fake/tailscale', T3_KEEPAWAKE_T3_APP: app }), uid: 501 }, sys);
    assert.equal(probe.t3.running, false, 'only the sender runs: T3 Code is not running');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
