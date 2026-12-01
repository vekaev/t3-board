// The only place the board asks T3 Code to change something.
// It never writes T3's files. It speaks to T3's own WebSocket API (the one T3's page uses) with an
// access token that is made for one call, lives two minutes at most, and is revoked right after.
// Allowed actions: settle, unsettle, rename, retitle, pin, unpin (WebSocket API); send and start (the t3 command).
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';


function findCli(t3Home) {
  const own = path.join(t3Home, 'bin', 't3');
  // Only for the real T3 Code folder: a test's made-up folder must never find the real command.
  if (fs.existsSync(own) || path.resolve(t3Home) !== path.join(os.homedir(), '.t3')) return own;
  const dirs = [...String(process.env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, 't3');
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* next */ }
  }
  return own;
}
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

// settle / unsettle; rename (one session, with `title`); retitle (T3 Code writes a new title itself).
export const ACTIONS = ['settle', 'unsettle', 'rename', 'retitle', 'pin', 'unpin'];
const MAX_TITLE = 200;
const MAX_IDS = 50;
const CALL_TIMEOUT_MS = 8000;
const PER_COMMAND_MS = 500;
const MAX_WAIT_MS = 30000;

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function buildCommand(action, threadId, commandId, { title } = {}) {
  if (action === 'settle') return { type: 'thread.settle', commandId, threadId };
  if (action === 'unsettle') return { type: 'thread.unsettle', commandId, threadId, reason: 'user' };
  if (action === 'rename') return { type: 'thread.metadata.update', commandId, threadId, title };
  if (action === 'retitle') return { type: 'thread.metadata.update', commandId, threadId, regenerateTitle: true };
  if (action === 'pin') return { type: 'thread.pin', commandId, threadId };
  if (action === 'unpin') return { type: 'thread.unpin', commandId, threadId };
  throw fail('unknown action');
}

