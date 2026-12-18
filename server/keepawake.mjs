// Keep this Mac reachable: awake, Tailscale up, T3 Code open, the board answering.
//
// Run by the LaunchAgent com.t3-board.keepawake (`t3-board keepawake on`), never by the board server itself, so a
// stuck board is still noticed. Every minute it looks at each part and brings back what stopped; what it cannot
// fix (Tailscale wants a login, T3 Code's server is stuck) it says once in a notification and in its log.
//
//   decide(probe, memory, config) -> { actions, memory, problems }   pure, unit-tested
//   probeAll(config, sys)          -> probe                          the only place that looks at the system
//
// Rules (asked for by the owner on 2026-12-17: "an auto checker for the liveness of T3 Code and Tailscale ... I
// always keep Tailscale on and the T3 board on so I can always access it", "never turn off, only if it dies"):
// - Idle sleep is held off with `caffeinate -i` for as long as this process lives (works on battery; the display
//   still sleeps). Sleep with the lid closed needs `pmset -a disablesleep 1`, which only root can set; the status
//   says whether it is on.
// - Tailscale: the app not answering for 2 checks -> open it. Logged in but stopped -> `tailscale up`. Logged out
//   -> a notification (only the owner can log in). The board's `tailscale serve` missing while remote mode is set
//   -> set it again.
// - T3 Code: not running for 2 checks -> open it (hidden). Running but its port silent for 5 checks -> a
//   notification only: restarting it would cut off running agents.
// - The board: not answering for 2 checks while its login item is loaded -> `launchctl kickstart -k`. A board
//   stopped on purpose (`t3-board stop` unloads it) is left alone.
// - Nothing is done more than once in 5 minutes per part, so a part that will not come back is not hammered.

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, appendFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const EVERY_MS = 60_000;
export const RETRY_AFTER_MS = 5 * 60_000;
export const MISSES_BEFORE_FIX = 2;
export const MISSES_BEFORE_T3_STUCK = 5;

