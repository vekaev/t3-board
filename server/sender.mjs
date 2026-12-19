#!/usr/bin/env node
// The sender: runs on another Mac ("B") and shows its Claude Code chats on the board of the Mac that runs it ("A").
// B only calls out, to A's `tailscale serve` address: it pushes its rows, keeps a long-poll open (`wait`) and
// answers A's requests for one chat's contents through it. It needs no incoming port on B.
// It also settles and unsettles B's own T3 Code sessions when the board asks through that long-poll: with T3 Code's
// own API (server/t3actions.mjs: a token made for one call, two minutes at most, revoked after), never anything else.
//
//   sender.mjs join <https://A> <CODE>   let this Mac in with a one-time code; the token goes to the Keychain
//   sender.mjs run                       the LaunchAgent's process (com.t3-board.sender)
//   sender.mjs off                       tell A this Mac leaves, and drop the token
//   sender.mjs status | doctor           what it is doing / one line for `t3-board doctor`
//   sender.mjs wait-first <seconds>      wait for the first answer after `send on`
//   sender.mjs source                    where `send update` fetches the code
//
// It reads ~/.claude (or CLAUDE_CONFIG_DIR), the Claude app's session list and T3 Code's environment id,
// read-only, and runs `tailscale ip` (and T3 Code's own `t3` command for a Settle the board asks for). It writes only <T3_BOARD_HOME>/sender.json, sender-state.json and
// logs/sender.log. See "Claude Code chats from another Mac (sender)" in docs/ARCHITECTURE.md.

import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLAUDE_PREFIX, openClaudeSessions } from './claudecode.mjs';
import { maskSecrets } from './derive.mjs';
import { dropToken, keychainToken, localMachineName, storeToken } from './machines.mjs';
import { MACHINE_ID, MAX_ORGANIZE_IDS, ORGANIZE_ACTIONS, PROTOCOL, SENDER_SOURCE, SESSION_ID, TOKEN, readTailscaleIps } from './senders.mjs';
import { createT3Actions } from './t3actions.mjs';

export const SENDER_SERVICE = 't3-board-sender';
const MAX_ROWS = 1000;
const DETAIL_FIT_BYTES = 1.5 * 1024 * 1024;
const AT_ONCE = 4;
const TIMING = {
  debounceMs: 2000, // a change is pushed this long after it is seen...
  gapMs: 3000, // ...and at most once in this long
  callMs: 30_000, // every call gives up after this long
  backoffMs: [5000, 15_000, 60_000], // waits after a failed call, then the last one again
  updateMs: 6 * 3600_000, // after "update the sender", try again this much later
  ipsMs: 10 * 60_000,
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const defaultSleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** A board address the sender may call: https with a host name; plain http only to this Mac itself (tests). */
export function cleanTarget(value) {
  let url;
  try { url = new URL(String(value ?? '').trim()); } catch { return null; }
  if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) return null;
  if (url.protocol === 'https:' && url.hostname.includes('.')) return url.origin;
  if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return url.origin;
  return null;
}

/** A chat cut down to fit one call: the oldest timeline items go first (`partial` then says so). */
export function fitDetail(detail, maxBytes = DETAIL_FIT_BYTES) {
  const size = (value) => Buffer.byteLength(JSON.stringify(value));
  if (size(detail) <= maxBytes) return detail;
  const fitted = { ...detail, timeline: [...(detail.timeline ?? [])], partial: true };
  while (fitted.timeline.length && size(fitted) > maxBytes) fitted.timeline.splice(0, Math.max(1, Math.ceil(fitted.timeline.length / 10)));
  if (size(fitted) > maxBytes && isObject(fitted.lastWords)) {
    const short = (said) => (said?.text ? { ...said, text: `${said.text.slice(0, 2000)}…`, cut: true } : said);
    fitted.lastWords = { user: short(fitted.lastWords.user), agent: short(fitted.lastWords.agent) };
  }
  return fitted;
}

