// Claude Code sessions kept on this Mac: `<home>/projects/<folder>/<sessionId>.jsonl` (home is
// CLAUDE_CONFIG_DIR, else ~/.claude). Read-only: files are opened for reading and nothing there is ever written.
//
// Each file is a transcript, one JSON object per line. Only its first 64 KB (start time, first prompt,
// fork link, scheduled-task mark) and its last 64 KB (title, folder, branch, entrypoint, status, last words)
// are read, cached per (path, mtime, size). Pull requests come from `pr-link` lines anywhere in a shown file:
// the whole file is scanned once, then only the bytes added since. A stat pass every 5 s re-reads only files
// that changed. Shown: sessions that T3 Code did not start or run (entrypoint "t3-code" is listed by T3 Code
// already) and that hold at least one prompt a person typed. See "Claude Code sessions" in docs/ARCHITECTURE.md.

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { deriveThread } from './derive.mjs';

export const CLAUDE_PREFIX = 'claude:';
export const CLAUDE_PROJECT_PREFIX = 'claude-project:';
export const CLAUDE_REFUSAL = 'a Claude Code session: only Settle and Unsettle work here; rename, pin or write to it in Claude Code';

const PART_BYTES = 64 * 1024;
const GROW_MAX_BYTES = 2 * 1024 * 1024;
const DETAIL_BYTES = 4 * 1024 * 1024;
// A file written to this recently belongs to a session that is still at work.
const LIVE_MS = 90_000;
// An idle session untouched this long looks settled, so the Open list is not flooded (one archived in the Claude
// app settles at once). A question or a tool call left waiting for LEFT_BEHIND_MS is taken as left behind (the
// window was closed): idle.
const SETTLE_AFTER_MS = 30 * 86_400_000;
const LEFT_BEHIND_MS = 7 * 86_400_000;
// The Claude app's own list of its Code sessions (title, archived, scheduled task) is looked at this often.
const APP_REFRESH_MS = 30_000;
const APP_HEAD_BYTES = 4096;
const APP_CLI_ID = /"cliSessionId"\s*:\s*"([0-9a-fA-F-]{8,})"/;
// A tool call that runs without asking (bypassPermissions) may write nothing until it ends: working this long.
const QUIET_TOOL_MS = 30 * 60_000;
const PR_SCAN_BYTES = 1024 * 1024;
const PR_MARK = Buffer.from('"pr-link"');
const REFRESH_MS = 5000;
const READ_AT_ONCE = 16;
const ROW_TEXT_CHARS = 600;
const TITLE_CHARS = 80;
const TIMELINE_ITEMS = 60;
const TIMELINE_CHARS = 1200;
const LAST_WORDS_CHARS = 20000;
const SKIP_FOLDER = '-private-var-folders-';
const SESSION_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}\.jsonl$/;

const MESSAGE_TYPES = new Set(['user', 'assistant', 'system', 'attachment']);
const NOT_HUMAN_TURN = new Set(['task_notification', 'task-notification', 'peer', 'scheduled', 'host_synthetic']);
const NOT_PROMPT_START = ['<command-name>', '<command-message>', '<local-command-', '[Request interrupted', '<task-notification>', '<system-reminder>', 'Caveat:', '<bash-'];
const FINISHED_STOPS = new Set(['end_turn', 'stop_sequence']);
const PLAN_TOOL = 'ExitPlanMode';
// Subagent calls: their own files say whether they run (subagentsRunning), never "may need you".
const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
// Permission modes in which Claude Code never stops to ask before a tool runs.
const NO_ASK_MODES = new Set(['bypassPermissions', 'dontAsk']);

// ---------- pure helpers ----------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value : '');
const toMs = (iso) => {
  const ms = Date.parse(iso ?? '');
  return Number.isNaN(ms) ? null : ms;
};