export function configFromEnv(env = process.env) {
  const home = env.HOME || homedir();
  const boardHome = env.T3_BOARD_HOME || join(home, '.t3-board');
  const port = Number(env.PORT || 3774);
  return {
    boardHome,
    logFile: join(boardHome, 'logs', 'keepawake.log'),
    stateFile: join(boardHome, 'keepawake.json'),
    remoteFile: join(boardHome, 'remote.json'),
    boardUrl: `http://127.0.0.1:${port}/`,
    boardPort: port,
    boardLabel: env.T3_BOARD_LABEL || 'com.t3-board.server',
    // The T3 Code build that is installed (Nightly or the release), in /Applications or ~/Applications.
    t3App: env.T3_KEEPAWAKE_T3_APP || detectT3App(home),
    // T3 Code writes its real port to <T3_HOME>/userdata/server-runtime.json; 3773 when that file is missing.
    t3RuntimeFile: join(env.T3_HOME || join(home, '.t3'), 'userdata', 'server-runtime.json'),
    t3Url: env.T3_KEEPAWAKE_T3_URL || null,
    t3Expect: env.T3_KEEPAWAKE_T3_URL ? null : '"serverVersion"',
    // The installed command first. The app's own binary, run straight from a LaunchAgent, does not act as the CLI
    // (seen 2026-12-17: no answer under launchd, fine from a shell); run() kills a wrapper's whole group on timeout.
    tailscale: env.T3_KEEPAWAKE_TAILSCALE || firstExisting(['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale',
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) || 'tailscale',
    remoteHost: env.T3_BOARD_REMOTE_HOST || null,
    tailscaleApp: 'Tailscale',
    uid: process.getuid?.() ?? 501,
    everyMs: Number(env.T3_KEEPAWAKE_EVERY_MS) || EVERY_MS,
    noSleepGuard: env.T3_KEEPAWAKE_NO_CAFFEINATE === '1',
    dryRun: env.T3_KEEPAWAKE_DRY_RUN === '1',
  };
}

function firstExisting(paths) {
  return paths.find((p) => existsSync(p)) || null;
}

export const T3_APP_NAMES = ['T3 Code (Nightly)', 'T3 Code'];

export function detectT3App(home, exists = existsSync) {
  for (const name of T3_APP_NAMES) {
    for (const dir of ['/Applications', join(home, 'Applications')]) {
      if (exists(join(dir, `${name}.app`))) return name;
    }
  }
  return T3_APP_NAMES[0];
}

export function t3UrlFromRuntime(text) {
  try {
    const port = Number(JSON.parse(text)?.port);
    if (Number.isInteger(port) && port > 0 && port < 65536) return `http://127.0.0.1:${port}/.well-known/t3/environment`;
  } catch { /* fall through */ }
  return 'http://127.0.0.1:3773/.well-known/t3/environment';
}

// ---------- pure: what to do ----------

const PARTS = ['tsapp', 'tailscale', 'serve', 't3', 't3port', 'board'];

export function freshMemory() {
  const memory = { misses: {}, lastFixAt: {}, told: {} };
  for (const part of PARTS) { memory.misses[part] = 0; memory.lastFixAt[part] = null; memory.told[part] = false; }
  return memory;
}

// probe: {
//   now,
//   tailscale: { answers, backend: 'Running' | 'Stopped' | 'NeedsLogin' | 'NeedsMachineAuth' | 'Starting' | ..., serve: true | false | null },
//   remote: { host } | null,            // the board's remote mode (remote.json / env); serve is checked only then
//   t3: { running, answers },
//   board: { answers, loaded },
// }
export function decide(probe, memory = freshMemory(), config = {}) {
  const m = structuredClone(memory);
  for (const part of PARTS) {
    m.misses[part] ??= 0; m.lastFixAt[part] ??= null; m.told[part] ??= false;
  }
  const now = probe.now;
  const actions = [];
  const problems = [];
  const mayFix = (part) => m.lastFixAt[part] === null || now - m.lastFixAt[part] >= RETRY_AFTER_MS;
  const fix = (part, action) => {
    if (!mayFix(part)) return;
    m.lastFixAt[part] = now;
    actions.push({ part, ...action });
  };
  const tell = (part, text) => {
    problems.push({ part, text });
    if (!m.told[part]) { m.told[part] = true; actions.push({ part, kind: 'notify', text }); }
  };
  const fine = (part) => {
    if (m.told[part]) actions.push({ part, kind: 'log', text: `${label(part)} is fine again` });
    m.misses[part] = 0; m.told[part] = false;
  };

  // Tailscale
  // Two counters: the app not answering (tsapp) and Tailscale answering but off or logged out (tailscale), so
  // opening the app never delays the `tailscale up` that may follow, and each notice counts its own checks.
  const ts = probe.tailscale || {};
  if (!ts.answers) {
    m.misses.tsapp += 1;
    if (m.misses.tsapp >= MISSES_BEFORE_FIX) {
      fix('tsapp', { kind: 'open-app', app: config.tailscaleApp || 'Tailscale', text: 'Tailscale does not answer: opening the app' });
      if (m.misses.tsapp >= MISSES_BEFORE_FIX + 5) tell('tsapp', 'Tailscale does not answer, even after opening the app.');
    }
  } else {
    fine('tsapp');
  }
  if (ts.answers) {
    if (ts.backend === 'NeedsLogin' || ts.backend === 'NeedsMachineAuth') {
      m.misses.tailscale += 1;
      tell('tailscale', 'Tailscale is logged out: open Tailscale and log in. Until then this Mac cannot be reached.');
    } else if (ts.backend === 'Stopped') {
      // Only a person or a program switches it off; switched on at once (the owner wants it on always).
      m.misses.tailscale += 1;
      fix('tailscale', { kind: 'tailscale-up', text: 'Tailscale was switched off: switching it on' });
      if (m.misses.tailscale >= 6) tell('tailscale', 'Tailscale stays off, even after `tailscale up`.');
    } else if (ts.backend === 'Running') {
      fine('tailscale');
    }
    // Starting / NoState: wait for the next check.
  }

  // The board's door on the tailnet (only in remote mode, only while Tailscale runs).
  if (probe.remote && ts.answers && ts.backend === 'Running') {
    if (ts.serve === false) {
      m.misses.serve += 1;
      if (m.misses.serve >= MISSES_BEFORE_FIX) {
        fix('serve', { kind: 'tailscale-serve', text: 'The board\'s Tailscale address was gone: setting it again' });
        if (m.misses.serve >= MISSES_BEFORE_FIX + 5) tell('serve', 'The board\'s Tailscale address keeps going away.');
      }
    } else if (ts.serve === true) {
      fine('serve');
    }
  }

  // T3 Code
  const t3 = probe.t3 || {};
  if (!t3.running) {
    m.misses.t3 += 1;
    m.misses.t3port = 0;
    if (m.misses.t3 >= MISSES_BEFORE_FIX) {
      fix('t3', { kind: 'open-app', app: config.t3App || 'T3 Code (Nightly)', text: 'T3 Code was not running: opening it' });
      if (m.misses.t3 >= MISSES_BEFORE_FIX + 5) tell('t3', 'T3 Code does not start.');
    }
  } else {
    fine('t3');
    if (t3.answers) fine('t3port');
    else {
      m.misses.t3port += 1;
      if (m.misses.t3port >= MISSES_BEFORE_T3_STUCK) {
        tell('t3port', 'T3 Code runs but its server does not answer. Quit and reopen T3 Code (running agents stop).');
      }
    }
  }

  // The board
  const board = probe.board || {};
  if (board.answers) fine('board');
  else if (board.loaded) {
    m.misses.board += 1;
    if (m.misses.board >= MISSES_BEFORE_FIX) {
      fix('board', { kind: 'kickstart', text: 'The board did not answer: restarting it' });
      if (m.misses.board >= MISSES_BEFORE_FIX + 5) tell('board', 'The board does not come back; see: t3-board logs');
    }
  } else {
    m.misses.board = 0;   // stopped on purpose
  }

  return { actions, memory: m, problems };
}

function label(part) {
  return { tsapp: 'The Tailscale app', tailscale: 'Tailscale', serve: 'The board\'s Tailscale address', t3: 'T3 Code', t3port: 'T3 Code\'s server', board: 'The board' }[part] || part;
}

// ---------- reading `tailscale` output (pure) ----------

export function parseTailscaleStatus(text) {
  try {
    const json = JSON.parse(text);
    return typeof json.BackendState === 'string' ? json.BackendState : null;
  } catch { return null; }
}

// True when some HTTPS handler proxies to the board's port on 127.0.0.1 (or localhost).
export function serveHasBoard(text, port) {
  let json;
  try { json = JSON.parse(text || '{}'); } catch { return null; }
  const want = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  for (const site of Object.values(json.Web || {})) {
    for (const handler of Object.values(site?.Handlers || {})) {
      const proxy = String(handler?.Proxy || '').replace(/\/+$/, '');
      if (want.has(proxy)) return true;
    }
  }
  return false;
}

// "SleepDisabled 1" in `pmset -g` means the lid does not put the Mac to sleep.
export function parseSleepDisabled(text) {
  const match = /^\s*SleepDisabled\s+(\d)/m.exec(text || '');
  return match ? match[1] === '1' : false;
}

// ---------- the system (impure, injectable) ----------

// Each command runs in its own process group; on timeout the whole group is killed, so a wrapper script cannot
// leave the real program running behind it.
export function run(cmd, args, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, code: 1, stdout: '', stderr: String(error?.message || error) });
      return;
    }
    let stdout = '', stderr = '', timedOut = false, done = false;
    child.stdout.on('data', (d) => { if (stdout.length < 4 << 20) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < 1 << 20) stderr += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    const finish = (code, error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (timedOut) stderr = `timed out after ${timeoutMs} ms`;
      resolve({ ok: !error && !timedOut && code === 0, code: timedOut ? 124 : (code ?? 1), stdout, stderr: error ? String(error.message) : stderr });
    };
    child.on('error', (error) => finish(1, error));
    child.on('close', (code) => finish(code));
  });
}