/**
 * Why the sender will not carry out a Settle the board asked for, or null when it will: only settle and unsettle,
 * 1 to 50 sessions, each a plain id. Pure.
 */
export function checkOrganizeJob(job) {
  if (!isObject(job)) return 'not a request';
  if (!ORGANIZE_ACTIONS.includes(job.action)) return 'only Settle and Unsettle are carried out here';
  if (!Array.isArray(job.ids) || job.ids.length === 0) return 'no sessions named';
  if (job.ids.length > MAX_ORGANIZE_IDS) return `at most ${MAX_ORGANIZE_IDS} sessions at once`;
  if (job.ids.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 200 || /[\0-\x1f\x7f]/.test(id))) return 'not a session id';
  return null;
}

const newestRows = (rows) => [...rows]
  .sort((a, b) => (Date.parse(b.lastActivityAt ?? '') || 0) - (Date.parse(a.lastActivityAt ?? '') || 0))
  .slice(0, MAX_ROWS);

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * The sender's loop. `claude` is an openClaudeSessions reader (tests pass a stand-in); `fetchImpl`, `sleep` and
 * `timing` are for tests. `actions`: this Mac's T3 Code actions (createT3Actions; tests pass a stand-in), or null:
 * with them the sender says in its waits that it can settle (`can: ['organize']`) and whether T3 Code answers.
 * Resolves `done` with 'removed' when the board answered 401 (this Mac was removed), or 'stopped' after stop().
 */