/** Cut by characters, never in the middle of a surrogate pair. */
export function cut(value, max) {
  if (value.length <= max) return value;
  let end = max - 1;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

/** The single-quoted shell form of a folder: `'it'\''s'`. */
export function shellQuote(folder) {
  return `'${String(folder).replace(/'/g, `'\\''`)}'`;
}

/**
 * The line the owner pastes into Terminal. A folder with a control character (C0, DEL or C1) is left out: quoting
 * does not stop a terminal or line editor from acting on one (^U, ESC[201~ ending a bracketed paste).
 */
export function resumeCommand(cwd, sessionId) {
  return cwd && !/[\0-\x1f\x7f-\x9f]/.test(cwd) ? `cd ${shellQuote(cwd)} && claude --resume ${sessionId}` : `claude --resume ${sessionId}`;
}

function contentBlocks(line) {
  const content = line?.message?.content;
  return Array.isArray(content) ? content.filter(isObject) : [];
}

/** The text a person typed, when this line is a real prompt (see "Claude Code sessions" in ARCHITECTURE.md); else null. */
export function promptText(line) {
  if (!isObject(line) || line.type !== 'user' || 'toolUseResult' in line) return null;
  if (line.isMeta === true || line.isCompactSummary === true || line.isSidechain === true) return null;
  if (line.promptSource === 'system' || NOT_HUMAN_TURN.has(line.turnOrigin)) return null;
  if (isObject(line.origin) && line.origin.kind != null && line.origin.kind !== 'human') return null;
  const content = line.message?.content;
  let words;
  if (typeof content === 'string') words = content;
  else if (Array.isArray(content)) {
    if (content.some((block) => block?.type === 'tool_result')) return null;
    const parts = content.filter((block) => block?.type === 'text' && typeof block.text === 'string');
    if (parts.length === 0) return null;
    words = parts.map((block) => block.text).join('\n');
  } else return null;
  const start = words.trimStart();
  if (start === '' || NOT_PROMPT_START.some((mark) => start.startsWith(mark))) return null;
  return words;
}

function isInterrupt(line) {
  if (line?.type !== 'user' || line.isSidechain === true) return false;
  const content = line.message?.content;
  const words = typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => text(b.text)).join('') : '';
  return words.trimStart().startsWith('[Request interrupted');
}

/** Parses JSON lines; a broken one is skipped. `partialStart`: the first piece is cut, drop it. */
export function parseLines(buffer, { partialStart = false, partialEnd = false, offset = 0 } = {}) {
  const out = [];
  let start = 0;
  if (partialStart) {
    const first = buffer.indexOf(10);
    if (first === -1) return out;
    start = first + 1;
  }
  while (start < buffer.length) {
    let end = buffer.indexOf(10, start);
    if (end === -1) {
      if (partialEnd) break;
      end = buffer.length;
    }
    if (end > start) {
      try {
        const value = JSON.parse(buffer.toString('utf8', start, end));
        if (isObject(value)) out.push({ at: offset + start, line: value });
      } catch { /* one bad line never stops the rest */ }
    }
    start = end + 1;
  }
  return out;
}

/** What the start of a file says: start time, first prompt, fork link, whether a schedule started it. */
export function readHead(entries) {
  const head = { createdAt: null, firstPrompt: null, prompts: 0, scheduled: false, sawUser: false, forkedFrom: null, entrypoint: null, permissionMode: null };
  for (const { line } of entries) {
    head.createdAt ??= typeof line.timestamp === 'string' ? line.timestamp : null;
    if (!head.forkedFrom && isObject(line.forkedFrom) && typeof line.forkedFrom.sessionId === 'string') head.forkedFrom = line.forkedFrom.sessionId;
    // The first value: who started the session (a T3 Code run later resumed in a terminal is still T3 Code's).
    if (MESSAGE_TYPES.has(line.type) && line.isSidechain !== true && typeof line.entrypoint === 'string') head.entrypoint ??= line.entrypoint;
    if (line.type !== 'user' || line.isSidechain === true) continue;
    if (!head.sawUser) {
      head.sawUser = true;
      head.scheduled = line.turnOrigin === 'scheduled';
    }
    const prompt = promptText(line);
    if (prompt !== null) {
      head.prompts += 1;
      head.firstPrompt ??= cut(prompt, ROW_TEXT_CHARS * 4);
      if (typeof line.permissionMode === 'string') head.permissionMode = line.permissionMode;
    }
  }
  return head;
}

/** Adds a `pr-link` line to `prs` (keyed by repository#number; the newest line of a PR wins). */
function addPrLink(prs, line) {
  if (line?.type !== 'pr-link' || typeof line.prRepository !== 'string' || !Number.isInteger(Number(line.prNumber))) return;
  const url = typeof line.prUrl === 'string' ? line.prUrl : null;
  prs.set(`${line.prRepository}#${line.prNumber}`, { repository: line.prRepository, number: Number(line.prNumber), url, at: line.timestamp ?? null });
}

/**
 * What the end of a file says. Lines are in file order. The status needs the file's mtime and the clock,
 * so it is worked out later (`statusOf`) from what is kept here.
 */
export function readTail(entries) {
  const tail = {
    customTitle: null, aiTitle: null, entrypoint: null, cwd: null, gitBranch: null, lastMessageAt: null, model: null,
    prompts: 0, lastPrompt: null, lastAssistant: null, last: null, pending: new Map(), prs: new Map(), tokens: null, sawMessage: false, permissionMode: null,
  };
  let group = null; // the assistant message being read (one line per content block, same message id)
  for (const { line } of entries) {
    const type = line.type;
    if (type === 'custom-title' && typeof line.customTitle === 'string') tail.customTitle = line.customTitle;
    else if (type === 'ai-title' && typeof line.aiTitle === 'string') tail.aiTitle = line.aiTitle;
    else if (type === 'pr-link') addPrLink(tail.prs, line);
    else if (type === 'cost-state' && isObject(line.modelUsage)) {
      const tokens = { input: 0, output: 0 };
      for (const usage of Object.values(line.modelUsage)) {
        tokens.input += Number(usage?.inputTokens) || 0;
        tokens.output += Number(usage?.outputTokens) || 0;
      }
      tail.tokens = tokens;
    }
    if (!MESSAGE_TYPES.has(type) || line.isSidechain === true) continue;
    tail.sawMessage = true;
    if (typeof line.entrypoint === 'string') tail.entrypoint = line.entrypoint;
    if (typeof line.cwd === 'string' && line.cwd) tail.cwd = line.cwd;
    if (typeof line.gitBranch === 'string') tail.gitBranch = line.gitBranch;
    if (typeof line.timestamp === 'string' && (type === 'user' || type === 'assistant')) tail.lastMessageAt = line.timestamp;
    if (type === 'assistant') {
      const message = line.message ?? {};
      if (typeof message.model === 'string' && !message.model.startsWith('<')) tail.model = message.model;
      if (!group || group.id !== message.id || message.id == null) group = { id: message.id ?? null, text: '', at: line.timestamp ?? null };
      for (const block of contentBlocks(line)) {
        if (block.type === 'text' && typeof block.text === 'string') group.text += (group.text ? '\n' : '') + block.text;
        if (block.type === 'tool_use' && typeof block.id === 'string') tail.pending.set(block.id, { name: text(block.name), input: block.input, at: line.timestamp ?? null });
      }
      if (group.text.trim()) tail.lastAssistant = { text: group.text, at: group.at };
      tail.last = { kind: 'assistant', stop: message.stop_reason ?? null, at: line.timestamp ?? null };
    } else if (type === 'user') {
      group = null;
      const results = contentBlocks(line).filter((block) => block.type === 'tool_result');
      for (const block of results) tail.pending.delete(block.tool_use_id);
      const prompt = promptText(line);
      if (prompt !== null) {
        tail.prompts += 1;
        tail.lastPrompt = { text: prompt, at: line.timestamp ?? null };
        if (typeof line.permissionMode === 'string') tail.permissionMode = line.permissionMode;
        tail.pending.clear();
        tail.last = { kind: 'prompt', at: line.timestamp ?? null };
      } else if (isInterrupt(line)) {
        tail.pending.clear();
        tail.last = { kind: 'interrupt', at: line.timestamp ?? null };
      } else if (results.length > 0) {
        tail.last = { kind: 'tool_result', at: line.timestamp ?? null };
      }
    }
  }
  return tail;
}

/** The newest pending tool call named `name`, or null. */
function pendingNamed(pending, name) {
  let found = null;
  for (const tool of pending.values()) if (tool.name === name) found = tool;
  return found;
}

/** The newest AskUserQuestion still waiting for its answer, or null. */
const pendingAsk = (pending) => pendingNamed(pending, 'AskUserQuestion');

/** The newest pending tool call that is not a subagent, or null. */
function pendingTool(pending) {
  let found = null;
  for (const tool of pending.values()) if (!SUBAGENT_TOOLS.has(tool.name)) found = tool;
  return found;
}

function askQuestions(tool) {
  const list = Array.isArray(tool?.input?.questions) ? tool.input.questions : [];
  return list.filter(isObject);
}

/**
 * Honest and simple (no "got no answer" alarm):
 * a pending AskUserQuestion -> 'input'; a pending ExitPlanMode -> 'approval' (both wait for the person);
 * the last turn finished -> 'ready'; interrupted -> 'idle'; the file changed in the last 90 s (or a subagent
 * is running) -> 'working'. A quiet file with a tool call pending: with permissions bypassed the tool may
 * just be slow -> 'working' for 30 min, then 'idle'; otherwise Claude Code may be showing a permission prompt
 * -> 'approval' ("may need your approval"). Anything left waiting for more than 7 days -> 'idle'.
 */
export function statusOf(tail, { mtimeMs, now, subagentsRunning = 0, headMode = null }) {
  const quiet = now - mtimeMs;
  const left = quiet > LEFT_BEHIND_MS;
  if (!left && pendingAsk(tail.pending)) return 'input';
  if (!left && pendingNamed(tail.pending, PLAN_TOOL)) return 'approval';
  if (tail.last?.kind === 'assistant' && FINISHED_STOPS.has(tail.last.stop)) return 'ready';
  if (tail.last?.kind === 'interrupt') return 'idle';
  if (quiet <= LIVE_MS || subagentsRunning > 0) return 'working';
  if (!left && pendingTool(tail.pending)) {
    if (NO_ASK_MODES.has(tail.permissionMode ?? headMode)) return quiet <= QUIET_TOOL_MS ? 'working' : 'idle';
    return 'approval';
  }
  return 'idle';
}

/** The words for a session waiting on the person ('input' or 'approval'), or null. */
function waitingWords(tail, status) {
  if (status === 'input') return text(askQuestions(pendingAsk(tail.pending))[0]?.question) || 'Waiting for your answer';
  if (status !== 'approval') return null;
  if (pendingNamed(tail.pending, PLAN_TOOL)) return 'A plan is waiting for your approval';
  const tool = pendingTool(tail.pending);
  return `${tool?.name || 'A tool call'} has been waiting: it may need your approval`;
}

/** A title: the last custom title, else the last AI title, else the first prompt (masked, cut). */
export function titleOf({ tail, head }, mask) {
  const named = tail.customTitle?.trim() || tail.aiTitle?.trim();
  if (named) return cut(mask(named.replace(/\s+/g, ' ')), 200);
  const prompt = head.firstPrompt ?? tail.lastPrompt?.text;
  if (prompt && prompt.trim()) return cut(mask(prompt).replace(/\s+/g, ' ').trim(), TITLE_CHARS);
  return 'Claude Code session';
}

/** One summary -> a raw row in the shape deriveThread reads, plus `claude` and `lastActivityAt`. */
export function rowFromSummary(summary, { now, mask = (value) => value, parentId = null, rootId = null, app = null, fork = true }) {
  const { sessionId, head, tail, mtimeMs } = summary;
  const id = CLAUDE_PREFIX + sessionId;
  const subagents = summary.subagents ?? { running: 0, total: 0, list: [] };
  const status = statusOf(tail, { mtimeMs, now, subagentsRunning: subagents.running, headMode: head.permissionMode });
  const mtimeIso = new Date(mtimeMs).toISOString();
  const lastActivityAt = tail.lastMessageAt ?? mtimeIso;
  const promptAt = tail.lastPrompt?.at ?? head.createdAt ?? null;
  const askText = waitingWords(tail, status);
  // statusOf already turned a question left for more than 7 days into 'idle', so it settles here too.
  // Archived in the Claude app: settled now, whatever its age (it is not at work).
  const quietMs = now - (toMs(lastActivityAt) ?? mtimeMs);
  const archived = app?.archived === true && status !== 'working';
  const stale = archived || (status !== 'working' && status !== 'input' && status !== 'approval' && quietMs > SETTLE_AFTER_MS);
  const branch = tail.gitBranch && tail.gitBranch !== 'HEAD' ? tail.gitBranch : null;
  const lastAssistantText = tail.lastAssistant?.text ?? null;
  const cwd = tail.cwd ?? null;
  return {
    id,
    projectId: null,
    // The Claude app's title is the one the person sees there; else the transcript's own.
    title: app?.title ? cut(mask(app.title.replace(/\s+/g, ' ').trim()), 200) : titleOf(summary, mask),
    createdAt: head.createdAt ?? mtimeIso,
    updatedAt: mtimeIso,
    branch,
    worktreePath: cwd,
    model: tail.model,
    parentThreadId: parentId,
    rootThreadId: rootId ?? id,
    // A fork, or a side session the Claude app started from it (nested under it, not marked a fork).
    relationship: parentId && fork ? 'fork' : null,
    forkedFromThreadId: parentId && fork ? parentId : null,
    settledOverride: stale ? 'settled' : null,
    settledAt: stale ? new Date((toMs(lastActivityAt) ?? mtimeMs) + (archived ? 0 : SETTLE_AFTER_MS)).toISOString() : null,
    // Archived in the Claude app (whatever it is doing): the board's Unsettle mark needs to know (claudesettle.mjs).
    archived: app?.archived === true,
    // When it was archived there, so archiving it again after an Unsettle is seen however fast it happens.
    archivedAt: app?.archived === true ? app.archivedAt ?? null : null,
    snoozedUntil: null,
    pinnedAt: null,
    lastVisitedAt: null,
    pullRequests: [...tail.prs.values()].map((pr) => ({ repository: pr.repository, number: pr.number, url: pr.url, source: 'claude', state: 'open', syncedAt: null })),
    runStatus: status === 'working' ? 'running' : status === 'idle' ? null : 'completed',
    runRequestedAt: promptAt,
    runStartedAt: promptAt,
    runCompletedAt: status === 'ready' ? (tail.last?.at ?? tail.lastAssistant?.at ?? null) : null,
    runFailureClass: null,
    liveRunStatus: status === 'working' ? 'running' : null,
    liveRunRequestedAt: status === 'working' ? promptAt : null,
    oldestQueuedAt: null,
    runCount: Math.max(1, head.prompts, tail.prompts),
    pendingInputCount: status === 'input' ? 1 : 0,
    pendingApprovalCount: status === 'approval' ? 1 : 0,
    pendingQuestion: askText ? mask(cut(askText, ROW_TEXT_CHARS * 2)) : null,
    itemCount: 0,
    lastItemAt: new Date(Math.max(mtimeMs, subagents.newestMs ?? 0)).toISOString(),
    pendingBackgroundCount: 0,
    subagentTotal: subagents.total,
    subagentLive: subagents.running,
    lastUserText: tail.lastPrompt ? cut(tail.lastPrompt.text, ROW_TEXT_CHARS) : null,
    lastUserAt: tail.lastPrompt?.at ?? null,
    lastAssistantText: lastAssistantText ? cut(lastAssistantText, ROW_TEXT_CHARS) : null,
    lastAssistantTail: lastAssistantText ? lastAssistantText.slice(-ROW_TEXT_CHARS) : null,
    lastAssistantAt: tail.lastAssistant?.at ?? null,
    lastActivityAt,
    claude: { sessionId, cwd, entrypoint: tail.entrypoint ?? head.entrypoint ?? null, resume: resumeCommand(cwd, sessionId), inApp: Boolean(app) },
  };
}

/** The Claude app's link that opens a Claude Code session there: claude://resume?session=<id>. */
export function claudeAppUrl(sessionId) {
  return typeof sessionId === 'string' && /^[0-9a-f-]{8,}$/i.test(sessionId) ? `claude://resume?session=${sessionId}` : null;
}

/**
 * One Claude app session record (`claude-code-sessions/<a>/<b>/local_<id>.json`) -> what the board uses of it,
 * keyed by `cliSessionId` (the transcript's id): its title, whether it is archived, whether a scheduled task ran it,
 * and the app session it was forked from or started from (`appParent`, an app id; `fork` when forked by the person).
 */
export function appInfoOf(record) {
  if (!isObject(record) || typeof record.cliSessionId !== 'string') return null;
  const spawned = isObject(record.spawnedFrom) ? record.spawnedFrom : null;
  const forkedFrom = typeof record.forkedFromSessionId === 'string' && record.forkedFromSessionId ? record.forkedFromSessionId : null;
  const spawnedFrom = typeof spawned?.sessionId === 'string' && spawned.sessionId ? spawned.sessionId : null;
  return {
    sessionId: record.cliSessionId,
    appId: typeof record.sessionId === 'string' ? record.sessionId : null,
    appParent: forkedFrom ?? spawnedFrom,
    fork: Boolean(forkedFrom || spawned?.userFork === true),
    title: typeof record.title === 'string' && record.title.trim() ? record.title : null,
    archived: record.isArchived === true,
    // When it was archived there (the app's own clock; the app keeps the last toggle time, so only when archived).
    archivedAt: record.isArchived === true && Number.isFinite(record.archiveSetAtMs) && record.archiveSetAtMs > 0 ? new Date(record.archiveSetAtMs).toISOString() : null,
    scheduled: typeof record.scheduledTaskId === 'string' && record.scheduledTaskId !== '',
  };
}

/** A raw row -> the thread object the page gets, like a T3 one, marked `source: 'claude'`. */
export function threadFromRow(raw, { now } = {}) {
  const thread = deriveThread(raw, { now });
  return {
    ...thread,
    lastActivityAt: raw.lastActivityAt ?? thread.lastActivityAt,
    // The Claude app opens this link on the session (a terminal session is brought into the app first).
    openUrl: claudeAppUrl(raw.claude?.sessionId),
    source: 'claude',
    // `settle`: 'settled' or 'open' while the board's own Settle / Unsettle mark decides (claudesettle.mjs), else null.
    claude: { ...raw.claude, settle: raw.boardSettle ?? null },
  };
}

/**
 * The project a session's folder belongs to: a T3 project on that Mac whose folder is the session's
 * folder or holds it (the deepest one), else a project of its own named after the folder. `idPrefix`
 * keeps another Mac's folders apart from this Mac's (`claude-project:<machine>:<cwd>`).
 */
export function claudeProjectFor(cwd, t3Projects, machineId, idPrefix = '') {
  if (!cwd) return { projectId: null, project: null };
  let best = null;
  for (const project of t3Projects) {
    const root = typeof project.workspaceRoot === 'string' ? project.workspaceRoot.replace(/\/+$/, '') : '';
    if (!root) continue;
    if (cwd === root || cwd.startsWith(`${root}/`)) {
      if (!best || root.length > best.root.length) best = { root, id: project.id };
    }
  }
  if (best) return { projectId: best.id, project: null };
  const id = CLAUDE_PROJECT_PREFIX + idPrefix + cwd;
  return { projectId: id, project: { id, title: path.basename(cwd) || cwd, workspaceRoot: cwd, pinned: false, machineId, source: 'claude' } };
}

// ---------- the reader ----------

async function readPart(handle, start, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, start);
  return buffer.subarray(0, bytesRead);
}

