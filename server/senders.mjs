// Claude Code chats from another Mac, on this board (the board's side; the other Mac runs server/sender.mjs).
//
// The other Mac ("B") only ever calls out: it joins once with a one-time code, pushes its rows, keeps a
// long-poll open (`wait`) and answers the board's requests for one chat's contents through it. A sender that says
// it can (`can: ['organize']` in its waits) also gets Settle / Unsettle of B's T3 Code sessions through it, and
// carries them out on B with T3 Code's own API; nothing else is ever asked of it. Nothing here calls B.
// See "Claude Code chats from another Mac (sender)" in docs/ARCHITECTURE.md.
//
// On disk, under the board's home (folders 700, files 600, written atomically):
//   senders.json                               { version: 1, machines: { <id>: { name, tokenHash, joinedAt, ips, seenIps } } }
//   pushed/<sha256(id)[:16]>/rows.json         { machine, version, receivedAt, lastSeenAt, rows }
//   pushed/<sha256(id)[:16]>/details/<id>.json { sessionId, readAt, detail }  (the newest page of a chat only)
// Tokens are kept only as sha256 hashes. IPs decide only which button the page shows, never who gets in.

import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { CLAUDE_PREFIX, cut, resumeCommand } from './claudecode.mjs';
import { maskSecrets } from './derive.mjs';

export const PROTOCOL = 1;
// The public source the other Mac fetches the sender from (no git, no login needed).
export const SENDER_SOURCE = 'https://codeload.github.com/vekaev/t3-board/tar.gz/refs/heads/main';
export const MAX_SENDERS = 8;
// A Mac is fresh while the board heard from it, by the board's own clock, less than this long ago (a wait
// arrives at least every 20 s).
export const FRESH_MS = 60_000;
export const MACHINE_ID = /^[A-Za-z0-9_-]{8,128}$/;
export const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
// Settle / Unsettle of that Mac's T3 Code sessions, carried out there by its sender (never anything else).
export const ORGANIZE_ACTIONS = ['settle', 'unsettle'];
export const MAX_ORGANIZE_IDS = 50;
// What a sender may say it can do in its `wait` calls; only these are kept.
const CAPABILITIES = new Set(['organize']);

const CODE_TTL_MS = 10 * 60_000;
const CODE_MAX_WRONG = 10;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const WAIT_MS = 20_000;
const DETAIL_WAIT_MS = 8_000;
// A late answer still fills the saved copy for this long after the panel stopped waiting.
const LATE_ANSWER_MS = 60_000;
// How long a Settle on another Mac waits for that Mac's sender to pick it up (its next wait).
const ORGANIZE_WAIT_MS = 15_000;
// Once picked up, how long it waits for the answer: the sender gets a token from `t3` (up to 15 s), calls T3 Code (up
// to 30 s), revokes the token (up to 15 s), maybe behind another call of its own.
const ORGANIZE_RUN_MS = 90_000;
const ROWS_WRITE_GAP_MS = 5000;
// rows.json also keeps when B was last heard: written again once that moved this far, and on close.
const SEEN_SAVE_MS = 5 * 60_000;
const MAX_ROWS = 1000;
const MAX_DETAILS = 50;
const DETAIL_KEEP_MS = 30 * 86_400_000;
const AHEAD_PER_PUSH = 5;
const SETTLE_AFTER_MS = 30 * 86_400_000;
const SELF_IPS_MS = 10 * 60_000;
const SEEN_IPS = 4;
const REPORTED_IPS = 8;

const RUN_STATUSES = new Set(['queued', 'preparing', 'starting', 'running', 'waiting', 'completed', 'cancelled', 'failed', 'interrupted', 'rolled_back']);
const PR_STATES = new Set(['open', 'merged', 'closed']);
const TIMELINE_KINDS = new Set(['user', 'assistant', 'question', 'tools', 'notice', 'error']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');

function fail(status, message, extra) {
  return Object.assign(new Error(message), { status, ...(extra ? { extra } : {}) });
}

// ---------- cleaning what another Mac sends ----------

/** Text that leaves here: trimmed well past the cut, masked, then cut (no half of a secret survives). */
function text(value, max, mask) {
  if (typeof value !== 'string') return null;
  return cut(mask(value.slice(0, max * 4)), max);
}

function iso(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function count(value, max = 1_000_000) {
  return Number.isInteger(value) && value >= 0 ? Math.min(value, max) : 0;
}

function plain(value, max, pattern = /^[^\0-\x1f\x7f]*$/) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && pattern.test(value) ? value : null;
}

/**
 * An absolute folder of at most 1,024 characters, with no control character (C0, DEL or C1: they would ride along
 * into the resume command the owner pastes into Terminal); null when there is none; false when bad.
 */
function folder(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 1024 || /[\0-\x1f\x7f-\x9f]/.test(value)) return false;
  return value;
}

const remoteUrlOf = (url) => (typeof url === 'string' && url.length <= 300 && /^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(url) ? url : null);

const safeUrl = (url) => (typeof url === 'string' && url.length <= 500 && /^https?:\/\/[^\s]+$/i.test(url) ? url : null);

function cleanPrs(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const pr of list) {
    if (out.length >= 20) break;
    if (!isObject(pr)) continue;
    const repository = plain(pr.repository, 201, /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);
    const number = Number.isInteger(pr.number) && pr.number > 0 && pr.number < 1e9 ? pr.number : null;
    const url = safeUrl(pr.url);
    if (!url && !(repository && number)) continue;
    out.push({ repository, number, url, source: 'claude', state: PR_STATES.has(pr.state) ? pr.state : 'open', syncedAt: null });
  }
  return out;
}