// expect: text the answer must hold (T3 Code serves its page with 200 for any path, so a bare 200 proves little).
async function answersHttp(url, { timeoutMs = 4000, expect = null } = {}) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    if (!expect) { await res.body?.cancel(); return res.status > 0 && res.status < 500; }
    return res.status === 200 && (await res.text()).includes(expect);
  } catch { return false; }
}

export const realSystem = { run, answersHttp };
export { answersHttp };

async function readRemote(config) {
  if (config.remoteHost) return { host: config.remoteHost };
  try {
    const json = JSON.parse(await readFile(config.remoteFile, 'utf8'));
    return json?.host ? { host: json.host } : null;
  } catch { return null; }
}

async function t3UrlFor(config) {
  if (config.t3Url) return config.t3Url;
  try { return t3UrlFromRuntime(await readFile(config.t3RuntimeFile, 'utf8')); }
  catch { return t3UrlFromRuntime(''); }
}

export async function probeAll(config, sys = realSystem) {
  const t3Url = await t3UrlFor(config);
  const [status, serve, t3proc, t3answers, board, loaded, remote, pmset] = await Promise.all([
    sys.run(config.tailscale, ['status', '--json'], { timeoutMs: 8000 }),
    sys.run(config.tailscale, ['serve', 'status', '--json'], { timeoutMs: 8000 }),
    sys.run('/bin/ps', ['-axo', 'pid=,args=']),
    sys.answersHttp(t3Url, { expect: config.t3Expect }),
    sys.answersHttp(config.boardUrl),
    sys.run('/bin/launchctl', ['print', `gui/${config.uid}/${config.boardLabel}`]),
    readRemote(config),
    sys.run('/usr/bin/pmset', ['-g']),
  ]);
  // `tailscale status --json` exits non-zero when stopped or logged out but still prints the state.
  const backend = parseTailscaleStatus(status.stdout);
  return {
    tailscale: {
      answers: backend !== null,
      backend,
      serve: serve.ok ? serveHasBoard(serve.stdout, config.boardPort) : null,
    },
    remote,
    t3: { running: t3proc.ok && t3Running(t3proc.stdout, config.t3App), answers: t3answers },
    board: { answers: board, loaded: loaded.ok },
    lidSleepOff: parseSleepDisabled(pmset.stdout),
  };
}