function defaultRun(file, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    // SIGKILL: a command that ignores a polite stop must not hold every later call.
    const child = execFile(file, args, { timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 1e6 }, (error, stdout) => {
      // Never pass stdout or stderr on: stdout holds the token.
      if (error) reject(fail('the t3 command failed', 502));
      else resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

const MAX_MESSAGE = 8000;
const MAX_SEND = 20;

/** A message for an agent as it may be sent: text, trimmed, at most 8000 characters. */
export function cleanMessage(value) {
  const text = typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : '';
  if (!text) throw fail('a message is needed');
  if (text.length > MAX_MESSAGE) throw fail(`a message is at most ${MAX_MESSAGE} characters`);
  return text;
}

/** A git ref name as `--worktree` may take it: no spaces, no leading dash, no `..`. */
export function isRefName(value) {
  return typeof value === 'string' && value.length <= 200 && /^[A-Za-z0-9][A-Za-z0-9._/@-]*$/.test(value) && !value.includes('..');
}

/** The new session's id from `t3 thread start --json`, which may print other lines around the JSON. */
export function parseStarted(stdout) {
  const text = String(stdout ?? '');
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from === -1 || to <= from) return null;
  try {
    const id = JSON.parse(text.slice(from, to + 1))?.threadId;
    return typeof id === 'string' && id && id.length <= 200 ? id : null;
  } catch {
    return null;
  }
}

// The token and session id from the command's output, which may carry other lines around the JSON.
export function parseIssued(stdout) {
  const text = String(stdout ?? '');
  const from = text.indexOf('{');
  const to = text.lastIndexOf('}');
  if (from === -1 || to <= from) return null;
  try {
    const issued = JSON.parse(text.slice(from, to + 1));
    return typeof issued?.token === 'string' && issued.token ? issued : null;
  } catch {
    return null;
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** T3 Code's own words for why it refused a command, from an Exit frame; '' when it gave none. */
export function refusalReason(exit) {
  const causes = Array.isArray(exit?.cause) ? exit.cause : [exit?.cause];
  for (const cause of causes) {
    const message = cause?.error?.message ?? cause?.error?.detail;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 400);
  }
  return '';
}

// One socket, one request per thread, answers matched by request id.
// Resolves with thread id -> true, or the refusal reason ('' when none); with null when the socket never opened.
function defaultDispatch({ port, ticket, commands, WebSocketImpl = globalThis.WebSocket }) {
  return new Promise((resolve) => {
    const results = new Map();
    let opened = false;
    const ws = new WebSocketImpl(`ws://127.0.0.1:${port}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`);
    const finish = () => { clearTimeout(timer); try { ws.close(); } catch {} resolve(opened ? results : null); };
    const timer = setTimeout(finish, Math.min(MAX_WAIT_MS, CALL_TIMEOUT_MS + PER_COMMAND_MS * commands.length));
    ws.onopen = () => {
      opened = true;
      commands.forEach((command, index) => {
        ws.send(JSON.stringify({ _tag: 'Request', id: String(index + 1), tag: 'orchestration.dispatchCommand', payload: command, headers: [] }));
      });
    };
    ws.onmessage = (event) => {
      let frames;
      try { frames = JSON.parse(String(event.data)); } catch { return; }
      for (const frame of Array.isArray(frames) ? frames : [frames]) {
        if (frame?._tag !== 'Exit') continue;
        const index = Number(frame.requestId) - 1;
        if (!commands[index]) continue;
        results.set(commands[index].threadId, frame.exit?._tag === 'Success' ? true : refusalReason(frame.exit));
      }
      if (results.size === commands.length) finish();
    };
    ws.onerror = finish;
    ws.onclose = finish;
  });
}

export function createT3Actions({ t3Home, run = defaultRun, dispatch = defaultDispatch, fetchImpl = globalThis.fetch, disabled = false } = {}) {
  // T3 Code puts its command in <T3_HOME>/bin; an install elsewhere (Homebrew, a release build) is found on the PATH.
  const cli = findCli(t3Home);
  const runtimeFile = path.join(t3Home, 'userdata', 'server-runtime.json');
  let busy = Promise.resolve();

  function status() {
    if (disabled) return { ok: false, error: 'actions are switched off' };
    if (!fs.existsSync(cli)) return { ok: false, error: 'the t3 command was not found' };
    if (!fs.existsSync(runtimeFile)) return { ok: false, error: 'T3 Code is not running' };
    // After a crash the file can stay behind and name a port that now belongs to something else.
    try {
      const pid = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).pid;
      if (Number.isInteger(pid) && pid > 0 && !isRunning(pid)) return { ok: false, error: 'T3 Code is not running' };
    } catch {
      return { ok: false, error: 'T3 Code is not running' };
    }
    return { ok: true, error: null };
  }

  async function organizeNow(ids, action, extra = {}) {
    const state = status();
    if (!state.ok) throw fail(state.error, 503);
    let port;
    try { port = Number(JSON.parse(fs.readFileSync(runtimeFile, 'utf8')).port); } catch { port = NaN; }
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw fail('T3 Code is not running', 503);

    let issued;
    try {
      issued = parseIssued(await run(cli, ['auth', 'session', 'issue', '--scope', 'orchestration:operate', '--ttl', '2m', '--label', 't3-board', '--json']));
    } catch {
      issued = null;
    }
    if (!issued) throw fail('could not get access to T3 Code', 502);
    try {
      const ticketAnswer = await fetchImpl(`http://127.0.0.1:${port}/api/auth/websocket-ticket/rpc`, {
        method: 'POST', headers: { authorization: `Bearer ${issued.token}` }, signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      if (!ticketAnswer.ok) throw fail('T3 Code refused the board', 502);
      const { ticket } = await ticketAnswer.json();
      const commands = ids.map((threadId) => buildCommand(action, threadId, `t3-board:${crypto.randomUUID()}`, extra));
      const results = await dispatch({ port, ticket, commands });
      if (!results) throw fail('T3 Code did not answer', 502);
      const done = ids.filter((id) => results.get(id) === true);
      const failed = ids.filter((id) => results.get(id) !== true);
      const reasons = Object.fromEntries(failed.filter((id) => typeof results.get(id) === 'string' && results.get(id)).map((id) => [id, results.get(id)]));
      return Object.keys(reasons).length ? { action, done, failed, reasons } : { action, done, failed };
    } catch (error) {
      if (error.status) throw error;
      throw fail('T3 Code did not answer', 502);
    } finally {
      // The token dies in two minutes anyway; revoking is the tidy path.
      if (issued?.sessionId) await run(cli, ['auth', 'session', 'revoke', String(issued.sessionId)]).catch(() => {});
    }
  }

  // One call at a time: each call makes and revokes its own token.
  function organize(ids, action, { title } = {}) {
    if (!ACTIONS.includes(action)) throw fail(`action must be one of ${ACTIONS.join(', ')}`);
    let clean;
    if (action === 'rename') {
      clean = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
      if (!clean) throw fail('a new name is needed');
      if (clean.length > MAX_TITLE) throw fail(`a name is at most ${MAX_TITLE} characters`);
      if (Array.isArray(ids) && new Set(ids).size > 1) throw fail('rename one session at a time');
    }
    if (!Array.isArray(ids) || ids.length === 0) throw fail('ids must be a non-empty list');
    if (ids.length > MAX_IDS) throw fail(`at most ${MAX_IDS} sessions at once`);
    if (ids.some((id) => typeof id !== 'string' || !id || id.length > 200)) throw fail('ids must be thread ids');
    const unique = [...new Set(ids)];
    const next = busy.then(() => organizeNow(unique, action, action === 'rename' ? { title: clean } : {}));
    busy = next.catch(() => {});
    return next;
  }

  // A message to each session's agent, through T3 Code's own `t3 thread send` (a busy session gets it as
  // its next turn; nothing is interrupted). The text goes on stdin, never on the command line.
  function send(ids, message) {
    const text = cleanMessage(message);
    if (!Array.isArray(ids) || ids.length === 0) throw fail('ids must be a non-empty list');
    if (ids.length > MAX_SEND) throw fail(`at most ${MAX_SEND} sessions at once`);
    if (ids.some((id) => typeof id !== 'string' || !id || id.length > 200)) throw fail('ids must be thread ids');
    const unique = [...new Set(ids)];
    const next = busy.then(async () => {
      const state = status();
      if (!state.ok) throw fail(state.error, 503);
      const done = [];
      const failed = [];
      for (const threadId of unique) {
        try {
          await run(cli, ['thread', 'send', threadId, '-'], { input: text });
          done.push(threadId);
        } catch {
          failed.push(threadId);
        }
      }
      return { action: 'send', done, failed };
    });
    busy = next.catch(() => {});
    return next;
  }

  // A new session in a project, through T3 Code's own `t3 thread start` (the project's default model, or the
  // provider and model given).
  // The message goes on stdin, never on the command line. With `base` it runs in a new git worktree made from
  // that branch, tag or commit instead of the project folder.
  function start({ projectId, message, title, base, provider = '', model = '' } = {}) {
    const text = cleanMessage(message);
    if (typeof projectId !== 'string' || !projectId || projectId.length > 200 || projectId.startsWith('-')) throw fail('a project is needed');
    const name = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
    if (name.length > MAX_TITLE) throw fail(`a name is at most ${MAX_TITLE} characters`);
    const from = typeof base === 'string' ? base.trim() : '';
    if (from && !isRefName(from)) throw fail('the worktree base must be a branch, tag or commit name');
    // Both or neither: T3 Code needs the provider with the model. No option-looking or odd values reach the CLI.
    if (Boolean(provider) !== Boolean(model)) throw fail('a model needs its provider');
    if (provider && (!MODEL_NAME.test(provider) || !MODEL_NAME.test(model))) throw fail('that model name is not allowed');
    const next = busy.then(async () => {
      const state = status();
      if (!state.ok) throw fail(state.error, 503);
      const args = ['thread', 'start', '--json'];
      if (name) args.push('--title', name);
      if (from) args.push('--worktree', from);
      if (provider) args.push('--provider', provider, '--model', model);
      args.push(projectId, '-');
      const threadId = parseStarted(await run(cli, args, { input: text }));
      if (!threadId) throw fail('T3 Code did not say which session it started', 502);
      return { action: 'start', threadId };
    });
    busy = next.catch(() => {});
    return next;
  }

  // Adds a folder as a T3 Code project (`t3 project add`), for the bug button when the board's own code is not
  // a project yet. Only an absolute path that is a folder.
  function addProject({ folder, title } = {}) {
    if (typeof folder !== 'string' || !path.isAbsolute(folder) || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw fail('a project needs an existing folder');
    const name = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE) : '';
    const next = busy.then(async () => {
      const state = status();
      if (!state.ok) throw fail(state.error, 503);
      await run(cli, ['project', 'add', ...(name ? ['--title', name] : []), folder]);
      return { action: 'project.add' };
    });
    busy = next.catch(() => {});
    return next;
  }

  return { organize, send, start, status, addProject };
}