/**
 * One pushed row -> the row this board keeps, or null when it is refused. Only listed keys of the right type
 * are kept; ids, links and the resume command are rebuilt here; text is cut and masked again.
 */
export function cleanRow(raw, { mask = maskSecrets } = {}) {
  if (!isObject(raw) || !isObject(raw.claude)) return null;
  const sessionId = raw.claude.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  const id = CLAUDE_PREFIX + sessionId;
  if (raw.id !== id) return null;
  const cwd = folder(raw.claude.cwd);
  if (cwd === false) return null;
  const runStatus = RUN_STATUSES.has(raw.runStatus) ? raw.runStatus : null;
  const liveRunStatus = RUN_STATUSES.has(raw.liveRunStatus) ? raw.liveRunStatus : null;
  return {
    id,
    projectId: null,
    title: text(raw.title, 200, mask) || 'Claude Code session',
    createdAt: iso(raw.createdAt),
    updatedAt: iso(raw.updatedAt),
    branch: plain(raw.branch, 200),
    worktreePath: cwd,
    model: plain(raw.model, 100),
    parentThreadId: typeof raw.parentThreadId === 'string' ? raw.parentThreadId : null,
    rootThreadId: typeof raw.rootThreadId === 'string' ? raw.rootThreadId : id,
    relationship: raw.relationship === 'fork' ? 'fork' : null,
    forkedFromThreadId: typeof raw.forkedFromThreadId === 'string' ? raw.forkedFromThreadId : null,
    settledOverride: raw.settledOverride === 'settled' ? 'settled' : null,
    settledAt: iso(raw.settledAt),
    archived: raw.archived === true,
    archivedAt: raw.archived === true ? iso(raw.archivedAt) : null,
    snoozedUntil: null,
    pinnedAt: null,
    lastVisitedAt: null,
    pullRequests: cleanPrs(raw.pullRequests),
    runStatus,
    runRequestedAt: iso(raw.runRequestedAt),
    runStartedAt: iso(raw.runStartedAt),
    runCompletedAt: iso(raw.runCompletedAt),
    runFailureClass: plain(raw.runFailureClass, 40, /^[a-z_]+$/),
    liveRunStatus,
    liveRunRequestedAt: iso(raw.liveRunRequestedAt),
    oldestQueuedAt: iso(raw.oldestQueuedAt),
    runCount: count(raw.runCount),
    pendingInputCount: count(raw.pendingInputCount, 100),
    pendingApprovalCount: count(raw.pendingApprovalCount, 100),
    pendingQuestion: text(raw.pendingQuestion, 1200, mask),
    itemCount: count(raw.itemCount),
    lastItemAt: iso(raw.lastItemAt),
    pendingBackgroundCount: count(raw.pendingBackgroundCount, 1000),
    subagentTotal: count(raw.subagentTotal, 10_000),
    subagentLive: count(raw.subagentLive, 10_000),
    lastUserText: text(raw.lastUserText, 600, mask),
    lastUserAt: iso(raw.lastUserAt),
    lastAssistantText: text(raw.lastAssistantText, 600, mask),
    lastAssistantTail: text(raw.lastAssistantTail, 600, mask),
    lastAssistantAt: iso(raw.lastAssistantAt),
    lastActivityAt: iso(raw.lastActivityAt),
    claude: {
      sessionId,
      cwd,
      entrypoint: plain(raw.claude.entrypoint, 40, /^[A-Za-z0-9_.-]+$/),
      // Never the pushed text: this is what the owner pastes into Terminal.
      resume: resumeCommand(cwd, sessionId),
      inApp: raw.claude.inApp === true,
    },
  };
}

const activityMs = (row) => Date.parse(row.lastActivityAt ?? row.updatedAt ?? '') || 0;

/** A whole push -> `{ rows, dropped }`: at most the 1,000 newest, links only inside the push. */
export function cleanRows(list, { mask = maskSecrets } = {}) {
  if (!Array.isArray(list)) return { rows: [], dropped: 0 };
  const byId = new Map();
  let dropped = 0;
  for (const raw of list) {
    const row = cleanRow(raw, { mask });
    if (!row || byId.has(row.id)) dropped += 1;
    else byId.set(row.id, row);
  }
  let rows = [...byId.values()].sort((a, b) => activityMs(b) - activityMs(a) || (a.id < b.id ? -1 : 1));
  if (rows.length > MAX_ROWS) {
    dropped += rows.length - MAX_ROWS;
    rows = rows.slice(0, MAX_ROWS);
  }
  const kept = new Set(rows.map((row) => row.id));
  for (const row of rows) {
    if (row.parentThreadId && (!kept.has(row.parentThreadId) || row.parentThreadId === row.id)) row.parentThreadId = null;
    if (row.forkedFromThreadId && !kept.has(row.forkedFromThreadId)) row.forkedFromThreadId = null;
    if (!row.parentThreadId) { row.relationship = null; row.forkedFromThreadId = null; }
    if (!kept.has(row.rootThreadId)) row.rootThreadId = row.id;
  }
  return { rows, dropped };
}

function cleanTools(tools) {
  const out = {};
  if (!isObject(tools)) return out;
  for (const [name, n] of Object.entries(tools).slice(0, 30)) {
    const clean = plain(name, 60);
    if (clean) out[clean] = count(n, 100_000);
  }
  return out;
}

function cleanWords(said, mask) {
  if (!isObject(said) || typeof said.text !== 'string') return null;
  return { text: text(said.text, 20_000, mask), at: iso(said.at), cut: said.cut === true || said.text.length > 20_000 };
}