/** Head and tail of one file, growing a part (up to 2 MB) when it holds no message line. */
export async function summarise(file, size) {
  const handle = await fsp.open(file, 'r');
  try {
    if (size <= PART_BYTES * 2) {
      const all = parseLines(await readPart(handle, 0, size));
      return { head: readHead(all), tail: readTail(all) };
    }
    let headBytes = PART_BYTES;
    let headEntries = parseLines(await readPart(handle, 0, headBytes), { partialEnd: true });
    while (!headEntries.some(({ line }) => line.type === 'user') && headBytes < GROW_MAX_BYTES && headBytes < size) {
      headBytes *= 2;
      headEntries = parseLines(await readPart(handle, 0, Math.min(headBytes, size)), { partialEnd: headBytes < size });
    }
    const head = readHead(headEntries);
    // A scheduled run is skipped whatever its end says.
    if (head.scheduled) return { head, tail: readTail([]) };
    let tailBytes = PART_BYTES;
    let tail;
    for (;;) {
      const start = Math.max(0, size - tailBytes);
      tail = readTail(parseLines(await readPart(handle, start, size - start), { partialStart: start > 0 }));
      if (tail.sawMessage || start === 0 || tailBytes >= GROW_MAX_BYTES) break;
      tailBytes *= 2;
    }
    return { head, tail };
  } finally {
    await handle.close();
  }
}