export async function act(action, config, sys = realSystem) {
  switch (action.kind) {
    case 'open-app': return sys.run('/usr/bin/open', ['-g', '-a', action.app]);
    case 'tailscale-up': return sys.run(config.tailscale, ['up'], { timeoutMs: 30_000 });
    case 'tailscale-serve': return sys.run(config.tailscale, ['serve', '--bg', '--https=443', `http://127.0.0.1:${config.boardPort}`], { timeoutMs: 30_000 });
    case 'kickstart': return sys.run('/bin/launchctl', ['kickstart', '-k', `gui/${config.uid}/${config.boardLabel}`], { timeoutMs: 15_000 });
    case 'notify': return sys.run('/usr/bin/osascript', ['-e', `display notification ${appleString(action.text)} with title "T3 Board: keep awake"`]);
    case 'log': return { ok: true };
    default: return { ok: false, stderr: `unknown action ${action.kind}` };
  }
}

/**
 * Is T3 Code running, from `ps -axo pid=,args=`? A process of its app's binary counts, except the board's sender
 * (server/sender.mjs), which may run on that binary as plain Node (ELECTRON_RUN_AS_NODE) when the Mac has no Node.
 */
export function t3Running(psOutput, app) {
  const binary = new RegExp(`${regexEscape(app)}\\.app/Contents/MacOS/`);
  return String(psOutput).split('\n').some((line) => binary.test(line) && !line.includes('server/sender.mjs'));
}

// The app's name goes into a regular expression: "T3 Code (Nightly)" must match itself, not a group.
export function regexEscape(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function appleString(text) {
  return `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// ---------- the loop ----------

async function writeJson(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
}

async function logLine(config, text) {
  const line = `${new Date().toISOString()} ${text}\n`;
  try {
    await mkdir(dirname(config.logFile), { recursive: true, mode: 0o700 });
    await appendFile(config.logFile, line, { mode: 0o600 });
  } catch { process.stderr.write(line); }
}

// One check: look, decide, act, write the status file. Returns the new memory.
export async function tick(config, memory, sys = realSystem, now = Date.now()) {
  const probe = { now, ...(await probeAll(config, sys)) };
  const { actions, memory: next, problems } = decide(probe, memory, config);
  for (const action of actions) {
    if (config.dryRun) { await logLine(config, `[dry run] ${action.kind}: ${action.text}`); continue; }
    const result = await act(action, config, sys);
    const tail = result.ok ? '' : ` (failed: ${(result.stderr || result.stdout || `exit ${result.code}`).trim().split('\n')[0]})`;
    await logLine(config, `${action.kind}: ${action.text}${tail}`);
  }
  await writeJson(config.stateFile, {
    checkedAt: new Date(now).toISOString(),
    pid: process.pid,
    awake: config.noSleepGuard ? 'off' : 'held (caffeinate -i)',
    lidSleepOff: probe.lidSleepOff,
    remote: Boolean(probe.remote),
    tailscale: probe.tailscale,
    t3: { app: config.t3App, ...probe.t3 },
    board: probe.board,
    problems,
  }).catch(() => {});
  return next;
}

function holdAwake(config) {
  if (config.noSleepGuard) return null;
  // -i: no idle sleep (works on battery). -w: let go when this process ends, however it ends.
  const child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
  child.on('exit', () => { if (!stopping) setTimeout(() => { guard = holdAwake(config); }, 5000); });
  return child;
}

let stopping = false;
let guard = null;

export async function main(config = configFromEnv()) {
  await logLine(config, `started (pid ${process.pid}, every ${Math.round(config.everyMs / 1000)} s)`);
  guard = holdAwake(config);
  let memory = freshMemory();
  const stop = (signal) => {
    stopping = true;
    guard?.kill();
    logLine(config, `stopped (${signal})`).finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  for (;;) {
    try { memory = await tick(config, memory); }
    catch (error) { await logLine(config, `check failed: ${error?.message || error}`); }
    await new Promise((resolve) => setTimeout(resolve, config.everyMs));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main();
}