/** One chat's contents from another Mac -> the shape the panel reads, every text masked again here. */
export function cleanDetail(raw, { mask = maskSecrets } = {}) {
  if (!isObject(raw)) return null;
  const timeline = (Array.isArray(raw.timeline) ? raw.timeline : [])
    .filter((item) => isObject(item) && TIMELINE_KINDS.has(item.kind))
    .slice(-60)
    .map((item) => ({
      ordinal: Number.isFinite(item.ordinal) && item.ordinal >= 0 ? Math.floor(item.ordinal) : 0,
      kind: item.kind,
      text: text(item.text, 1200, mask) ?? '',
      at: iso(item.at),
      ...(item.kind === 'tools' ? { tools: cleanTools(item.tools) } : {}),
    }));
  const pendingQuestions = (Array.isArray(raw.pendingQuestions) ? raw.pendingQuestions : []).filter(isObject).slice(0, 5).map((question) => ({
    header: text(question.header, 120, mask) ?? '',
    question: text(question.question, 1200, mask) ?? '',
    options: (Array.isArray(question.options) ? question.options : []).filter(isObject).slice(0, 10).map((option) => ({
      label: text(option.label, 200, mask) ?? '', description: text(option.description, 400, mask) ?? '',
    })),
    askedAt: iso(question.askedAt),
  }));
  const subagents = (Array.isArray(raw.subagents) ? raw.subagents : []).filter(isObject).slice(0, 50).map((agent) => {
    const running = agent.status === 'running';
    return { title: text(agent.title, 200, mask) ?? 'Subagent', status: running ? 'running' : 'completed', progress: null, done: running ? 0 : 1, total: 1 };
  });
  const tokens = isObject(raw.tokens) ? { input: count(raw.tokens.input, 1e12), output: count(raw.tokens.output, 1e12) } : null;
  const words = isObject(raw.lastWords) ? raw.lastWords : {};
  return {
    pendingQuestions,
    timeline,
    runs: null,
    tokens,
    lastWords: { user: cleanWords(words.user, mask), agent: cleanWords(words.agent, mask) },
    subagents,
    partial: raw.partial === true,
  };
}

// ---------- Settle on another Mac (pure) ----------

/**
 * Whether a Mac's sender can settle its T3 Code sessions now: 'ok', or why not: 'none' (no sender), 'stale' (not
 * heard from lately), 'old' (a sender that does not say it can), 't3' (T3 Code there cannot be asked; `t3Error`).
 * `sender` is an entry of `list()`, or undefined.
 */
export function settleReadiness(sender) {
  if (!sender) return { code: 'none', t3Error: null };
  if (sender.stale) return { code: 'stale', t3Error: null };
  if (!sender.can?.includes('organize')) return { code: 'old', t3Error: null };
  if (sender.t3 && sender.t3.ok === false) return { code: 't3', t3Error: sender.t3.error || 'T3 Code is not running' };
  return { code: 'ok', t3Error: null };
}

/** The words for a readiness code, with the Mac's name: what the page shows on a Settle it cannot do. */
export function settleWords({ code, t3Error }, name) {
  if (code === 'none') return `${name} does not send to this board yet: Settings → Other computers`;
  if (code === 'stale') return `${name} did not answer (asleep or offline?)`;
  if (code === 'old') return `${name}'s sender cannot settle yet: on that Mac run t3-board send update`;
  if (code === 't3') return `${name}: ${t3Error}`;
  return null;
}

// ---------- ageing (pure) ----------

const waitsOnOwner = (row) => row.pendingInputCount > 0 || row.pendingApprovalCount > 0;

/**
 * A row of a Mac the board has not heard from lately: nothing pulses as working, questions stay in "needs me",
 * a chat quiet for 30 days settles, and it carries `asOf` (when it was last heard).
 */
export function ageRow(row, { now, lastSeenAt }) {
  const aged = { ...row, asOf: lastSeenAt ?? null };
  if (aged.runStatus === 'running') aged.runStatus = null;
  if (aged.liveRunStatus === 'running') aged.liveRunStatus = null;
  if (aged.liveRunStatus === null) aged.liveRunRequestedAt = null;
  aged.subagentLive = 0;
  const quiet = now - activityMs(row);
  if (!waitsOnOwner(row) && aged.settledOverride !== 'settled' && quiet > SETTLE_AFTER_MS) {
    aged.settledOverride = 'settled';
    aged.settledAt = new Date(activityMs(row) + SETTLE_AFTER_MS).toISOString();
  }
  return aged;
}

// ---------- addresses ----------