export function openSender({
  target, machine, token, claude, fetchImpl = fetch, sleep = defaultSleep, now = Date.now, stateFile = null,
  log = () => {}, notify = () => {}, ips = async () => [], timing = {}, boardName = 'the board', actions = null,
}) {
  const t = { ...TIMING, ...timing };
  const bootId = randomBytes(4).toString('hex');
  const abort = new AbortController();
  let counter = 0;
  let version = null;
  let stopped = false;
  let needPush = false;
  let pushTimer = null;
  let ipsTimer = null;
  let lastPushAt = -Infinity;
  let pushing = null;
  let pushAgain = false;
  let myIps = [];
  let active = 0;
  let toldUpdate = false;
  const queue = [];
  const state = { target, lastOkAt: null, lastError: null, rows: 0, protocol: PROTOCOL, removed: false };
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });

  function writeState() {
    if (!stateFile) return;
    try { writeJsonAtomic(stateFile, { ...state, updatedAt: new Date(now()).toISOString() }); } catch { /* the next one may work */ }
  }

  function ok() {
    if (state.lastError) log(`ok again: ${target} answers`);
    state.lastError = null;
    state.lastOkAt = new Date(now()).toISOString();
    writeState();
  }

  function failed(error) {
    const message = String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 300);
    if (message !== state.lastError) log(`problem: ${message}`);
    state.lastError = message;
    writeState();
  }

  async function call(route, body) {
    const signal = AbortSignal.any([AbortSignal.timeout(t.callMs), abort.signal]);
    const res = await fetchImpl(`${target}/api/push/${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-t3-board': '1', authorization: `Bearer ${token}` },
      body: JSON.stringify({ protocol: PROTOCOL, machine, ...body }),
      signal,
    });
    let json = null;
    try { json = await res.json(); } catch { /* no body */ }
    if (res.status === 401) throw Object.assign(new Error('removed from the board'), { kind: 'removed' });
    if (res.status === 426) throw Object.assign(new Error(json?.error ?? 'update the sender: t3-board send update'), { kind: 'update' });
    if (res.status < 200 || res.status > 299) throw Object.assign(new Error(`${route}: ${res.status}${json?.error ? ` ${json.error}` : ''}`), { kind: 'http' });
    return json ?? {};
  }

  function removed() {
    if (state.removed) return;
    state.removed = true;
    state.lastError = 'removed from the board (stopped there, or joined again from elsewhere)';
    writeState();
    log(`stopped: ${state.lastError}`);
    notify(`This Mac's Claude Code chats are no longer shown on ${boardName}. To show them again, copy a new command from the board's Settings.`);
    stop('removed');
  }

  function handle(error) {
    if (stopped) return;
    if (error?.kind === 'removed') removed();
    else failed(error);
  }

  async function pushRows() {
    if (pushing) { pushAgain = true; return pushing; }
    pushing = (async () => {
      do {
        pushAgain = false;
        const rows = newestRows(claude.rows());
        const next = `${bootId}-${(counter += 1)}`;
        lastPushAt = now();
        try {
          await call('rows', { version: next, sentAt: new Date(now()).toISOString(), ips: myIps, rows });
        } catch (error) {
          needPush = true;
          throw error;
        }
        version = next;
        needPush = false;
        state.rows = rows.length;
        ok();
      } while (pushAgain && !stopped);
    })().finally(() => { pushing = null; });
    return pushing;
  }

  function schedulePush() {
    if (pushTimer || stopped) return;
    const delay = Math.max(t.debounceMs, t.gapMs - (now() - lastPushAt));
    pushTimer = setTimeout(() => { pushTimer = null; pushRows().catch(handle); }, delay);
    pushTimer.unref?.();
  }

  async function answerOne({ reqId, sessionId, before }) {
    let detail = null;
    let error;
    try {
      detail = await claude.detail(CLAUDE_PREFIX + sessionId, before === null ? {} : { before });
      if (!detail) error = 'that chat is not on this Mac any more';
    } catch {
      error = 'that chat could not be read';
    }
    await call('detail', { reqId, sessionId, before, detail: detail ? fitDetail(detail) : null, ...(error ? { error } : {}) });
  }

  // What it can do, said in every wait: Settle / Unsettle of this Mac's T3 Code sessions, when it has them.
  function capabilities() {
    if (!actions) return {};
    let t3;
    try {
      const status = actions.status();
      t3 = { ok: status.ok === true, error: status.ok ? null : String(status.error ?? 'T3 Code is not running').slice(0, 120) };
    } catch {
      t3 = { ok: false, error: 'T3 Code could not be checked' };
    }
    return { can: ['organize'], t3 };
  }

  // One Settle / Unsettle the board asked for: checked again here, carried out by T3 Code's own API, the answer
  // posted back. One line in the log per request (what and how many; never a token).
  async function organizeOne(job) {
    const ids = Array.isArray(job.ids) ? job.ids : [];
    const refused = actions ? checkOrganizeJob(job) : 'this Mac does not settle T3 Code sessions';
    let answer;
    if (refused) {
      log(`organize: refused (${refused})`);
      answer = { done: [], failed: [], error: refused };
    } else {
      const n = `${ids.length} session${ids.length === 1 ? '' : 's'}`;
      try {
        const result = await actions.organize(ids, job.action);
        const done = Array.isArray(result?.done) ? result.done : [];
        const failed = ids.filter((id) => !done.includes(id));
        log(`organize: ${job.action} ${n}: ${done.length} done, ${failed.length} not`);
        answer = { done, failed, reasons: isObject(result?.reasons) ? result.reasons : {} };
      } catch (error) {
        const why = String(error?.message ?? 'T3 Code did not answer').replace(/\s+/g, ' ').slice(0, 200);
        log(`organize: ${job.action} ${n}: ${why}`);
        answer = { done: [], failed: ids, error: why };
      }
    }
    await call('organize', { reqId: job.reqId, ...answer });
  }

  function organizeWork(list) {
    for (const job of Array.isArray(list) ? list : []) {
      if (!isObject(job) || typeof job.reqId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(job.reqId)) continue;
      organizeOne(job).catch(handle);
    }
  }

  function drain() {
    while (active < AT_ONCE && queue.length && !stopped) {
      const want = queue.shift();
      active += 1;
      answerOne(want).catch(handle).finally(() => { active -= 1; drain(); });
    }
  }

  function wanted(list) {
    for (const want of Array.isArray(list) ? list : []) {
      if (!isObject(want) || typeof want.reqId !== 'string' || want.reqId.length > 64) continue;
      if (typeof want.sessionId !== 'string' || !SESSION_ID.test(want.sessionId)) continue;
      const before = Number.isInteger(want.before) && want.before >= 0 ? want.before : null;
      queue.push({ reqId: want.reqId, sessionId: want.sessionId, before });
    }
    drain();
  }

  async function loop() {
    let failures = 0;
    while (!stopped) {
      try {
        if (needPush || version === null) {
          await pushRows();
          failures = 0;
        }
        const answer = await call('wait', { version, ...capabilities() });
        failures = 0;
        ok();
        organizeWork(answer.organize);
        if (answer.resend) await pushRows();
        wanted(answer.want);
      } catch (error) {
        if (stopped) break;
        if (error?.kind === 'removed') { removed(); break; }
        failed(error);
        if (error?.kind === 'update') {
          if (!toldUpdate) notify(`The board asks for a newer sender. On this Mac run: t3-board send update`);
          toldUpdate = true;
          await sleep(t.updateMs, abort.signal);
          continue;
        }
        const delay = t.backoffMs[Math.min(failures, t.backoffMs.length - 1)];
        failures += 1;
        await sleep(delay, abort.signal);
      }
    }
  }

  async function refreshIps() {
    try { myIps = await ips(); } catch { myIps = []; }
  }

  let stopListening = null;
  function stop(why = 'stopped') {
    if (stopped) return;
    stopped = true;
    abort.abort();
    clearTimeout(pushTimer);
    clearInterval(ipsTimer);
    stopListening?.();
    finish(why);
  }

  return {
    done,
    state: () => ({ ...state }),
    async start() {
      writeState();
      stopListening = claude.onChange?.(() => schedulePush()) ?? null;
      await refreshIps();
      ipsTimer = setInterval(refreshIps, t.ipsMs);
      ipsTimer.unref?.();
      await claude.refresh?.();
      loop().catch(handle);
    },
    stop,
    pushNow: () => pushRows(),
  };
}

// ---------- run as a program ----------

function paths(env = process.env) {
  const home = env.T3_BOARD_HOME || path.join(os.homedir(), '.t3-board');
  return { home, config: path.join(home, 'sender.json'), state: path.join(home, 'sender-state.json'), log: path.join(home, 'logs', 'sender.log') };
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function logTo(file) {
  return (line) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.appendFileSync(file, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
    } catch { /* no log, no harm */ }
  };
}

function notifyMac(text) {
  const quoted = `"${String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  execFile('/usr/bin/osascript', ['-e', `display notification ${quoted} with title "T3 Board sender"`], { timeout: 10_000 }, () => {});
}

/** This Mac as the board knows it: T3 Code's environment id when there is one, so its chats sit with its T3 sessions. */
export function machineIdentity(env = process.env, saved = null) {
  const t3Home = env.T3_HOME || path.join(os.homedir(), '.t3');
  let id = null;
  try { id = fs.readFileSync(path.join(t3Home, 'userdata', 'environment-id'), 'utf8').trim(); } catch { /* no T3 Code here */ }
  if (!id || !MACHINE_ID.test(id)) id = typeof saved?.machine?.id === 'string' && /^sender-[0-9a-f-]{36}$/.test(saved.machine.id) ? saved.machine.id : `sender-${randomUUID()}`;
  const name = (env.T3_BOARD_MACHINE_NAME || localMachineName()).replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, 60) || 'Other Mac';
  return { id, name };
}