/**
 * `pr-link` lines between byte `from` and `to` of a file -> `{ prs, end }`, where `end` is the byte after the
 * last whole line read (the next scan starts there). Only lines holding `"pr-link"` are parsed; a line longer
 * than 1 MB is passed over (a pr-link line is a few hundred bytes).
 */
export async function scanPrLinks(file, from, to, prs = new Map()) {
  let end = from;
  const handle = await fsp.open(file, 'r');
  try {
    let carry = Buffer.alloc(0);
    let skipping = false; // inside a long line: wait for its newline
    for (let at = from; at < to;) {
      const piece = await readPart(handle, at, Math.min(PR_SCAN_BYTES, to - at));
      if (piece.length === 0) break;
      at += piece.length;
      let buffer = carry.length ? Buffer.concat([carry, piece]) : piece;
      let bufferAt = at - buffer.length;
      if (skipping) {
        const newline = buffer.indexOf(10);
        if (newline === -1) { carry = Buffer.alloc(0); continue; }
        buffer = buffer.subarray(newline + 1);
        bufferAt += newline + 1;
        skipping = false;
        end = bufferAt;
      }
      const whole = buffer.lastIndexOf(10) + 1;
      for (let hit = buffer.indexOf(PR_MARK); hit !== -1 && hit < whole; hit = buffer.indexOf(PR_MARK, hit + 1)) {
        const start = buffer.lastIndexOf(10, hit) + 1;
        const stop = buffer.indexOf(10, hit);
        try { addPrLink(prs, JSON.parse(buffer.toString('utf8', start, stop))); } catch { /* not a whole JSON line */ }
        hit = stop;
      }
      end = bufferAt + whole;
      carry = buffer.subarray(whole);
      if (carry.length > PR_SCAN_BYTES) {
        carry = Buffer.alloc(0);
        skipping = true;
      }
    }
  } finally {
    await handle.close();
  }
  return { prs, end };
}