function expandV6(ip) {
  const halves = ip.includes('::') ? ip.split('::') : [ip, null];
  const parts = (value) => (value ? value.split(':') : []);
  const head = parts(halves[0]);
  const tail = halves[1] === null ? [] : parts(halves[1]);
  const withV4 = tail.length ? tail : head;
  const last = withV4[withV4.length - 1];
  if (last && last.includes('.')) {
    const b = last.split('.').map(Number);
    withV4.splice(-1, 1, ((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16));
  }
  const all = halves[1] === null ? head : [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  return all.map((group) => group.padStart(4, '0')).join(':');
}

/** One address in one written form (IPv6 in full, lower case), or null. */
export function normIp(value) {
  let ip = String(value ?? '').split(',')[0].trim().toLowerCase();
  if (ip.startsWith('[')) ip = ip.slice(1, ip.indexOf(']') === -1 ? undefined : ip.indexOf(']'));
  ip = ip.replace(/%.*$/, '');
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  if (net.isIPv4(ip)) return ip;
  if (net.isIPv6(ip)) return expandV6(ip);
  return null;
}

/** Inside Tailscale's ranges: 100.64.0.0/10 or fd7a:115c:a1e0::/48. */
export function isTailnetIp(value) {
  const ip = normIp(value);
  if (!ip) return false;
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 100 && b >= 64 && b <= 127;
  }
  return ip.startsWith('fd7a:115c:a1e0:');
}

function tailnetList(list, max) {
  const out = [];
  for (const value of Array.isArray(list) ? list : []) {
    const ip = typeof value === 'string' && isTailnetIp(value) ? normIp(value) : null;
    if (ip && !out.includes(ip)) out.push(ip);
    if (out.length >= max) break;
  }
  return out;
}

const TAILSCALE_PATHS = ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

/** This Mac's own Tailscale addresses (`tailscale ip`); [] when it cannot say. `T3_BOARD_TAILSCALE` names the command. */
export function readTailscaleIps(command = process.env.T3_BOARD_TAILSCALE || TAILSCALE_PATHS.find((file) => fs.existsSync(file)) || 'tailscale') {
  return new Promise((resolve) => {
    execFile(command, ['ip'], { timeout: 5000 }, (error, stdout) => {
      resolve(error ? [] : tailnetList(String(stdout).split(/\s+/), 8));
    });
  });
}

/** "14:02" for today, else "2026-12-17 14:02", in this Mac's time. */
export function clockTime(ms, now = Date.now()) {
  const at = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return now - ms < 20 * 3600_000 && new Date(now).getDate() === at.getDate() ? time : `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${time}`;
}

/** The one line the owner pastes into Terminal on the other Mac. */
export function senderCommand(host, code) {
  return `mkdir -p ~/.t3-board/sender-app && curl -fsSL ${SENDER_SOURCE} | tar -xz -C ~/.t3-board/sender-app --strip-components 1 && ~/.t3-board/sender-app/bin/t3-board send on https://${host} ${code}`;
}

// ---------- files ----------

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// ---------- the senders ----------

/**
 * The other Macs that send their Claude Code chats here. `selfIps`: this Mac's Tailscale addresses (an array,
 * or a function that gives them; read again every 10 minutes); tests pass their own. `waitMs` / `detailMs`:
 * how long a long-poll is held and how long a panel waits for a chat (tests shorten them).
 */
export function openSenders({ home, clock = Date.now, selfIps = null, mask = maskSecrets, waitMs = WAIT_MS, detailMs = DETAIL_WAIT_MS, organizeMs = ORGANIZE_WAIT_MS, organizeRunMs = ORGANIZE_RUN_MS, log = () => {} } = {}) {
  if (!home) throw new Error('openSenders needs { home }');
  const file = path.join(home, 'senders.json');
  const machines = new Map();
  const codes = new Map(); // code -> expires at
  let wrong = [];
  let version = 0;
  const listeners = new Set();
  let ownIps = Array.isArray(selfIps) ? tailnetList(selfIps, 16) : [];
  let ownIpsAt = -Infinity;
  let closed = false;

  const folderOf = (id) => path.join(home, 'pushed', sha256(id).slice(0, 16));
  const detailsOf = (id) => path.join(folderOf(id), 'details');
  const isStale = (machine, now = clock()) => machine.lastSeenAt === null || now - machine.lastSeenAt >= FRESH_MS;

  function bump() {
    version += 1;
    for (const listener of listeners) {
      try { listener(); } catch { /* one listener must not stop the others */ }
    }
  }

  function saveFile() {
    const saved = {};
    for (const machine of machines.values()) {
      saved[machine.id] = { name: machine.name, tokenHash: machine.tokenHash, joinedAt: machine.joinedAt, ips: machine.ips, seenIps: machine.seenIps, remoteUrl: machine.remoteUrl };
    }
    writeAtomic(file, { version: 1, machines: saved });
  }

  function writeRows(machine) {
    clearTimeout(machine.writeTimer);
    machine.writeTimer = null;
    if (!machine.dirty) return;
    machine.dirty = false;
    machine.lastWriteAt = clock();
    machine.savedSeenAt = machine.lastSeenAt;
    try {
      writeAtomic(path.join(folderOf(machine.id), 'rows.json'), {
        machine: { id: machine.id, name: machine.name },
        version: machine.version,
        receivedAt: machine.receivedAt,
        lastSeenAt: machine.lastSeenAt === null ? null : new Date(machine.lastSeenAt).toISOString(),
        rows: machine.rows,
      });
    } catch (error) {
      log(`could not save the chats from ${machine.name}: ${error.message}`);
    }
  }

  // At most once every 5 s per Mac, and on close.
  function scheduleWrite(machine) {
    machine.dirty = true;
    if (machine.writeTimer || closed) return;
    const gap = ROWS_WRITE_GAP_MS - (clock() - machine.lastWriteAt);
    if (gap <= 0) { writeRows(machine); return; }
    machine.writeTimer = setTimeout(() => writeRows(machine), gap);
    machine.writeTimer.unref?.();
  }

  function newMachine(id, saved) {
    return {
      id,
      name: typeof saved.name === 'string' && saved.name ? saved.name.slice(0, 60) : 'Other Mac',
      tokenHash: saved.tokenHash,
      joinedAt: iso(saved.joinedAt) ?? new Date(clock()).toISOString(),
      ips: tailnetList(saved.ips, REPORTED_IPS),
      seenIps: tailnetList(saved.seenIps, SEEN_IPS),
      remoteUrl: remoteUrlOf(saved.remoteUrl),
      rows: [],
      version: null,
      receivedAt: null,
      lastSeenAt: null,
      savedSeenAt: null,
      stale: true,
      dirty: false,
      writeTimer: null,
      lastWriteAt: -Infinity,
      wait: null,
      wants: [],
      pending: new Map(), // reqId -> { sessionId, before, resolve, timer, until }
      details: new Map(), // sessionId -> readAt (ms) of the saved copy
      // What it says it can do (its last wait), and whether its T3 Code can be asked; neither is saved.
      can: [],
      t3: null,
      jobs: [], // Settle / Unsettle waiting for its next wait: { reqId, action, ids }
      jobsPending: new Map(), // reqId -> { ids, resolve, timer, handedOver }
    };
  }

  function loadDetails(machine) {
    const dir = detailsOf(machine.id);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return; }
    const now = clock();
    for (const name of names) {
      const full = path.join(dir, name);
      const sessionId = name.replace(/\.json$/, '');
      try {
        if (!name.endsWith('.json') || !SESSION_ID.test(sessionId) || now - fs.statSync(full).mtimeMs > DETAIL_KEEP_MS) { fs.rmSync(full, { force: true }); continue; }
        const saved = readJsonFile(full);
        const readAt = Date.parse(saved?.readAt ?? '');
        if (saved?.sessionId === sessionId && !Number.isNaN(readAt)) machine.details.set(sessionId, readAt);
        else fs.rmSync(full, { force: true });
      } catch { /* one odd file never stops the others */ }
    }
  }

  function load() {
    const saved = readJsonFile(file);
    if (!isObject(saved?.machines)) return;
    for (const [id, entry] of Object.entries(saved.machines)) {
      if (machines.size >= MAX_SENDERS) break;
      if (!MACHINE_ID.test(id) || !isObject(entry) || !/^sha256:[0-9a-f]{64}$/.test(entry.tokenHash ?? '')) continue;
      const machine = newMachine(id, entry);
      const pushed = readJsonFile(path.join(folderOf(id), 'rows.json'));
      if (isObject(pushed) && pushed.machine?.id === id) {
        machine.rows = cleanRows(pushed.rows, { mask }).rows;
        machine.version = typeof pushed.version === 'string' ? pushed.version : null;
        machine.receivedAt = iso(pushed.receivedAt);
        const seen = Date.parse(pushed.lastSeenAt ?? '');
        machine.lastSeenAt = Number.isNaN(seen) ? null : seen;
        machine.savedSeenAt = machine.lastSeenAt;
      }
      machine.stale = isStale(machine);
      loadDetails(machine);
      machines.set(id, machine);
    }
  }

  function refreshOwnIps(force = false) {
    if (typeof selfIps !== 'function') return;
    const now = clock();
    if (!force && now - ownIpsAt < SELF_IPS_MS) return;
    ownIpsAt = now;
    Promise.resolve().then(() => selfIps()).then((list) => { ownIps = tailnetList(list, 16); }).catch(() => {});
  }

  // ---- the saved copies of chats ----

  function detailFile(machine, sessionId) {
    return path.join(detailsOf(machine.id), `${sessionId}.json`);
  }

  function dropDetail(machine, sessionId) {
    machine.details.delete(sessionId);
    try { fs.rmSync(detailFile(machine, sessionId), { force: true }); } catch { /* gone already */ }
  }

  function saveDetail(machine, sessionId, detail, readAt) {
    try {
      const full = detailFile(machine, sessionId);
      writeAtomic(full, { sessionId, readAt: new Date(readAt).toISOString(), detail });
      // The file's time is when it was last read (by this board's clock): the order of removal.
      fs.utimesSync(full, new Date(readAt), new Date(readAt));
      machine.details.set(sessionId, readAt);
    } catch (error) {
      log(`could not save a chat from ${machine.name}: ${error.message}`);
      return;
    }
    // At most 50; the least recently read go first (a read touches the file).
    const dir = detailsOf(machine.id);
    let files = [];
    try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs })); } catch { return; }
    if (files.length <= MAX_DETAILS) return;
    files.sort((a, b) => a.at - b.at);
    for (const extra of files.slice(0, files.length - MAX_DETAILS)) dropDetail(machine, extra.name.replace(/\.json$/, ''));
  }

  // ---- the long-poll ----

  function answerWait(machine, answer) {
    const held = machine.wait;
    if (!held) return false;
    machine.wait = null;
    clearTimeout(held.timer);
    held.resolve(answer);
    return true;
  }

  // Everything that waits for that Mac's next wait: chats to read, and Settle / Unsettle to carry out.
  function drainWants(machine) {
    const out = {};
    const want = machine.wants.splice(0, machine.wants.length);
    if (want.length) out.want = want;
    const organize = machine.jobs.splice(0, machine.jobs.length);
    if (organize.length) out.organize = organize;
    // Handed over: from now on that Mac has it, and its answer gets the longer time.
    for (const job of organize) machine.jobsPending.get(job.reqId)?.handedOver?.();
    return out;
  }

  function hasWork(machine) {
    return machine.wants.length > 0 || machine.jobs.length > 0;
  }

  function endJobs(machine) {
    machine.jobs = [];
    for (const entry of machine.jobsPending.values()) { clearTimeout(entry.timer); const done = entry.resolve; entry.resolve = null; done?.(null); }
    machine.jobsPending.clear();
  }

  // What a wait says the sender can do: only known words; T3 Code there as `{ ok, error }`.
  function noteCapabilities(machine, body) {
    const can = Array.isArray(body?.can) ? [...new Set(body.can.filter((item) => CAPABILITIES.has(item)))].sort() : [];
    const t3 = isObject(body?.t3) && typeof body.t3.ok === 'boolean'
      ? { ok: body.t3.ok, error: body.t3.ok ? null : (plain(body.t3.error, 120) ?? 'T3 Code is not running') } : null;
    const changed = can.join() !== machine.can.join() || JSON.stringify(t3) !== JSON.stringify(machine.t3);
    machine.can = can;
    machine.t3 = t3;
    return changed;
  }

  function queueWant(machine, want) {
    machine.wants.push(want);
    if (machine.wait) answerWait(machine, drainWants(machine));
  }

  function prunePending(machine) {
    const now = clock();
    for (const [reqId, entry] of machine.pending) if (entry.until <= now && !entry.resolve) machine.pending.delete(reqId);
  }

  function ask(machine, sessionId, before, resolve = null) {
    prunePending(machine);
    const reqId = randomBytes(12).toString('hex');
    const entry = { sessionId, before, resolve, timer: null, until: clock() + detailMs + LATE_ANSWER_MS };
    if (resolve) {
      entry.timer = setTimeout(() => { const done = entry.resolve; entry.resolve = null; done?.(null); }, detailMs);
      entry.timer.unref?.();
    }
    machine.pending.set(reqId, entry);
    queueWant(machine, { reqId, sessionId, before });
    return reqId;
  }

  // Chats waiting on the owner whose saved copy is older than their last activity: read now, so they still
  // show while that Mac sleeps. At most 5 per push.
  function getAhead(machine) {
    const asked = new Set([...machine.pending.values()].map((entry) => entry.sessionId));
    let left = AHEAD_PER_PUSH;
    for (const row of machine.rows) {
      if (left <= 0) break;
      if (!waitsOnOwner(row)) continue;
      const sessionId = row.claude.sessionId;
      const savedAt = machine.details.get(sessionId);
      if (asked.has(sessionId) || (savedAt !== undefined && savedAt >= activityMs(row))) continue;
      ask(machine, sessionId, null);
      left -= 1;
    }
  }

  function need(id) {
    const machine = machines.get(id);
    if (!machine) throw fail(401, 'this Mac is not let in', { removed: true });
    return machine;
  }

  load();
  refreshOwnIps(true);

  return {
    version: () => version,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** A new one-time join code, valid 10 minutes. */
    makeCode() {
      const now = clock();
      for (const [code, until] of codes) if (until <= now) codes.delete(code);
      const raw = [...randomBytes(8)].map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
      codes.set(raw, now + CODE_TTL_MS);
      return `${raw.slice(0, 4)}-${raw.slice(4)}`;
    },

    /** `{ token }` for a live code (once); 403 for a wrong, used or old code; 429 after 10 wrong ones in 10 minutes. */
    join(body, forwardedFor) {
      const id = body?.machine?.id;
      if (typeof id !== 'string' || !MACHINE_ID.test(id)) throw fail(400, 'that Mac\'s id is not usable');
      const name = typeof body.machine.name === 'string' && body.machine.name.trim()
        ? body.machine.name.replace(/[\0-\x1f\x7f]/g, ' ').trim().slice(0, 60) : 'Other Mac';
      if (!machines.has(id) && machines.size >= MAX_SENDERS) throw fail(409, `at most ${MAX_SENDERS} other Macs can send their chats`);
      const now = clock();
      wrong = wrong.filter((at) => now - at < CODE_TTL_MS);
      if (wrong.length >= CODE_MAX_WRONG) throw fail(429, 'too many wrong codes: wait 10 minutes, then copy a new command from the board');
      const code = String(body.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const until = codes.get(code);
      if (!until || until <= now) {
        wrong.push(now);
        throw fail(403, 'this code is wrong, used or too old: copy a new command from the board');
      }
      codes.delete(code);
      const token = randomBytes(32).toString('base64url');
      const old = machines.get(id);
      const machine = old ?? newMachine(id, { name });
      machine.name = name;
      machine.tokenHash = `sha256:${sha256(token)}`;
      machine.joinedAt = new Date(now).toISOString();
      machine.ips = tailnetList(body.ips, REPORTED_IPS);
      const seen = normIp(forwardedFor);
      if (seen && isTailnetIp(seen)) machine.seenIps = [seen, ...machine.seenIps.filter((ip) => ip !== seen)].slice(0, SEEN_IPS);
      machine.lastSeenAt = now;
      machine.stale = false;
      machines.set(id, machine);
      saveFile();
      bump();
      return { token };
    },

    /** The machine id a token belongs to, or null. Only hashes are compared, each in constant time. */
    authorize(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const given = Buffer.from(sha256(token), 'hex');
      let found = null;
      for (const machine of machines.values()) {
        const stored = Buffer.from(machine.tokenHash.slice('sha256:'.length), 'hex');
        if (stored.length === given.length && timingSafeEqual(stored, given)) found = machine.id;
      }
      return found;
    },

    /** Every call from a let-in Mac: when it was heard and from where. */
    touch(id, forwardedFor) {
      const machine = need(id);
      machine.lastSeenAt = clock();
      // Waits come every 20 s while nothing else changes: save when B was heard now and then, so a restart of
      // this board does not fall back to the time of B's last rows.
      if (machine.savedSeenAt === null || machine.lastSeenAt - machine.savedSeenAt >= SEEN_SAVE_MS) scheduleWrite(machine);
      const seen = normIp(forwardedFor);
      if (seen && isTailnetIp(seen) && machine.seenIps[0] !== seen) {
        machine.seenIps = [seen, ...machine.seenIps.filter((ip) => ip !== seen)].slice(0, SEEN_IPS);
        saveFile();
      }
      if (machine.stale) {
        machine.stale = false;
        bump();
      }
    },

    pushRows(id, body) {
      const machine = need(id);
      const next = typeof body.version === 'number' && Number.isFinite(body.version) ? String(body.version) : body.version;
      if (typeof next !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(next)) throw fail(400, 'version must be a short text');
      if (!Array.isArray(body.rows) || body.rows.length > MAX_ROWS) throw fail(400, `rows must be a list of at most ${MAX_ROWS}`);
      const { rows, dropped } = cleanRows(body.rows, { mask });
      machine.rows = rows;
      machine.version = next;
      machine.receivedAt = new Date(clock()).toISOString();
      const reported = tailnetList(body.ips, REPORTED_IPS);
      if (Array.isArray(body.ips) && reported.join() !== machine.ips.join()) {
        machine.ips = reported;
        saveFile();
      }
      // A saved chat goes when its row leaves a push.
      const listed = new Set(rows.map((row) => row.claude.sessionId));
      for (const sessionId of [...machine.details.keys()]) if (!listed.has(sessionId)) dropDetail(machine, sessionId);
      scheduleWrite(machine);
      bump();
      getAhead(machine);
      return { ok: true, version: next, dropped };
    },

    /**
     * The long-poll: `{ resend: true }` at once when the stored version differs, `{ want: [...] }` as soon as a
     * panel asks for a chat, else `{}` after 20 s. A new wait answers the older one with `{}`.
     * Returns `{ promise, cancel }`; cancel when the caller went away.
     */
    wait(id, body) {
      const machine = need(id);
      if (noteCapabilities(machine, body)) bump();
      const given = typeof body?.version === 'number' ? String(body.version) : body?.version;
      if (machine.version === null || given !== machine.version) {
        return { promise: Promise.resolve({ resend: true, ...drainWants(machine) }), cancel: () => {} };
      }
      if (hasWork(machine)) return { promise: Promise.resolve(drainWants(machine)), cancel: () => {} };
      answerWait(machine, {});
      let held;
      const promise = new Promise((resolve) => {
        held = { resolve, timer: setTimeout(() => { if (machine.wait === held) answerWait(machine, {}); }, waitMs) };
        held.timer.unref?.();
        machine.wait = held;
      });
      return { promise, cancel: () => { if (machine.wait === held) { clearTimeout(held.timer); machine.wait = null; held.resolve({}); } } };
    },

    /** A chat's contents from that Mac, for a request it was sent through `wait`. */
    answerDetail(id, body) {
      const machine = need(id);
      prunePending(machine);
      const entry = typeof body.reqId === 'string' ? machine.pending.get(body.reqId) : undefined;
      if (!entry) throw fail(410, 'no such request (it ran out)');
      if (body.sessionId !== entry.sessionId) throw fail(400, 'that is not the chat that was asked for');
      machine.pending.delete(body.reqId);
      clearTimeout(entry.timer);
      const detail = body.detail === null || body.detail === undefined ? null : cleanDetail(body.detail, { mask });
      const readAt = clock();
      // Only the newest page is kept, and only for a chat that is still listed.
      if (detail && entry.before === null && machine.rows.some((row) => row.claude.sessionId === entry.sessionId)) saveDetail(machine, entry.sessionId, detail, readAt);
      const done = entry.resolve;
      entry.resolve = null;
      done?.({ detail, readAt, error: detail ? null : text(body.error, 160, mask) || 'that chat could not be read there' });
      return { ok: true };
    },

    /**
     * Ask that Mac for one chat now: resolves `{ detail, readAt, error }`, or null when the Mac is stale,
     * unknown, or did not answer within 8 s.
     */
    requestDetail(id, sessionId, before = null) {
      const machine = machines.get(id);
      if (!machine || isStale(machine) || typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return Promise.resolve(null);
      const page = Number.isInteger(before) && before >= 0 ? before : null;
      return new Promise((resolve) => { ask(machine, sessionId, page, resolve); });
    },

    /**
     * Ask that Mac's sender to settle or unsettle these sessions of its T3 Code, through its open long-poll. Resolves
     * `{ done, failed, reasons }` (each id in one of the two lists); null when the Mac is not ready (see
     * settleReadiness) or did not pick the job up within 15 s (then it never gets it); `{ unanswered: true }` when it
     * picked it up but did not answer within 90 s (it may still happen there: its late answer is still taken for a
     * minute). The caller checks the action and the count first.
     */
    requestOrganize(id, action, ids) {
      const machine = machines.get(id);
      const sender = machine ? { stale: isStale(machine), can: machine.can, t3: machine.t3 } : undefined;
      if (settleReadiness(sender).code !== 'ok' || !ORGANIZE_ACTIONS.includes(action)) return Promise.resolve(null);
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_ORGANIZE_IDS) return Promise.resolve(null);
      const reqId = randomBytes(12).toString('hex');
      return new Promise((resolve) => {
        const entry = { ids: [...ids], resolve, timer: null, handedOver: null };
        const settle = (value) => { const done = entry.resolve; entry.resolve = null; done?.(value); };
        const forget = () => { if (machine.jobsPending.get(reqId) === entry) machine.jobsPending.delete(reqId); };
        entry.timer = setTimeout(() => {
          forget();
          machine.jobs = machine.jobs.filter((job) => job.reqId !== reqId);
          settle(null);
        }, organizeMs);
        entry.timer.unref?.();
        entry.handedOver = () => {
          entry.handedOver = null;
          clearTimeout(entry.timer);
          entry.timer = setTimeout(() => {
            settle({ unanswered: true });
            // Still take its answer for a while, so it is not told "no such request" for a job it was given.
            entry.timer = setTimeout(forget, LATE_ANSWER_MS);
            entry.timer.unref?.();
          }, organizeRunMs);
          entry.timer.unref?.();
        };
        machine.jobsPending.set(reqId, entry);
        machine.jobs.push({ reqId, action, ids: [...ids] });
        if (machine.wait) answerWait(machine, drainWants(machine));
      });
    },

    /** What that Mac's sender did with one Settle / Unsettle: only the ids that were asked for count. */
    answerOrganize(id, body) {
      const machine = need(id);
      const entry = typeof body.reqId === 'string' ? machine.jobsPending.get(body.reqId) : undefined;
      if (!entry) throw fail(410, 'no such request (it ran out)');
      machine.jobsPending.delete(body.reqId);
      clearTimeout(entry.timer);
      const asked = new Set(entry.ids);
      const error = text(body.error, 200, mask);
      const done = error ? [] : [...new Set((Array.isArray(body.done) ? body.done : []).filter((item) => typeof item === 'string' && asked.has(item)))];
      const failed = entry.ids.filter((item) => !done.includes(item));
      const given = isObject(body.reasons) ? body.reasons : {};
      const reasons = {};
      for (const item of failed) {
        const why = error ?? (Object.hasOwn(given, item) ? text(given[item], 400, mask) : null);
        if (why) reasons[item] = why;
      }
      const resolve = entry.resolve;
      entry.resolve = null;
      resolve?.({ done, failed, reasons });
      return { ok: true };
    },

    /** The saved newest page of a chat: `{ detail, readAt }`, or null. A read counts for "least recently read". */
    savedDetail(id, sessionId) {
      const machine = machines.get(id);
      if (!machine || !machine.details.has(sessionId)) return null;
      const full = detailFile(machine, sessionId);
      const saved = readJsonFile(full);
      if (!isObject(saved?.detail)) { dropDetail(machine, sessionId); return null; }
      try { const now = new Date(clock()); fs.utimesSync(full, now, now); } catch { /* only the order of removal */ }
      return { detail: cleanDetail(saved.detail, { mask }), readAt: Date.parse(saved.readAt) };
    },

    /** "Stop showing its Claude Code chats", or the Mac leaving: the token and everything stored go. */
    remove(id) {
      const machine = machines.get(id);
      if (!machine) return false;
      machines.delete(id);
      clearTimeout(machine.writeTimer);
      answerWait(machine, {});
      for (const entry of machine.pending.values()) { clearTimeout(entry.timer); entry.resolve?.(null); }
      endJobs(machine);
      try { fs.rmSync(folderOf(id), { recursive: true, force: true }); } catch (error) { log(`could not remove the chats from ${machine.name}: ${error.message}`); }
      saveFile();
      bump();
      return true;
    },

    /** Fresh and stale change with time alone: true (and a new version) when one changed. Run every 30 s. */
    check() {
      refreshOwnIps();
      let changed = false;
      for (const machine of machines.values()) {
        const stale = isStale(machine);
        if (stale !== machine.stale) { machine.stale = stale; changed = true; }
      }
      if (changed) bump();
      return changed;
    },

    /**
     * The address of this Mac's T3 Code as the board reads it, once both were seen with the same id: kept, so the
     * two are still one computer after a restart while that Mac sleeps (its T3 Code id is known only after a read).
     */
    linkRemote(id, url) {
      const machine = machines.get(id);
      const clean = remoteUrlOf(url);
      if (!machine || !clean || machine.remoteUrl === clean) return;
      machine.remoteUrl = clean;
      saveFile();
    },

    /**
     * The Macs for the merge: `{ id, name, stale, lastSeenAt, remoteUrl, can, t3, rows(now) }` (rows aged while stale;
     * `can` what its sender says it can do, `t3` whether its T3 Code can be asked).
     */
    list() {
      return [...machines.values()].map((machine) => {
        const lastSeenAt = machine.lastSeenAt === null ? null : new Date(machine.lastSeenAt).toISOString();
        return {
          id: machine.id,
          name: machine.name,
          stale: machine.stale,
          lastSeenAt,
          lastSeenMs: machine.lastSeenAt,
          remoteUrl: machine.remoteUrl,
          can: [...machine.can],
          t3: machine.t3,
          rows: (now = clock()) => (machine.stale ? machine.rows.map((row) => ageRow(row, { now, lastSeenAt })) : machine.rows),
        };
      });
    },

    /**
     * Which computer a page is on, from the address `tailscale serve` forwarded: no address is this Mac;
     * one of this Mac's own Tailscale addresses is this Mac; one a sender reported or was seen at is that Mac.
     */
    viewerOf(forwardedFor, localId) {
      if (forwardedFor === undefined || forwardedFor === null) return localId;
      const ip = normIp(forwardedFor);
      if (!ip) return null;
      if (ownIps.includes(ip)) return localId;
      for (const machine of machines.values()) if (machine.ips.includes(ip) || machine.seenIps.includes(ip)) return machine.id;
      return null;
    },

    /** Write what waits to be written. */
    flush() {
      for (const machine of machines.values()) writeRows(machine);
    },

    close() {
      if (closed) return;
      for (const machine of machines.values()) {
        if (machine.lastSeenAt !== machine.savedSeenAt) machine.dirty = true;
        writeRows(machine);
        answerWait(machine, {});
        for (const entry of machine.pending.values()) { clearTimeout(entry.timer); entry.resolve?.(null); entry.resolve = null; }
        endJobs(machine);
      }
      closed = true;
      listeners.clear();
    },
  };
}