const agoText = (iso) => {
  const ms = Date.now() - Date.parse(iso ?? '');
  if (Number.isNaN(ms)) return null;
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s ago` : s < 7200 ? `${Math.round(s / 60)} min ago` : s < 172_800 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86_400)} days ago`;
};

async function join(rawTarget, rawCode, env) {
  const files = paths(env);
  const target = cleanTarget(rawTarget);
  if (!target) throw new Error('give the board\'s address like https://<board Mac>.<tailnet>.ts.net (copy the whole command from the board)');
  const code = String(rawCode ?? '').trim();
  if (!/^[A-Za-z0-9-]{4,20}$/.test(code)) throw new Error('that is not a join code; copy a new command from the board (Settings → Other computers)');
  const machine = machineIdentity(env, readJson(files.config) ?? readJson(`${files.config}.off`));
  const res = await fetch(`${target}/api/push/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-t3-board': '1' },
    body: JSON.stringify({ protocol: PROTOCOL, code, machine, ips: await readTailscaleIps() }),
    signal: AbortSignal.timeout(20_000),
  }).catch((error) => { throw new Error(`the board did not answer at ${target} (${error?.cause?.code ?? error?.message ?? 'no answer'}): is that Mac awake, and this one on Tailscale?`); });
  let json = null;
  try { json = await res.json(); } catch { /* no body */ }
  if (res.status !== 200 || typeof json?.token !== 'string' || !TOKEN.test(json.token)) {
    const why = json?.error ?? `answer ${res.status}`;
    throw new Error(res.status === 403 && /forbidden host/.test(why)
      ? 'the board refused this Mac: both Macs must be signed in to Tailscale as the board\'s owner, and the board must be in remote mode'
      : why);
  }
  await storeToken(SENDER_SERVICE, target, json.token);
  const board = { name: typeof json.board?.name === 'string' ? json.board.name.slice(0, 60) : 'the board' };
  writeJsonAtomic(files.config, { version: 1, target, machine, board, joinedAt: new Date().toISOString() });
  try { fs.rmSync(`${files.config}.off`, { force: true }); } catch { /* none */ }
  writeJsonAtomic(files.state, { target, lastOkAt: null, lastError: null, rows: 0, protocol: PROTOCOL, removed: false, updatedAt: new Date().toISOString() });
  logTo(files.log)(`joined ${board.name} at ${target} as ${machine.name}`);
  console.log(`Joined ${board.name} (${target}) as ${machine.name}.`);
}

async function run(env) {
  const files = paths(env);
  const log = logTo(files.log);
  const config = readJson(files.config);
  if (!config?.target || !config?.machine?.id) {
    log('stopped: no sender.json (run: t3-board send on <address> <code>)');
    return 0;
  }
  const token = await keychainToken(config.target, SENDER_SERVICE);
  if (!token) {
    // Often only for a moment (at login the Keychain may not answer yet, or `security` hit its 5 s limit), so this
    // exits non-zero: KeepAlive { SuccessfulExit: false } starts it again after ThrottleInterval. Only a 401 stops it.
    const before = readJson(files.state) ?? {};
    const lastError = 'no token in the Keychain (trying again every 30 s); if this stays, copy a new command from the board and run it again';
    writeJsonAtomic(files.state, { ...before, target: config.target, lastError, protocol: PROTOCOL, removed: before.removed === true, updatedAt: new Date().toISOString() });
    if (before.lastError !== lastError) log('waiting: no token in the Keychain; trying again in 30 s');
    return 1;
  }
  const claude = openClaudeSessions({
    home: env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
    appDir: path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'),
    mask: maskSecrets,
  });
  claude.start();
  // Settle / Unsettle of this Mac's T3 Code sessions, when the board asks: only with T3 Code here (its environment
  // id is this sender's id). T3_BOARD_NO_ACTIONS=1 switches it off.
  const t3Home = env.T3_HOME || path.join(os.homedir(), '.t3');
  const actions = String(config.machine.id).startsWith('sender-') ? null : createT3Actions({ t3Home, disabled: env.T3_BOARD_NO_ACTIONS === '1' });
  const sender = openSender({
    target: config.target, machine: config.machine, token, claude, stateFile: files.state, log, notify: notifyMac,
    ips: () => readTailscaleIps(), boardName: config.board?.name ?? 'the board', actions,
  });
  log(`started: sending to ${config.board?.name ?? config.target}`);
  const stop = () => sender.stop();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await sender.start();
  const why = await sender.done;
  claude.close();
  log(`ended: ${why}`);
  return 0;
}

async function off(env) {
  const files = paths(env);
  const config = readJson(files.config);
  if (!config?.target) { console.log('The sender is not set up on this Mac.'); return 0; }
  const token = await keychainToken(config.target, SENDER_SERVICE);
  if (token) {
    try {
      await fetch(`${config.target}/api/push/leave`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-t3-board': '1', authorization: `Bearer ${token}` },
        body: JSON.stringify({ protocol: PROTOCOL, machine: config.machine }),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* best effort: the board drops it when stopped there too */ }
  }
  dropToken(SENDER_SERVICE, config.target);
  fs.renameSync(files.config, `${files.config}.off`);
  const state = readJson(files.state) ?? {};
  writeJsonAtomic(files.state, { ...state, lastError: 'switched off on this Mac', updatedAt: new Date().toISOString() });
  logTo(files.log)('switched off');
  console.log(`This Mac's Claude Code chats are no longer sent to ${config.board?.name ?? config.target}.`);
  return 0;
}

function status(env) {
  const files = paths(env);
  const config = readJson(files.config);
  if (!config) { console.log('sending: off (t3-board send on <address> <code>; copy the command from the board)'); return 0; }
  const state = readJson(files.state) ?? {};
  console.log(`sending to: ${config.board?.name ?? '?'} (${config.target}) as ${config.machine?.name ?? '?'}`);
  console.log(`last answer: ${state.lastOkAt ? agoText(state.lastOkAt) : 'none yet'}`);
  console.log(`chats sent: ${state.rows ?? 0}`);
  if (state.removed) console.log('removed: the board stopped showing this Mac; copy a new command from its Settings to send again');
  if (state.lastError) console.log(`last problem: ${state.lastError}`);
  return 0;
}

function doctorLine(env) {
  const files = paths(env);
  const config = readJson(files.config);
  if (!config) return 0;
  const state = readJson(files.state) ?? {};
  const to = config.board?.name ?? config.target;
  const fresh = state.lastOkAt && Date.now() - Date.parse(state.lastOkAt) < 2 * 60_000;
  if (state.removed) console.log(`fix  sender: ${to} stopped showing this Mac; copy a new command from the board (Settings → Other computers) and run it here`);
  else if (fresh) console.log(`ok   sender: sending to ${to}, answered ${agoText(state.lastOkAt)}`);
  else console.log(`fix  sender: ${to} last answered ${state.lastOkAt ? agoText(state.lastOkAt) : 'never'}${state.lastError ? ` (${state.lastError})` : ''}; see: t3-board send status`);
  return 0;
}

async function waitFirst(seconds, env) {
  const files = paths(env);
  const started = Date.now();
  const config = readJson(files.config) ?? {};
  const to = config.board?.name ?? config.target ?? 'the board';
  let state = {};
  while (Date.now() - started < seconds * 1000) {
    state = readJson(files.state) ?? {};
    if (state.lastOkAt && Date.parse(state.lastOkAt) >= started - 1000) {
      console.log(`Sending ${state.rows ?? 0} Claude Code chat${state.rows === 1 ? '' : 's'} to ${to}.`);
      return 0;
    }
    if (state.removed) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  console.error(`No answer from ${to} within ${seconds} s${state.lastError ? `: ${state.lastError}` : ''}. See: t3-board send status (log: ${files.log})`);
  return 1;
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command, ...rest] = argv;
  switch (command) {
    case 'join': await join(rest[0], rest[1], env); return 0;
    case 'run': return run(env);
    case 'off': return off(env);
    case 'status': return status(env);
    case 'doctor': return doctorLine(env);
    case 'wait-first': return waitFirst(Number(rest[0]) || 20, env);
    case 'source': console.log(SENDER_SOURCE); return 0;
    default:
      console.error('usage: sender.mjs join <https://board address> <CODE> | run | off | status | doctor | wait-first <s> | source');
      return 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(`t3-board send: ${error?.message ?? error}`); process.exitCode = 1; });
}