/**
 * Whether the board shows this session at all. `listed`: the Claude app lists it (a side session the app started
 * holds no prompt a person typed at its start, yet it is the person's).
 */
export function isShown({ head, tail }, { listed = false } = {}) {
  if (!mayShow({ head, tail })) return false;
  return listed || head.prompts + tail.prompts > 0;
}

/** Never shown: started by T3 Code (even when later resumed in a terminal) or last run by it, or a scheduled run. */
function mayShow({ head, tail }) {
  if (head.entrypoint === 't3-code' || tail.entrypoint === 't3-code') return false;
  return !head.scheduled;
}

async function mapLimited(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

async function listDir(dir) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function statOrNull(file) {
  try {
    return await fsp.stat(file);
  } catch {
    return null;
  }
}

/**
 * `{ home, mask, now }` -> `{ rows(), detail(id, { before }), version(), refresh(), start(), close(), onChange(fn), warnings(), found() }`.
 * rows() gives raw rows (see rowFromSummary) as of the last refresh. Nothing under `home` is ever written.
 */
export function openClaudeSessions({
  home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'),
  mask = (value) => value,
  now = Date.now,
  refreshMs = REFRESH_MS,
  // The Claude app's session list (`~/Library/Application Support/Claude/claude-code-sessions`); null: not read.
  appDir = null,
} = {}) {
  const projectsDir = path.join(home, 'projects');
  const appCache = new Map(); // record file -> { mtimeMs, info }
  let appIndex = new Map(); // transcript id -> info
  let appCheckedAt = -Infinity;
  const cache = new Map(); // file -> { mtimeMs, size, summary, shown }
  const subagentCache = new Map(); // session dir -> { checkedAt, mainMtimeMs, info }
  const metaCache = new Map(); // meta file -> { mtimeMs, meta }
  const listeners = new Set();
  let rows = [];
  let byId = new Map();
  let version = 0;
  let signature = '';
  let warning = null;
  // Whether the projects folder was there at the last look (null: not looked yet), for the health list.
  let found = null;
  let running = null;
  let timer = null;
  let closed = false;

  async function sessionFiles() {
    let folders;
    try {
      folders = await fsp.readdir(projectsDir, { withFileTypes: true });
      warning = null;
      found = true;
    } catch (error) {
      // No ~/.claude, or no projects folder in it: nothing to show and nothing to say.
      found = !(error?.code === 'ENOENT' || error?.code === 'ENOTDIR');
      warning = error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? null : `Claude Code sessions could not be read (${error?.code ?? 'error'}).`;
      return [];
    }
    const files = [];
    await mapLimited(folders.filter((entry) => entry.isDirectory() && !entry.name.includes(SKIP_FOLDER)), READ_AT_ONCE, async (folder) => {
      for (const entry of await listDir(path.join(projectsDir, folder.name))) {
        if (entry.isFile() && SESSION_FILE.test(entry.name)) files.push(path.join(projectsDir, folder.name, entry.name));
      }
    });
    return files;
  }

  async function readMeta(file) {
    const stat = await statOrNull(file);
    if (!stat) return null;
    const known = metaCache.get(file);
    if (known && known.mtimeMs === stat.mtimeMs) return known.meta;
    let meta = null;
    try {
      const value = JSON.parse(await fsp.readFile(file, 'utf8'));
      meta = isObject(value) ? value : null;
    } catch { /* a broken meta file is left out */ }
    metaCache.set(file, { mtimeMs: stat.mtimeMs, meta });
    return meta;
  }

  /** The session's subagents: `<sessionId>/subagents/agent-*.meta.json` and the workflow ones under it. */
  async function subagentsOf(sessionDir, nowMs) {
    const metas = [];
    const base = path.join(sessionDir, 'subagents');
    for (const entry of await listDir(base)) {
      if (entry.isFile() && /^agent-[^/]+\.meta\.json$/.test(entry.name)) metas.push(path.join(base, entry.name));
    }
    for (const flow of await listDir(path.join(base, 'workflows'))) {
      if (!flow.isDirectory() || !flow.name.startsWith('wf_')) continue;
      for (const entry of await listDir(path.join(base, 'workflows', flow.name))) {
        if (entry.isFile() && /^agent-[^/]+\.meta\.json$/.test(entry.name)) metas.push(path.join(base, 'workflows', flow.name, entry.name));
      }
    }
    const list = [];
    let running = 0;
    let newestMs = 0;
    for (const file of metas.sort()) {
      const meta = await readMeta(file);
      if (!meta) continue;
      const transcript = await statOrNull(file.replace(/\.meta\.json$/, '.jsonl'));
      const changedMs = transcript?.mtimeMs ?? 0;
      newestMs = Math.max(newestMs, changedMs);
      const isRunning = meta.finished !== true && nowMs - changedMs <= LIVE_MS;
      if (isRunning) running += 1;
      list.push({ title: text(meta.description) || text(meta.agentType) || 'Subagent', status: isRunning ? 'running' : 'completed' });
    }
    return { running, total: list.length, newestMs, list };
  }

  /**
   * The Claude app's records. Never written. Every 30 s at most the folder is listed and each changed record's first
   * 4 KB read for its `cliSessionId` (always near the start). Only a record whose transcript the board may show is
   * read in full (a record can be 600 KB; most are scheduled runs the board hides anyway), once per mtime.
   */
  async function readAppIndex(nowMs, eligible) {
    if (!appDir) return;
    if (nowMs - appCheckedAt >= APP_REFRESH_MS) {
      appCheckedAt = nowMs;
      const records = [];
      for (const a of await listDir(appDir)) {
        if (!a.isDirectory()) continue;
        for (const b of await listDir(path.join(appDir, a.name))) {
          if (!b.isDirectory()) continue;
          for (const entry of await listDir(path.join(appDir, a.name, b.name))) {
            if (entry.isFile() && /^local_[^/]+\.json$/.test(entry.name)) records.push(path.join(appDir, a.name, b.name, entry.name));
          }
        }
      }
      const seen = new Set(records);
      for (const file of appCache.keys()) if (!seen.has(file)) appCache.delete(file);
      await mapLimited(records, READ_AT_ONCE, async (file) => {
        const stat = await statOrNull(file);
        if (!stat) return;
        if (appCache.get(file)?.mtimeMs === stat.mtimeMs) return;
        let cliId = null;
        try {
          const handle = await fsp.open(file, 'r');
          try {
            const head = (await readPart(handle, 0, Math.min(stat.size, APP_HEAD_BYTES))).toString('utf8');
            cliId = APP_CLI_ID.exec(head)?.[1] ?? null;
          } finally {
            await handle.close();
          }
        } catch { /* unreadable: left out */ }
        // Not near the start (never seen): the whole record says.
        appCache.set(file, { mtimeMs: stat.mtimeMs, cliId, info: null, read: false, unsure: cliId === null });
      });
    }
    await mapLimited([...appCache.entries()], READ_AT_ONCE, async ([file, entry]) => {
      if (entry.read || !(entry.unsure || eligible.has(entry.cliId))) return;
      entry.read = true;
      try {
        entry.info = appInfoOf(JSON.parse(await fsp.readFile(file, 'utf8')));
        entry.cliId = entry.info?.sessionId ?? null;
      } catch { /* a broken record is left out */ }
      entry.unsure = false;
    });
    const next = new Map();
    for (const { info } of appCache.values()) if (info && eligible.has(info.sessionId)) next.set(info.sessionId, info);
    appIndex = next;
  }

  async function refreshNow() {
    const nowMs = now();
    let changed = false;
    const files = await sessionFiles();
    const seen = new Set(files);
    for (const [file, entry] of cache) {
      if (!seen.has(file)) {
        cache.delete(file);
        if (entry.shown) changed = true;
      }
    }
    await mapLimited(files, READ_AT_ONCE, async (file) => {
      const stat = await statOrNull(file);
      if (!stat) return;
      const known = cache.get(file);
      if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return;
      let entry;
      try {
        const parts = await summarise(file, stat.size);
        const sessionId = path.basename(file, '.jsonl');
        // `shown` may change with the Claude app's list (read each pass); `eligible` files get their PRs read.
        entry = { mtimeMs: stat.mtimeMs, size: stat.size, summary: { sessionId, file, mtimeMs: stat.mtimeMs, ...parts }, shown: isShown(parts), eligible: mayShow(parts), prs: null, prsEnd: 0 };
        if (entry.eligible) {
          // Pull requests from the whole file: once in full, then only what was added (a shorter file is read again).
          const grown = known?.prs && stat.size >= known.prsEnd;
          const scan = await scanPrLinks(file, grown ? known.prsEnd : 0, stat.size, grown ? new Map(known.prs) : new Map());
          entry.prs = scan.prs;
          entry.prsEnd = scan.end;
          entry.summary.tail.prs = new Map([...scan.prs, ...parts.tail.prs]);
        }
      } catch {
        entry = { mtimeMs: stat.mtimeMs, size: stat.size, summary: null, shown: false, eligible: false, prs: null, prsEnd: 0 };
      }
      cache.set(file, entry);
      // Files the board does not show (T3 Code runs, scheduled runs) change often: only a shown one moves the version.
      if (entry.eligible || known?.eligible) changed = true;
    });
    if (closed) return;
    // The Claude app's list, for the sessions that may show. What it changes on screen (a title, archived, a parent,
    // a session newly shown) moves the row signature below; hidden scheduled runs move nothing.
    const eligible = new Set([...cache.values()].filter((entry) => entry.eligible).map((entry) => entry.summary.sessionId));
    await readAppIndex(nowMs, eligible).catch(() => {});

    // A scheduled task run the Claude app knows of is hidden like one marked in the transcript.
    const shown = [...cache.values()].filter((entry) => {
      if (!entry.eligible) return false;
      const app = appIndex.get(entry.summary.sessionId);
      return !app?.scheduled && isShown(entry.summary, { listed: Boolean(app) });
    });
    // Subagents: looked at again when the session's file changed, while one runs, or for a recent session.
    await mapLimited(shown, READ_AT_ONCE, async (entry) => {
      const dir = entry.summary.file.replace(/\.jsonl$/, '');
      const known = subagentCache.get(dir);
      const recent = nowMs - entry.mtimeMs < 10 * 60_000;
      if (known && known.mainMtimeMs === entry.mtimeMs && known.info.running === 0 && !recent) return;
      const info = await subagentsOf(dir, nowMs);
      subagentCache.set(dir, { mainMtimeMs: entry.mtimeMs, info });
    });

    const bySession = new Map(shown.map((entry) => [entry.summary.sessionId, entry.summary]));
    // The transcript's own fork link first; else the Claude app's (forked from, or started from, another app session).
    const cliOfApp = new Map([...appIndex.values()].filter((info) => info.appId).map((info) => [info.appId, info.sessionId]));
    const parentOf = (sessionId) => {
      const own = bySession.get(sessionId)?.head.forkedFrom;
      const appParent = appIndex.get(sessionId)?.appParent;
      const parent = own && bySession.has(own) ? own : appParent ? cliOfApp.get(appParent) : null;
      return parent && parent !== sessionId && bySession.has(parent) ? parent : null;
    };
    const isForkOf = (sessionId) => {
      const own = bySession.get(sessionId)?.head.forkedFrom;
      return Boolean(own && bySession.has(own)) || appIndex.get(sessionId)?.fork !== false;
    };
    const rootOf = (sessionId) => {
      let current = sessionId;
      const visited = new Set([current]);
      for (let parent = parentOf(current); parent && !visited.has(parent); parent = parentOf(current)) {
        visited.add(parent);
        current = parent;
      }
      return current;
    };
    const next = [];
    for (const summary of bySession.values()) {
      try {
        summary.subagents = subagentCache.get(summary.file.replace(/\.jsonl$/, ''))?.info ?? null;
        const parent = parentOf(summary.sessionId);
        next.push(rowFromSummary(summary, {
          now: nowMs, mask,
          parentId: parent ? CLAUDE_PREFIX + parent : null,
          rootId: CLAUDE_PREFIX + rootOf(summary.sessionId),
          app: appIndex.get(summary.sessionId) ?? null,
          fork: isForkOf(summary.sessionId),
        }));
      } catch { /* one odd file never hides the others */ }
    }
    // Time alone moves a session from working to idle, so the version follows what is shown, not only the files.
    // `archived` / `archivedAt` too: the board's Unsettle mark reads them even when the row already looks settled.
    const nextSignature = JSON.stringify(next.map((row) => [row.id, row.title, row.relationship, row.runStatus, row.pendingInputCount, row.settledOverride, row.subagentLive, row.subagentTotal, row.parentThreadId, row.archived, row.archivedAt]).sort());
    rows = next;
    byId = new Map([...bySession.values()].map((summary) => [CLAUDE_PREFIX + summary.sessionId, summary]));
    if (changed || nextSignature !== signature) {
      signature = nextSignature;
      version += 1;
      for (const listener of listeners) {
        try { listener(); } catch { /* one listener must not stop the others */ }
      }
    }
  }

  function refresh() {
    running ??= refreshNow().catch(() => {}).finally(() => { running = null; });
    return running;
  }

  /** One session's conversation: the last 4 MB of its file at most (`partial` when older history was not read). */
  async function detail(id, { before } = {}) {
    const summary = byId.get(id);
    if (!summary) return null;
    const stat = await statOrNull(summary.file);
    if (!stat) return null;
    const endAt = Number.isFinite(Number(before)) && before !== null && before !== '' ? Math.min(Math.max(0, Number(before)), stat.size) : stat.size;
    const start = Math.max(0, endAt - DETAIL_BYTES);
    const handle = await fsp.open(summary.file, 'r');
    let entries;
    try {
      entries = parseLines(await readPart(handle, start, endAt - start), { partialStart: start > 0, partialEnd: endAt < stat.size, offset: start });
    } finally {
      await handle.close();
    }
    const subagents = summary.subagents?.list ?? [];
    return {
      ...detailFromLines(entries, { mask }),
      subagents: subagents.map((agent) => ({ title: cut(mask(agent.title), 200), status: agent.status, progress: null, done: agent.status === 'completed' ? 1 : 0, total: 1 })),
      partial: start > 0,
    };
  }

  return {
    rows: () => rows,
    detail,
    version: () => version,
    refresh,
    warnings: () => (warning ? [warning] : []),
    // false when there is no projects folder (no Claude Code on this Mac); null before the first look.
    found: () => found,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (timer || closed) return;
      refresh();
      timer = setInterval(refresh, refreshMs);
      timer.unref?.();
    },
    close() {
      closed = true;
      clearInterval(timer);
      timer = null;
      listeners.clear();
    },
  };
}

// ---------- the conversation ----------

const SYSTEM_NOTICE = { compact_boundary: 'Context compacted', api_error: 'API error', informational: null };

/** Lines (in file order, with byte offsets) -> `{ pendingQuestions, timeline, runs, tokens, lastWords }`. Text masked before it is cut. */
export function detailFromLines(entries, { mask = (value) => value } = {}) {
  const timeline = [];
  const pending = new Map();
  let lastUser = null;
  let lastAgent = null;
  let tokens = null;
  let group = null;
  const addTool = (name, ordinal, at) => {
    const previous = timeline[timeline.length - 1];
    if (previous?.kind === 'tools') {
      previous.tools[name] = (previous.tools[name] ?? 0) + 1;
      previous.at = at;
    } else timeline.push({ ordinal, kind: 'tools', text: '', at, tools: { [name]: 1 } });
  };
  for (const { at: ordinal, line } of entries) {
    if (line.type === 'cost-state' && isObject(line.modelUsage)) {
      tokens = { input: 0, output: 0 };
      for (const usage of Object.values(line.modelUsage)) {
        tokens.input += Number(usage?.inputTokens) || 0;
        tokens.output += Number(usage?.outputTokens) || 0;
      }
    }
    if (line.isSidechain === true) continue;
    const at = typeof line.timestamp === 'string' ? line.timestamp : null;
    if (line.type === 'assistant') {
      const id = line.message?.id ?? null;
      for (const block of contentBlocks(line)) {
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          if (group && group.id === id && id !== null && timeline[timeline.length - 1] === group.entry) {
            group.raw += `\n${block.text}`;
          } else {
            group = { id, raw: block.text, entry: { ordinal, kind: 'assistant', raw: '', at } };
            timeline.push(group.entry);
          }
          group.entry.raw = group.raw;
          lastAgent = { raw: group.raw, at: group.entry.at };
        } else if (block.type === 'tool_use') {
          if (typeof block.id === 'string') pending.set(block.id, { name: text(block.name), input: block.input, at });
          if (block.name === 'AskUserQuestion') {
            const question = text(askQuestions({ input: block.input })[0]?.question) || 'A question for you';
            timeline.push({ ordinal, kind: 'question', raw: question, at });
          } else addTool(text(block.name) || 'Tool', ordinal, at);
        }
      }
      continue;
    }
    if (line.type === 'user') {
      group = null;
      for (const block of contentBlocks(line)) if (block.type === 'tool_result') pending.delete(block.tool_use_id);
      const prompt = promptText(line);
      if (prompt !== null) {
        pending.clear();
        timeline.push({ ordinal, kind: 'user', raw: prompt, at });
        lastUser = { raw: prompt, at };
      } else if (isInterrupt(line)) {
        pending.clear();
        timeline.push({ ordinal, kind: 'notice', text: 'Interrupted', at });
      }
      continue;
    }
    if (line.type === 'system' && Object.hasOwn(SYSTEM_NOTICE, line.subtype) && SYSTEM_NOTICE[line.subtype]) {
      group = null;
      timeline.push({ ordinal, kind: line.subtype === 'api_error' ? 'error' : 'notice', text: SYSTEM_NOTICE[line.subtype], at });
    }
  }
  // Only the rows shown are masked. A long text is trimmed well past the cut first (a secret across that
  // trim lies far beyond what is shown), then masked, then cut: no half of a secret survives.
  const shown = timeline.slice(-TIMELINE_ITEMS);
  for (const entry of shown) {
    if (entry.kind === 'tools') entry.text = Object.entries(entry.tools).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ');
    else if ('raw' in entry) {
      entry.text = cut(mask(entry.raw.slice(0, TIMELINE_CHARS * 4)), TIMELINE_CHARS);
      delete entry.raw;
    }
  }
  const pendingQuestions = [];
  const ask = pendingAsk(pending);
  for (const question of ask ? askQuestions(ask) : []) {
    pendingQuestions.push({
      header: cut(mask(text(question.header)), 120),
      question: cut(mask(text(question.question)), 1000),
      options: (Array.isArray(question.options) ? question.options : []).filter(isObject).map((option) => ({
        label: cut(mask(text(option.label)), 200), description: cut(mask(text(option.description)), 400),
      })),
      askedAt: ask.at,
    });
  }
  const words = (said) => {
    if (!said || !said.raw.trim()) return null;
    // Masked before it is cut, so no half of a secret survives the cut.
    const masked = mask(said.raw.slice(0, LAST_WORDS_CHARS * 2));
    const long = masked.length > LAST_WORDS_CHARS;
    return { text: long ? cut(masked, LAST_WORDS_CHARS) : masked, at: said.at, cut: long };
  };
  return {
    pendingQuestions,
    timeline: shown,
    runs: null,
    tokens,
    lastWords: { user: words(lastUser), agent: words(lastAgent) },
  };
}

// Exported for tests.
export const rules = { SKIP_FOLDER, SESSION_FILE, LIVE_MS, SETTLE_AFTER_MS, LEFT_BEHIND_MS, QUIET_TOOL_MS };
