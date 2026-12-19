#!/usr/bin/env node
// The HTTP server: 127.0.0.1 only. It serves public/ and the JSON API described in docs/ARCHITECTURE.md,
// reading T3 Code's database (read-only) and keeping our own data in board.json.

import http from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { openT3 } from './t3db.mjs';
import { buildTicketRegex, deriveThread, extractTicketIds, maskSecrets, prRollup } from './derive.mjs';
import { openStore } from './store.mjs';
import { createIntegrations } from './integrations.mjs';
import { createT3Actions } from './t3actions.mjs';
import { openRemote } from './t3remote.mjs';
import { CLAUDE_REFUSAL, claudeProjectFor, openClaudeSessions, threadFromRow } from './claudecode.mjs';
import { applySettleMark, settleMarkFor, tidySettleMarks } from './claudesettle.mjs';
import { createAutoTitler } from './autotitle.mjs';
import { commandFor } from '../public/lib/prompts.js';
import { keychainToken, loadMachines, localMachineName } from './machines.mjs';
import { MAX_ORGANIZE_IDS, ORGANIZE_ACTIONS, PROTOCOL, clockTime, openSenders, readTailscaleIps, senderCommand, settleReadiness, settleWords } from './senders.mjs';

const HOST = '127.0.0.1';
const DEFAULT_PORT = 3774;
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const BOARD_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** `{ folder }`: the board's folder for a caller on this Mac (for commands an agent can run), null for the other Mac. */
function agentHints(caller) {
  return { folder: caller.remote ? null : BOARD_ROOT, remote: Boolean(caller.remote) };
}

const BODY_LIMIT = 1024 * 1024;
// A body over the limit is read to its end (and thrown away) so the client can still read the 413.
// Past this size the connection is cut instead.
const BODY_DRAIN_LIMIT = 8 * BODY_LIMIT;
const KEEP_ALIVE_MS = 20_000;
// Some derived fields depend on the clock ("queued for 3h", a snooze that ends), so a thread list
// is never served for longer than this, even when T3 wrote nothing.
const STATE_MAX_AGE_MS = 60_000;
const REFRESH_TICK_MS = 60_000;
const MAX_EVENT_CLIENTS = 32;
const MAX_EVENT_BACKLOG = 64 * 1024;
const SEARCH_LIMIT = 40;
const SNIPPET_CHARS = 160;
const QUERY_CHARS = 200;

const STREAMING = Symbol('the handler answers by itself');
// A Mac that sends its Claude Code chats and has been quiet this long gets a warning line.
const SENDER_QUIET_MS = 10 * 60_000;
const SENDER_CHECK_MS = 30_000;
// The board's Settle / Unsettle marks on Claude Code chats are tidied this often (claudesettle.mjs).
const CLAUDE_MARK_TIDY_MS = 60_000;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

// ---------- state: T3 rows + our board + Linear and GitHub ----------

const safeUrl = (url) => (typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null);

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const toMs = (iso) => {
  const ms = Date.parse(iso ?? '');
  return Number.isNaN(ms) ? null : ms;
};

// Live GitHub data wins only when it is newer than the snapshot T3 keeps itself.
// Preview links came out of comments: only https links survive, whatever the cache file says.
function cleanPreviews(previews) {
  if (!Array.isArray(previews)) return [];
  return previews
    .map((item) => ({ url: safeUrl(item?.url), host: typeof item?.host === 'string' ? item.host.slice(0, 120) : '', kind: item?.kind === 'api' ? 'api' : 'app' }))
    .filter((item) => item.url && item.url.startsWith('https://'))
    .slice(0, 4);
}

/** A session's preview links: those of its open pull requests, each once, at most four. */
function threadPreviews(prs) {
  const seen = new Set();
  const out = [];
  for (const pr of prs) {
    if (pr.state !== 'open') continue;
    for (const item of pr.previews ?? []) {
      if (seen.has(item.url) || out.length >= 4) continue;
      seen.add(item.url);
      out.push({ ...item, pr: pr.number ?? null, repo: pr.repo ?? null });
    }
  }
  return out;
}

function overlayLivePr(pr, live) {
  const base = { ...pr, url: safeUrl(pr.url), previews: [] };
  if (!live) return base;
  const fetched = toMs(live.fetchedAt);
  const synced = toMs(pr.syncedAt);
  if (fetched !== null && synced !== null && fetched < synced) return base;
  return {
    ...base,
    title: live.title ?? pr.title,
    state: live.state ?? pr.state,
    isDraft: live.isDraft ?? pr.isDraft,
    checks: live.checks ?? null,
    review: live.review ?? null,
    mergeable: live.mergeable ?? null,
    headBranch: live.headBranch ?? pr.headBranch,
    previews: cleanPreviews(live.previews),
    live: true,
    syncedAt: live.fetchedAt ?? pr.syncedAt,
  };
}

// Only the review / idle choice depends on pull requests; every other lane outranks it.
function laneWithPrs(lane, rollup) {
  if (lane !== 'review' && lane !== 'idle') return lane;
  return rollup && rollup.open > 0 ? 'review' : 'idle';
}

function ticketCandidates(thread, prs, messages, manual, regex) {
  const found = extractTicketIds({ title: thread.title, prs, messages }, regex);
  const seen = new Set(found.map((item) => item.id));
  for (const id of manual) {
    if (seen.has(id)) continue;
    seen.add(id);
    found.push({ id, source: 'manual' });
  }
  return found;
}

// An id Linear does not know is dropped, but only while Linear answers: when it is off or
// failing we cannot tell a typo from a real ticket, so the bare id is kept.
function confirmTickets(found, known, linearWorks) {
  const tickets = [];
  const seen = new Set();
  for (const { id, source } of found) {
    const ticket = known.get(id);
    if (!ticket && linearWorks) continue;
    const current = ticket?.id ?? id;
    if (seen.has(current)) continue;
    seen.add(current);
    tickets.push({
      id: current,
      source,
      title: ticket?.title ?? null,
      url: safeUrl(ticket?.url),
      stateName: ticket?.stateName ?? null,
      stateType: ticket?.stateType ?? null,
      assignee: ticket?.assignee ?? null,
    });
  }
  return tickets;
}

function newestFirst(a, b) {
  const diff = (toMs(b.lastActivityAt) ?? 0) - (toMs(a.lastActivityAt) ?? 0);
  return diff || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function cutText(text, max) {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * The messages of each thread that mention a ticket. Reading every message costs tens of
 * milliseconds, so it happens only for threads whose last activity moved (or when the team keys change).
 */
function createMentionCache(t3) {
  const byThread = new Map(); // thread id -> { stamp, messages }
  let keysInUse = '';

  function update(threads, regex, keys) {
    if (keys !== keysInUse) {
      byThread.clear();
      keysInUse = keys;
    }
    const listed = new Set(threads.map((thread) => thread.id));
    for (const id of byThread.keys()) if (!listed.has(id)) byThread.delete(id);
    if (keys === '') return;

    const stale = new Map();
    for (const thread of threads) {
      if (byThread.get(thread.id)?.stamp !== thread.lastActivityAt) stale.set(thread.id, { stamp: thread.lastActivityAt, messages: [] });
    }
    if (stale.size === 0) return;
    // A few threads are read one by one; at start-up (all of them) one walk over every message is cheaper.
    const few = stale.size * 2 < threads.length;
    for (const message of t3.messageTexts(few ? { threadIds: [...stale.keys()] } : undefined)) {
      const entry = stale.get(message.threadId);
      if (entry && message.text.search(regex.branch) !== -1) entry.messages.push({ role: message.role, text: message.text });
    }
    for (const [id, entry] of stale) byThread.set(id, entry);
  }

  return { update, get: (id) => byThread.get(id)?.messages ?? [] };
}

function createBoardState({ t3, store, integrations, actions, clock, remotes = [], claude = null, claudeOff = null, senders = null, localName = 'This computer', extraWarnings = [], pageVersion = () => null, titleStatus = () => ({ enabled: false, waiting: 0 }) }) {
  const mentions = createMentionCache(t3);
  let polledVersion = t3.dataVersion();
  let boardVersion = 0;
  let integrationsVersion = 0;
  let remoteVersion = 0;
  let base = null; // T3 rows after the rules, without tickets and live PR data
  let boardCopy = null;
  let assembled = null;
  let skippedRows = 0;

  // The thread list follows the version seen by the last poll, not the live one:
  // T3 commits many times a second while it works, and one rebuild per poll is enough.
  function pollT3() {
    const version = t3.dataVersion();
    if (version === polledVersion) return false;
    polledVersion = version;
    return true;
  }

  // The board's Settle / Unsettle marks on Claude Code chats (claudesettle.mjs), read again when the board changed.
  let marksMemo = { boardVersion: -1, marks: {}, key: '' };
  function settleMarks() {
    if (marksMemo.boardVersion !== boardVersion) {
      const marks = board().claudeSettle ?? {};
      marksMemo = { boardVersion, marks, key: JSON.stringify(marks) };
    }
    return marksMemo;
  }

  function baseThreads() {
    const now = clock();
    const { marks, key: marksKey } = settleMarks();
    const version = `${polledVersion}/${remoteVersion}/${claude?.version() ?? 0}/${senders?.version() ?? 0}/${marksKey}`;
    if (base && base.version === version && now - base.builtAt < STATE_MAX_AGE_MS) return base;
    const environmentId = t3.environmentId;
    const here = { id: environmentId ?? 'local', name: localName, local: true };
    const threads = [];
    const taken = new Set();
    skippedRows = 0;
    const modelUse = new Map();
    for (const raw of t3.threadRows()) {
      noteModel(modelUse, raw, now);
      try {
        threads.push({ ...deriveThread(raw, { now, environmentId }), machine: here });
        taken.add(raw.id);
      } catch {
        skippedRows += 1;
      }
    }
    const projects = t3.projects().map((project) => ({ ...project, machineId: here.id }));
    const projectIds = new Set(projects.map((project) => project.id));
    // Each Claude Code chat as it is by itself (before the board's mark), for Settle / Unsettle and the tidying.
    const claudeInfo = new Map();
    const marked = (raw) => {
      claudeInfo.set(raw.id, { natural: raw.settledOverride === 'settled', lastActivityAt: raw.lastActivityAt ?? null, archived: raw.archived === true, archivedAt: raw.archivedAt ?? null, inApp: raw.claude?.inApp === true });
      return applySettleMark(raw, Object.hasOwn(marks, raw.id) ? marks[raw.id] : null, now);
    };
    // Claude Code sessions on this Mac (see claudecode.mjs): in a T3 project whose folder holds theirs, else in one of their own.
    if (claude) {
      const t3Projects = [...projects];
      for (const raw of claude.rows()) {
        if (taken.has(raw.id)) continue;
        try {
          const { projectId, project } = claudeProjectFor(raw.claude?.cwd, t3Projects, here.id);
          threads.push({ ...threadFromRow({ ...marked(raw), projectId }, { now }), machine: here });
          taken.add(raw.id);
          if (project && !projectIds.has(project.id)) {
            projectIds.add(project.id);
            projects.push(project);
          }
        } catch {
          skippedRows += 1;
        }
      }
    }
    // Sessions on other computers, as their own T3 Code reports them. An address that turns out
    // to be this very computer adds nothing.
    for (const remote of remotes) {
      if (!remote.environmentId || remote.environmentId === environmentId) continue;
      const there = { id: remote.environmentId, name: remote.name, local: false };
      for (const raw of remote.threadRows()) {
        if (taken.has(raw.id)) continue;
        try {
          threads.push({ ...deriveThread(raw, { now, environmentId: remote.environmentId }), machine: there });
          taken.add(raw.id);
        } catch {
          skippedRows += 1;
        }
      }
      for (const project of remote.projects()) {
        if (projectIds.has(project.id)) continue;
        projectIds.add(project.id);
        projects.push({ ...project, machineId: there.id });
      }
    }
    // Claude Code chats another Mac sends (see senders.mjs). After the remotes, so that Mac's T3 projects are
    // known: a chat goes in the one whose folder holds it, else in a folder project of that Mac.
    for (const sender of senders?.list() ?? []) {
      if (sender.id === environmentId) continue;
      const remote = remoteOf(sender);
      const there = { id: sender.id, name: remote?.name ?? sender.name, local: false };
      const theirs = projects.filter((project) => project.machineId === sender.id);
      const asOf = sender.stale ? sender.lastSeenAt : null;
      for (const raw of sender.rows(now)) {
        if (taken.has(raw.id)) continue; // the copy on this Mac wins
        try {
          const { projectId, project } = claudeProjectFor(raw.claude?.cwd, theirs, sender.id, `${sender.id}:`);
          threads.push({ ...threadFromRow({ ...marked(raw), projectId }, { now }), machine: there, asOf });
          taken.add(raw.id);
          if (project && !projectIds.has(project.id)) {
            projectIds.add(project.id);
            projects.push(project);
          }
        } catch {
          skippedRows += 1;
        }
      }
    }
    // Claude Code chats shown per computer, for the health list.
    const claudeChats = new Map();
    for (const thread of threads) if (thread.source === 'claude') claudeChats.set(thread.machine.id, (claudeChats.get(thread.machine.id) ?? 0) + 1);
    base = { version, t3Version: polledVersion, builtAt: now, projects, threads, here, models: topModels(modelUse), claudeInfo, claudeChats };
    return base;
  }

  function board() {
    if (boardCopy?.version !== boardVersion) boardCopy = { version: boardVersion, board: store.board() };
    return boardCopy.board;
  }

  function manualTickets(threadId) {
    const entries = board().threads;
    const list = Object.hasOwn(entries, threadId) ? entries[threadId]?.tickets : null;
    return Array.isArray(list) ? list : [];
  }

  function assemble(from) {
    const keys = integrations.teamKeys();
    const regex = buildTicketRegex(keys);
    mentions.update(from.threads, regex, [...keys].sort().join(','));

    const drafts = from.threads.map((thread) => {
      const prs = thread.prs.map((pr) => overlayLivePr(pr, pr.repo && pr.number ? integrations.livePr(pr.repo, pr.number) : undefined));
      const found = ticketCandidates(thread, prs, mentions.get(thread.id), manualTickets(thread.id), regex);
      return { thread, prs, found };
    });

    const ticketIds = [...new Set(drafts.flatMap((draft) => draft.found.map((item) => item.id)))];
    const known = integrations.tickets(ticketIds);
    const linearWorks = integrations.status().linear.ok === true;
    integrations.track({
      ticketIds,
      prs: drafts.flatMap((draft) => draft.prs.map((pr) => ({ repo: pr.repo, number: pr.number, state: pr.state, host: hostOf(pr.url) ?? undefined }))),
    });

    return drafts
      .map(({ thread, prs, found }) => {
        const rollup = prRollup(prs);
        return { ...thread, prs, prRollup: rollup, lane: laneWithPrs(thread.lane, rollup), tickets: confirmTickets(found, known, linearWorks), previews: threadPreviews(prs) };
      })
      .sort(newestFirst);
  }

  function threads() {
    const from = baseThreads();
    const key = `${from.version}:${from.builtAt}:${boardVersion}:${integrationsVersion}`;
    if (assembled?.key !== key) {
      const list = assemble(from);
      assembled = { key, list, byId: new Map(list.map((thread) => [thread.id, thread])) };
    }
    return assembled;
  }

  /**
   * The T3 Code reader of a Mac that sends its chats: by environment id, or, while that id is not read yet (this
   * board just started and that Mac sleeps), by the address saved when both were last seen with the same id.
   */
  function remoteOf(sender) {
    const byId = remotes.find((remote) => remote.environmentId === sender.id);
    if (byId) {
      if (sender.remoteUrl !== byId.url) senders?.linkRemote?.(sender.id, byId.url);
      return byId;
    }
    return sender.remoteUrl ? remotes.find((remote) => !remote.environmentId && remote.url === sender.remoteUrl) ?? null : null;
  }

  function warnings() {
    const list = [...t3.warnings, ...store.warnings, ...(claude?.warnings() ?? [])];
    if (skippedRows > 0) list.push(`${skippedRows} session${skippedRows === 1 ? '' : 's'} could not be read and ${skippedRows === 1 ? 'was' : 'were'} left out.`);
    if (!t3.environmentId && t3.warnings.length === 0) list.push('T3 Code environment id not found: "Open in T3 Code" links will not work.');
    list.push(...extraWarnings);
    for (const remote of remotes) {
      const status = remote.status();
      if (remote.environmentId && remote.environmentId === t3.environmentId) list.push(`${remote.url} is this computer; it is already shown.`);
      else if (!status.ok && status.error !== 'not read yet') list.push(`${remote.name}: ${status.error}.${status.refreshedAt ? ' Showing what was read last.' : ''}`);
      const daysLeft = status.expiresAt ? (Date.parse(status.expiresAt) - clock()) / 86400000 : null;
      if (daysLeft !== null && daysLeft < 7) list.push(`${remote.name}: its access token ${daysLeft <= 0 ? 'has run out' : `runs out in ${Math.ceil(daysLeft)} day${Math.ceil(daysLeft) === 1 ? '' : 's'}`}. Make a new one on that computer.`);
    }
    // A Mac that sends its Claude Code chats and went quiet more than 10 minutes ago (unless its T3 Code says so already).
    for (const sender of senders?.list() ?? []) {
      if (sender.id === t3.environmentId || !sender.stale || sender.lastSeenMs === null || clock() - sender.lastSeenMs <= SENDER_QUIET_MS) continue;
      const remote = remoteOf(sender);
      const remoteStatus = remote?.status();
      if (remoteStatus && !remoteStatus.ok && remoteStatus.error !== 'not read yet') continue;
      list.push(`${remote?.name ?? sender.name}: its Claude Code chats were last heard at ${clockTime(sender.lastSeenMs, clock())} (asleep or offline?); showing what was read then.`);
    }
    return list;
  }

  /** Claude Code on this Mac, for the health list: read here (with how many chats show), or off and why. */
  function localClaude() {
    const off = (why) => ({ ok: null, lastSeenAt: null, error: null, state: 'off', chats: 0, why });
    if (!claude) return off(claudeOff ?? 'switched off on this Mac');
    if (claude.found?.() === false) return off('no Claude Code folder on this Mac (~/.claude/projects)');
    return { ok: true, lastSeenAt: null, error: null, state: 'local', chats: base.claudeChats.get(base.here.id) ?? 0 };
  }

  /** Whether another computer's T3 Code sessions can be settled now (through its sender): `{ ok, why }`. */
  function senderSettle(machineId, name) {
    const sender = (senders?.list() ?? []).find((item) => item.id === machineId);
    const readiness = settleReadiness(sender);
    return { ok: readiness.code === 'ok', why: settleWords(readiness, name) };
  }

  /**
   * The computers, this one first. Every one carries `claude` for the health list:
   * `{ ok, lastSeenAt, error, state: 'local' | 'off' | 'sending' | 'stale' | 'none', chats }` ('off' adds `why`;
   * `ok` is null when there is nothing to be right or wrong about). A Mac known only from its sender has
   * `claudeOnly: true` (the board does not read its T3 Code). Every other computer whose T3 Code the board reads has
   * `settle: { ok, why }`: whether its sessions can be settled now, through its sender.
   */
  function machineList() {
    const list = [
      { ...base.here, ok: true, error: null, refreshedAt: null, expiresAt: null, claude: localClaude() },
      ...remotes.filter((remote) => remote.environmentId !== t3.environmentId)
        .map((remote) => ({ id: remote.environmentId ?? remote.url, name: remote.name, local: false, ...remote.status(),
          claude: { ok: null, lastSeenAt: null, error: null, state: 'none', chats: 0 } })),
    ];
    for (const sender of senders?.list() ?? []) {
      if (sender.id === t3.environmentId) continue;
      const error = sender.stale ? `last heard ${sender.lastSeenMs === null ? 'never' : clockTime(sender.lastSeenMs, clock())}` : null;
      const claudeInfo = { ok: !sender.stale, lastSeenAt: sender.lastSeenAt, error, state: sender.stale ? 'stale' : 'sending', chats: base.claudeChats.get(sender.id) ?? 0 };
      const remote = remoteOf(sender);
      const entry = list.find((machine) => machine.id === sender.id) ?? (remote ? list.find((machine) => !machine.local && machine.id === remote.url) : null);
      if (entry) Object.assign(entry, { id: sender.id, claude: claudeInfo });
      else list.push({ id: sender.id, name: sender.name, local: false, ok: !sender.stale, error, refreshedAt: sender.lastSeenAt, expiresAt: null, claude: claudeInfo, claudeOnly: true });
    }
    for (const machine of list) if (!machine.local && !machine.claudeOnly) machine.settle = senderSettle(machine.id, machine.name);
    return list;
  }

  function state() {
    const { list } = threads();
    return {
      generatedAt: new Date(clock()).toISOString(),
      // Changes when the page's own files change, so an open tab knows it is out of date and reloads.
      pageVersion: pageVersion(),
      t3: { environmentId: t3.environmentId, dbPath: t3.dbPath, dataVersion: base.t3Version, actions: actions.status() },
      machines: machineList(),
      warnings: warnings(),
      integrations: integrations.status(),
      // New titles after the 3rd run: on or off, and how many older open sessions could still get one.
      titles: titleStatus(),
      // My open Linear tickets: the pool for the Today stack.
      myTickets: (integrations.myTickets?.() ?? []).map((ticket) => ({ ...ticket, url: safeUrl(ticket.url) })),
      projects: base.projects,
      // The models this computer's sessions used lately, most used first: the choices for a new session.
      models: base.models,
      threads: list,
      board: board(),
    };
  }

  async function detail(threadId, before) {
    const thread = threads().byId.get(threadId);
    if (!thread) return null;
    // A Claude Code chat on another Mac that sends them: asked for through its open long-poll, else the saved copy.
    if (thread.source === 'claude' && !thread.machine.local) return senderDetail(thread, before);
    // A Claude Code session: its transcript on this Mac, read now.
    if (thread.source === 'claude') {
      const empty = { thread, pendingQuestions: [], timeline: [], runs: null, tokens: null, subagents: [], lastWords: { user: null, agent: null } };
      try {
        const rest = await claude?.detail(threadId, { before });
        return rest ? { thread, ...rest } : empty;
      } catch {
        return empty;
      }
    }
    // A session on another computer: its conversation is read from T3 Code there, now (no older pages).
    if (!thread.machine.local) {
      const remote = remotes.find((item) => item.environmentId === thread.machine.id);
      const empty = { thread, pendingQuestions: [], timeline: [], runs: null, tokens: null, subagents: [], elsewhere: true };
      if (!remote?.detail || before) return empty;
      try {
        const rest = await remote.detail(threadId);
        return rest ? { thread, ...rest, elsewhere: true, readFrom: thread.machine.name } : empty;
      } catch (error) {
        return { ...empty, elsewhereError: String(error?.message ?? 'could not be read').slice(0, 160) };
      }
    }
    const rest = t3.threadDetail(threadId, { before });
    return rest ? { thread, ...rest } : null;
  }

  async function senderDetail(thread, before) {
    const name = thread.machine.name;
    const sessionId = thread.claude?.sessionId;
    const page = before === null || before === undefined || before === '' ? null : Number(before);
    const empty = { thread, pendingQuestions: [], timeline: [], runs: null, tokens: null, subagents: [], lastWords: { user: null, agent: null }, elsewhere: true, readFrom: name };
    const asked = senders && Number.isInteger(page ?? 0) ? await senders.requestDetail(thread.machine.id, sessionId, page) : null;
    if (asked?.detail) return { thread, ...asked.detail, elsewhere: true, readFrom: name, readAt: new Date(asked.readAt).toISOString(), canPage: true };
    const saved = page === null ? senders?.savedDetail(thread.machine.id, sessionId) : null;
    if (saved) {
      return {
        thread, ...saved.detail, elsewhere: true, readFrom: name, readAt: new Date(saved.readAt).toISOString(), canPage: false,
        elsewhereNote: `${name} did not answer (asleep or offline?); showing what was read at ${clockTime(saved.readAt, clock())}`,
      };
    }
    return { ...empty, elsewhereError: asked?.error ? `${name}: ${asked.error}` : `no answer: is ${name} awake and online?` };
  }

  /** `{ machineId }`: the computer the page that asks is on (null when unknown). */
  function viewer(forwardedFor) {
    const localId = baseThreads().here.id;
    if (senders) return { machineId: senders.viewerOf(forwardedFor, localId) };
    return { machineId: forwardedFor === undefined ? localId : null };
  }

  function search(query) {
    const q = String(query ?? '').trim().slice(0, QUERY_CHARS);
    if (q === '') return [];
    const needle = q.toLowerCase();
    const hits = [];
    for (const thread of threads().list) {
      if (hits.length >= SEARCH_LIMIT) return hits;
      if (!thread.title.toLowerCase().includes(needle)) continue;
      hits.push({ threadId: thread.id, title: thread.title, role: 'title', at: thread.lastActivityAt, snippet: cutText(thread.title, SNIPPET_CHARS) });
    }
    for (const hit of t3.search(q, { limit: SEARCH_LIMIT - hits.length })) {
      hits.push({ threadId: hit.threadId, title: hit.title, role: hit.role, at: hit.at, snippet: hit.snippet });
    }
    return hits.slice(0, SEARCH_LIMIT);
  }

  return {
    pollT3,
    state,
    detail,
    viewer,
    search,
    board,
    isListed: (threadId) => threads().byId.has(threadId),
    threadList: () => threads().list,
    // This computer's projects, for the bug button.
    projectsHere: () => { const from = baseThreads(); return from.projects.filter((project) => project.machineId === from.here.id && project.source !== 'claude'); },
    knownModel: (provider, model) => (baseThreads().models ?? []).some((item) => item.provider === provider && item.model === model),
    isLocal: (threadId) => threads().byId.get(threadId)?.machine.local === true,
    // A Claude Code session: the board only reads it; T3 Code actions are refused, Settle / Unsettle are the board's own.
    isClaude: (threadId) => threads().byId.get(threadId)?.source === 'claude',
    /** The marks that Settle or Unsettle writes for these Claude Code chats: `{ [id]: mark | null }`. */
    claudeSettleChanges: (ids, action) => {
      const info = baseThreads().claudeInfo;
      const at = new Date(clock()).toISOString();
      return Object.fromEntries(ids.map((id) => [id, settleMarkFor(action, info.get(id) ?? { natural: false }, at)]));
    },
    /** What the once-a-minute tidying changes in the marks (empty when nothing). */
    tidyClaudeMarks: () => tidySettleMarks(settleMarks().marks, baseThreads().claudeInfo, clock()),
    // 'here', 'away' (a project on another computer) or null (no such project).
    projectPlace: (projectId) => {
      const from = baseThreads();
      const project = from.projects.find((item) => item.id === projectId);
      if (!project) return null;
      if (project.source === 'claude') return 'claude';
      return project.machineId === from.here.id ? 'here' : 'away';
    },
    /** The computer a listed session lives on: `{ id, name, local }`, or null. */
    machineOf: (threadId) => threads().byId.get(threadId)?.machine ?? null,
    /** Whether that computer's T3 Code sessions can be settled now (through its sender): `{ ok, why }`. */
    senderSettle: (machineId, name) => senderSettle(machineId, name),
    /**
     * Ask that computer's T3 Code for its session list now (after a Settle there); resolves once read, or at once.
     * `fresh`: a read already running may have started before the change there, so it waits for it and reads again.
     */
    refreshRemote: (machineId) => remotes.find((remote) => remote.environmentId === machineId)?.refresh?.({ fresh: true }) ?? Promise.resolve(),
    remoteChanged: () => { remoteVersion += 1; },
    boardChanged: () => { boardVersion += 1; },
    integrationsChanged: () => { integrationsVersion += 1; },
  };
}

// ---------- HTTP: answers ----------

const AUTO_TITLE_MS = 60000;

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://avatars.githubusercontent.com; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function send(res, status, headers, body) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(res.req?.method === 'HEAD' ? undefined : body);
}

function sendJson(res, status, value, headers = {}) {
  const body = Buffer.from(JSON.stringify(value));
  send(res, status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', ...headers }, body);
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

function logError(what, error) {
  console.error(`[t3-board] ${new Date().toISOString()} ${what}: ${oneLine(error?.message ?? error)}`);
}

function sendError(req, res, error) {
  const known = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599;
  const status = known ? error.status : 500;
  if (status >= 500) logError(`${req.method} ${String(req.url).split('?')[0]} failed`, error);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendJson(res, status, { error: oneLine(error?.message) || 'internal error', ...(known && error.extra ? error.extra : {}) }, status === 413 ? { connection: 'close' } : {});
}

// ---------- the page's version ----------

const PAGE_VERSION_MAX_AGE_MS = 3000;

// A short fingerprint of every file under public/ (path, size, time of change), looked up again
// at most every few seconds. A merge that changes the page changes it; nothing else does.
function createPageVersion(root, clock) {
  let cached = null;
  let readAt = -Infinity;
  const walk = (dir, out) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (entry.isFile()) {
        const stat = fs.statSync(full);
        out.push(`${path.relative(root, full)}:${stat.size}:${Math.round(stat.mtimeMs)}`);
      }
    }
    return out;
  };
  return function pageVersion() {
    const now = clock();
    if (cached !== null && Math.abs(now - readAt) < PAGE_VERSION_MAX_AGE_MS) return cached;
    readAt = now;
    try {
      cached = createHash('sha256').update(walk(root, []).join('\n')).digest('hex').slice(0, 16);
    } catch (error) {
      logError('could not read the page files', error);
    }
    return cached;
  };
}

// ---------- HTTP: who may ask ----------

// Headers a proxy adds. A request for the local address that carries one did not come straight
// from this Mac, so it is never treated as local.
const FORWARD_HEADERS = ['tailscale-user-login', 'tailscale-user-name', 'tailscale-headers-info', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded'];

function headerCount(req, name) {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) count += 1;
  return count;
}

/**
 * Who is asking: `{ origin, remote }`, or `{ refuse: why }`.
 * - Local: the Host is `127.0.0.1:<port>` or `localhost:<port>` and no proxy header is present.
 * - Remote, only when `remote = { host, ownerLogin }` is set: the Host is exactly that name and the
 *   request carries exactly one `Tailscale-User-Login`, equal to the owner's login. This is safe only
 *   behind `tailscale serve` in HTTP proxy mode: tailscaled is then the one way in from the network,
 *   it removes any login header a client sends and writes the real one (none for tagged devices).
 */
// ---------- the local lock ----------
// On this Mac anything can open a connection to 127.0.0.1, Docker containers included. So /api/ asks local
// callers for a key that only the owner's browser holds: <boardHome>/local-key (mode 600), handed to the
// browser once through /unlock?key=… (what `t3-board open` opens) and kept there as an HttpOnly cookie.

const KEY_COOKIE = 't3board_key';
const KEY_FILE = 'local-key';

/** The key, made on first use. */
export function localKey(boardHome) {
  const file = path.join(boardHome, KEY_FILE);
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(saved)) return saved;
  } catch { /* none yet */ }
  fs.mkdirSync(boardHome, { recursive: true });
  const key = randomBytes(32).toString('hex');
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return key;
}

// One-time pairing codes: a browser that has no key types one (or opens /unlock?code=…) and gets the key
// cookie. Codes are made only by a caller that has the key (the CLI reads the key file; an unlocked page).
const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_MAX_ASKS = 50;
const PAIR_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PAIR_MAX_WRONG = 10;

export function createPairing(clock = Date.now) {
  const codes = new Map(); // code -> expires at
  // Agent pairing: a locked page asks (a long random id only it knows), an agent on this Mac approves that id
  // with the key, and the page then collects the key cookie. id -> { until, approved }
  const asks = new Map();
  let wrong = [];
  const clean = (value) => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const prune = () => { for (const [id, ask] of asks) if (ask.until <= clock()) asks.delete(id); };
  return {
    ask() {
      prune();
      if (asks.size >= PAIR_MAX_ASKS) asks.delete(asks.keys().next().value);
      const id = randomBytes(16).toString('hex');
      asks.set(id, { until: clock() + PAIR_TTL_MS, approved: false });
      return id;
    },
    /** True when `id` is a live ask; it is then let in at its next collect. */
    approve(id) {
      prune();
      const ask = typeof id === 'string' ? asks.get(id) : undefined;
      if (!ask) return false;
      ask.approved = true;
      return true;
    },
    /** 'in' (once, then the ask is gone), 'waiting', or 'gone'. */
    collect(id) {
      prune();
      const ask = typeof id === 'string' ? asks.get(id) : undefined;
      if (!ask) return 'gone';
      if (!ask.approved) return 'waiting';
      asks.delete(id);
      return 'in';
    },
    make() {
      const bytes = randomBytes(8);
      const raw = [...bytes].map((byte) => PAIR_ALPHABET[byte % PAIR_ALPHABET.length]).join('');
      for (const [code, until] of codes) if (until <= clock()) codes.delete(code);
      codes.set(raw, clock() + PAIR_TTL_MS);
      return `${raw.slice(0, 4)}-${raw.slice(4)}`;
    },
    /** true once for a live code; too many wrong tries close pairing for a while. */
    use(value) {
      const now = clock();
      wrong = wrong.filter((at) => now - at < PAIR_TTL_MS);
      if (wrong.length >= PAIR_MAX_WRONG) return false;
      const code = clean(value);
      const until = codes.get(code);
      if (until && until > now) {
        codes.delete(code);
        return true;
      }
      wrong.push(now);
      return false;
    },
  };
}

function sameKey(given, key) {
  if (typeof given !== 'string' || given.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(key));
}

function cookieValue(req, name) {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

// ---------- the bug button ----------

const BUG_GAP_MS = 20_000;
const BUG_TEXT = 4000;
const BUG_IMAGES = 4;
const BUG_IMAGE_BYTES = 6 * 1024 * 1024;
const BUG_KEEP_MS = 30 * 86400_000;
// Image types by their first bytes, never by what the page says.
const IMAGE_KINDS = [
  { ext: 'png', test: (b) => b.length > 8 && b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG' },
  { ext: 'jpg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { ext: 'gif', test: (b) => b.length > 6 && b.toString('latin1', 0, 4) === 'GIF8' },
  { ext: 'webp', test: (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
];

/** The screenshots as checked files in <boardHome>/bug-reports/<time>/, readable by this user only. Returns their paths. */
export function saveBugImages(boardHome, images, now = Date.now()) {
  const list = Array.isArray(images) ? images : [];
  if (list.length > BUG_IMAGES) throw httpError(400, `at most ${BUG_IMAGES} screenshots`);
  const files = list.map((image, index) => {
    const data = typeof image?.data === 'string' ? image.data.replace(/^data:[^,]*,/, '') : '';
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length) throw httpError(400, `screenshot ${index + 1} is empty`);
    if (bytes.length > BUG_IMAGE_BYTES) throw httpError(400, `screenshot ${index + 1} is over 6 MB`);
    const kind = IMAGE_KINDS.find((candidate) => candidate.test(bytes));
    if (!kind) throw httpError(400, `screenshot ${index + 1} is not a PNG, JPEG, GIF or WebP image`);
    return { bytes, ext: kind.ext };
  });
  const root = path.join(boardHome, 'bug-reports');
  // Reports older than 30 days go.
  try {
    for (const name of fs.readdirSync(root)) {
      const folder = path.join(root, name);
      if (now - fs.statSync(folder).mtimeMs > BUG_KEEP_MS) fs.rmSync(folder, { recursive: true, force: true });
    }
  } catch { /* no reports yet */ }
  if (!files.length) return [];
  const folder = path.join(root, new Date(now).toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  return files.map((file, index) => {
    const target = path.join(folder, `screenshot-${index + 1}.${file.ext}`);
    fs.writeFileSync(target, file.bytes, { mode: 0o600 });
    return target;
  });
}

function sameFolder(a, b) {
  try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return path.resolve(String(a)) === path.resolve(String(b)); }
}

function originOf(folder) {
  try {
    return execFileSync('git', ['-C', folder, 'remote', 'get-url', 'origin'], { timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch { return ''; }
}

/** The last `lines` lines of each board log, masked, for the agent. */
function logTail(boardHome, lines = 40) {
  const out = [];
  for (const name of ['server.err.log', 'app-server.log']) {
    const file = path.join(boardHome, 'logs', name);
    try {
      const stat = fs.statSync(file);
      const fd = fs.openSync(file, 'r');
      const size = Math.min(stat.size, 64 * 1024);
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, stat.size - size);
      fs.closeSync(fd);
      const tail = buffer.toString('utf8').split('\n').filter(Boolean).slice(-lines).join('\n');
      if (tail) out.push(`${name}:\n${maskSecrets(tail)}`);
    } catch { /* no such log */ }
  }
  return out.join('\n\n').slice(-6000);
}

const clip = (value, max) => String(value ?? '').replace(/\r/g, '').slice(0, max);

/** The request the agent gets: what the person saw, what the board knows, and how to fix it here. */
export function bugMessage({ text, context = {}, version = '', logs = '', status = [], screenshots = [] }) {
  const errors = (Array.isArray(context.errors) ? context.errors : []).slice(-15).map((line) => `  - ${clip(maskSecrets(line), 300)}`);
  return [
    'Bug report from T3 Board\'s bug button.',
    '',
    'What went wrong, in the reporter\'s words:',
    clip(text, BUG_TEXT).split('\n').map((line) => `> ${line}`).join('\n'),
    '',
    'What the board knows:',
    `- T3 Board ${version || '?'}${context.app ? `, Mac app ${clip(context.app, 40)}` : ', in a browser'}; page: ${clip(context.view, 200) || '?'}`,
    `- Reported: ${new Date().toISOString()}`,
    ...(status.length ? [`- Status: ${status.map((line) => clip(line, 200)).join('; ')}`] : []),
    ...(screenshots.length ? ['- Screenshots from the reporter (open each one to see what they saw):', ...screenshots.map((file) => `  - ${file}`)] : []),
    ...(errors.length ? ['- Recent errors in the page:', ...errors] : ['- No errors were caught in the page.']),
    ...(logs ? ['- Server logs, last lines (secrets masked):', '```', logs, '```'] : []),
    '',
    'Please:',
    '1. Read AGENTS.md and docs/ARCHITECTURE.md, then find the cause. Reproduce it first: `npm test`, or `node dev/mock-server.mjs` with a headless browser when it is in the page.',
    '2. Fix it on a new branch, with a test that fails before the fix; run `npm test`.',
    '3. Push the branch and open a pull request against this repo\'s origin (`gh pr create`) that says what the cause was and how it is fixed.',
    '4. Answer here with the pull request link, and say what you could not check.',
    'Test only on the fixtures and invented data; never on the reporter\'s board (~/.t3-board) or T3 Code\'s database.',
  ].join('\n');
}

function createBugReports({ boardState, actions, boardHome, clock, environmentId, repoRoot }) {
  let last = 0;
  const version = (() => { try { return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version; } catch { return ''; } })();
  // The project to work in: the board's own folder, or another checkout of the t3-board repo.
  const findProject = () => boardState.projectsHere().find((project) => project.workspaceRoot
    && (sameFolder(project.workspaceRoot, repoRoot) || /[/:]t3-board(\.git)?$/.test(originOf(project.workspaceRoot))));
  const isCheckout = () => fs.existsSync(path.join(repoRoot, '.git'));

  async function report(body) {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) throw httpError(400, 'say what went wrong');
    if (text.length > BUG_TEXT) throw httpError(400, `at most ${BUG_TEXT} characters`);
    if (clock() - last < BUG_GAP_MS) throw httpError(429, 'one report every 20 seconds');
    // Checked before anything starts; saved once the report is sure to go.
    if (Array.isArray(body.images) && body.images.length > BUG_IMAGES) throw httpError(400, `at most ${BUG_IMAGES} screenshots`);
    let project = findProject();
    if (!project && isCheckout()) {
      await actions.addProject({ folder: repoRoot, title: 't3-board' });
      for (let i = 0; i < 20 && !project; i += 1) {
        boardState.pollT3();
        project = findProject();
        if (!project) await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!project) {
      throw Object.assign(httpError(409, 'the board\'s code is not on this Mac as a T3 Code project'), { extra: { needsClone: true } });
    }
    last = clock();
    const state = boardState.state();
    const status = [
      ...Object.entries(state.integrations ?? {}).map(([name, item]) => `${name} ${item.ok ? 'ok' : `not ok (${item.error})`}`),
      `actions ${state.t3?.actions?.ok ? 'ok' : `not ok (${state.t3?.actions?.error ?? '?'})`}`,
      ...(state.warnings ?? []).slice(0, 5),
    ];
    const screenshots = saveBugImages(boardHome, body.images, clock());
    const message = bugMessage({ text, context: body.context ?? {}, version, logs: logTail(boardHome), status, screenshots });
    const title = `Bug: ${text.split('\n')[0].replace(/\s+/g, ' ').slice(0, 60)}`;
    const result = await actions.start({ projectId: project.id, message, title, base: 'main' });
    const env = environmentId();
    return { ...result, projectId: project.id, openUrl: env ? `t3code://threads/${env}/${encodeURIComponent(result.threadId)}` : null };
  }

  return { report };
}

const MODEL_DAYS = 60;
const MODEL_CHOICES = 8;

function noteModel(use, raw, now) {
  if (typeof raw?.provider !== 'string' || typeof raw?.model !== 'string' || !raw.provider || !raw.model) return;
  const at = Date.parse(raw.updatedAt ?? '');
  if (!(now - at < MODEL_DAYS * 86400_000)) return;
  const key = `${raw.provider}\n${raw.model}`;
  const seen = use.get(key);
  if (seen) seen.count += 1;
  else use.set(key, { provider: raw.provider, model: raw.model, count: 1 });
}

/** `[{ provider, model, count }]`: the models of the last 60 days, most used first, at most eight. */
export function topModels(use) {
  return [...use.values()].sort((x, y) => y.count - x.count || x.model.localeCompare(y.model)).slice(0, MODEL_CHOICES);
}

/** The link as a clean http(s) address, or null: nothing else is handed to `open`. */
export function webLink(value) {
  if (typeof value !== 'string' || value.length > 4000) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

/** Opens `url` in the default browser. `webLink` makes it start with http, so it never reads as an option. */
export function openInDefaultBrowser(url) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/open', [url], { timeout: 10000 }, (error) => (error ? reject(error) : resolve()));
  });
}

function identify(req, port, remote) {
  if (headerCount(req, 'host') !== 1) return { refuse: 'no single host header' };
  const host = req.headers.host;
  const forwarded = FORWARD_HEADERS.some((name) => req.headers[name] !== undefined);
  if ((host === `${HOST}:${port}` || host === `localhost:${port}`) && !forwarded) return { origin: `http://${host}`, remote: false };
  if (!remote) return { refuse: 'forbidden host' };
  if (String(host).toLowerCase() !== remote.host) return { refuse: 'unknown host' };
  if (headerCount(req, 'tailscale-user-login') !== 1) return { refuse: 'no single login header' };
  if (req.headers['tailscale-user-login'] !== remote.ownerLogin) return { refuse: 'not the owner' };
  return { origin: `https://${remote.host}`, remote: true };
}

const AUDIT_REPEAT_MS = 3600_000;
const AUDIT_MAX_BYTES = 5_000_000;

// One line per new remote caller per hour in <boardHome>/remote-access.log: who was let in and who was not.
function createAudit(boardHome, clock) {
  const file = path.join(boardHome, 'remote-access.log');
  const seen = new Map();
  const safe = (value) => String(value ?? '-').slice(0, 200).replace(/[^\x20-\x7e]/g, '?');
  return function audit(result, req, why) {
    const from = req.headers['x-forwarded-for'];
    const key = `${result}|${why}|${from === undefined ? 'local' : safe(from)}`;
    const now = clock();
    if (now - (seen.get(key) ?? -Infinity) < AUDIT_REPEAT_MS) return;
    if (seen.size > 500) seen.clear();
    seen.set(key, now);
    const line = JSON.stringify({
      t: new Date(now).toISOString(), result, why, login: safe(req.headers['tailscale-user-login']),
      from: safe(from), host: safe(req.headers.host), ua: safe(req.headers['user-agent']),
    });
    try {
      fs.mkdirSync(boardHome, { recursive: true });
      if (fs.existsSync(file) && fs.statSync(file).size > AUDIT_MAX_BYTES) fs.renameSync(file, `${file}.1`);
      fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch (error) {
      logError('could not write the access log', error);
    }
  };
}

/** `{ host, ownerLogin }` from the two settings, null when neither is set; half a setting is an error. */
function cleanRemote(host, ownerLogin, where) {
  const name = String(host ?? '').trim().toLowerCase();
  const login = String(ownerLogin ?? '').trim();
  if (!name && !login) return null;
  if (!name || !login) throw new Error(`remote access needs both a host name and the owner's login (${where})`);
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(name) || !name.includes('.')) throw new Error(`"${name.slice(0, 60)}" is not a host name (${where})`);
  return { host: name, ownerLogin: login };
}

// Browsers say where a request comes from. Another site (or another local port) never gets the API,
// even for reads. Tools like curl send neither header and are let through.
function isForeign(req, origin) {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return true;
  return req.headers.origin !== undefined && req.headers.origin !== origin;
}

// Only a plain path is taken: "//host/x" and "/\host/x" would make the URL parser pick another host.
function parseTarget(target, origin) {
  if (typeof target !== 'string' || !target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return null;
  try {
    return new URL(target, origin);
  } catch {
    return null;
  }
}

function readJson(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooBig = Number(req.headers['content-length']) > limit;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooBig = true;
        chunks.length = 0;
      }
      if (size > Math.max(BODY_DRAIN_LIMIT, limit * 2)) req.destroy();
      else if (!tooBig) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooBig) return reject(httpError(413, `request body is too large (the limit is ${limit >= BODY_LIMIT ? `${Math.round(limit / BODY_LIMIT)} MB` : `${Math.round(limit / 1024)} KB`})`));
      if (size === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(httpError(400, 'request body is not valid JSON'));
      }
    });
    // A client that goes away mid-body is not a server error.
    const cutOff = () => reject(httpError(400, 'request was cut off'));
    req.on('error', cutOff);
    req.on('close', cutOff);
  });
}

// ---------- HTTP: the push door for another Mac's Claude Code chats (see senders.mjs) ----------

const PUSH_LIMITS = { join: 4 * 1024, rows: 4 * BODY_LIMIT, wait: 16 * 1024, detail: 2 * BODY_LIMIT, organize: 64 * 1024, leave: 4 * 1024 };

/**
 * `/api/push/*`: no key cookie (the other Mac has none), so every call must come through the Tailscale door, be
 * no browser's, and carry a token this board handed out (only `join` goes without, with a one-time code). The
 * Tailscale check is a second lock only: a program on this Mac can fake its headers. The token is the lock.
 */
async function handlePush({ req, res, url, caller, senders, localId, boardName, afterOrganize = () => {} }) {
  const route = url.pathname.slice('/api/push/'.length);
  if (!senders || !Object.hasOwn(PUSH_LIMITS, route)) return sendJson(res, 404, { error: 'not found' });
  if (req.method !== 'POST') return sendJson(res, 405, { error: `${req.method} is not allowed here` }, { allow: 'POST' });
  if (!caller.remote) return sendJson(res, 403, { error: 'from another Mac only' });
  if (req.headers['x-t3-board'] !== '1') return sendJson(res, 403, { error: 'missing x-t3-board header' });
  if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) return sendJson(res, 403, { error: 'not for browsers' });
  if (!/^application\/json\s*(;|$)/i.test(String(req.headers['content-type'] ?? ''))) return sendJson(res, 415, { error: 'send JSON' });
  const body = await readJson(req, PUSH_LIMITS[route]);
  if (!isObject(body)) throw httpError(400, 'request body must be a JSON object');
  if (body.protocol !== PROTOCOL) return sendJson(res, 426, { error: 'update the sender: t3-board send update' });
  const forwardedFor = req.headers['x-forwarded-for'];
  if (route === 'join') {
    if (body.machine?.id === localId) throw httpError(409, 'that is the board\'s own Mac; its chats show already');
    return sendJson(res, 200, { ...senders.join(body, forwardedFor), board: { name: boardName } });
  }
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(String(req.headers.authorization ?? ''));
  const machineId = bearer ? senders.authorize(bearer[1]) : null;
  if (!machineId) return sendJson(res, 401, { error: 'this Mac is not let in (stopped from the board, or never joined)', removed: true });
  if (body.machine?.id !== machineId) return sendJson(res, 403, { error: 'that token belongs to another Mac' });
  if (route === 'leave') {
    senders.remove(machineId);
    return sendJson(res, 200, { ok: true });
  }
  senders.touch(machineId, forwardedFor);
  if (route === 'rows') return sendJson(res, 200, senders.pushRows(machineId, body));
  if (route === 'detail') return sendJson(res, 200, senders.answerDetail(machineId, body));
  if (route === 'organize') {
    // That Mac's T3 Code changed (or may have, for an answer that came too late): read its list again now.
    try { return sendJson(res, 200, senders.answerOrganize(machineId, body)); } finally { afterOrganize(machineId); }
  }
  const { promise, cancel } = senders.wait(machineId, body);
  res.on('close', cancel);
  return sendJson(res, 200, await promise);
}

// ---------- HTTP: files of the page ----------

function resolvePublicFile(root, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const relative = decoded.endsWith('/') ? `${decoded}index.html` : decoded;
  // No ".." and no dotfiles, whatever the encoding was.
  if (relative.split('/').some((part) => part.startsWith('.'))) return null;
  const file = path.resolve(root, `.${relative}`);
  if (!file.startsWith(root + path.sep)) return null;
  try {
    // A link inside public/ must not lead out of it.
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep)) return null;
    const stat = fs.statSync(real);
    return stat.isFile() ? { file: real, stat } : null;
  } catch {
    return null;
  }
}

function serveStatic(req, res, root, pathname) {
  const found = resolvePublicFile(root, pathname);
  if (!found) return sendJson(res, 404, { error: 'not found' });
  // "no-cache" + an ETag: the browser asks every time, so an edited file shows on reload.
  const etag = `W/"${found.stat.size}-${Math.round(found.stat.mtimeMs)}"`;
  const headers = { 'cache-control': 'no-cache', etag };
  if (req.headers['if-none-match'] === etag) return send(res, 304, headers);
  const body = fs.readFileSync(found.file);
  return send(res, 200, {
    ...headers,
    'content-type': TYPES[path.extname(found.file).toLowerCase()] ?? 'application/octet-stream',
    'content-length': body.length,
  }, body);
}

// ---------- HTTP: the API ----------

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function bodyObject(body) {
  if (!isObject(body)) throw httpError(400, 'request body must be a JSON object');
  return body;
}

// What a Claude Code chat takes from /api/threads/organize, and how many at once.
const CLAUDE_ACTIONS = ['settle', 'unsettle'];
const MAX_CLAUDE_SETTLE = 500;

function buildRoutes({ boardState, store, integrations, actions, events, autoTitler, resetTitleCount = () => {}, bugs = null, senders = null, remote = null }) {
  return [
    // The bug button: a new T3 Code session in the board's own project investigates, fixes and opens a PR.
    // Screenshots come along as base64, so this one route takes up to 32 MB.
    { pattern: /^\/api\/bug$/, bodyLimit: 32 * BODY_LIMIT, POST: async ({ body }) => {
      if (!bugs) throw httpError(503, 'the bug button is not available here');
      return bugs.report(bodyObject(body));
    } },
    // `viewer` is worked out per request: which computer the asking page is on.
    { pattern: /^\/api\/state$/, GET: ({ req }) => ({ ...boardState.state(), viewer: boardState.viewer(req.headers['x-forwarded-for']) }) },
    {
      // "Show another Mac's Claude Code chats": a one-time code and the line to paste on that Mac.
      pattern: /^\/api\/senders\/code$/,
      POST: () => {
        if (!senders) throw httpError(503, 'not available here');
        if (!remote) throw httpError(409, 'remote mode is off, so the other Mac could not reach this board (see "Remote mode" in docs/ARCHITECTURE.md)');
        const code = senders.makeCode();
        return { code, minutes: 10, command: senderCommand(remote.host, code) };
      },
    },
    {
      // "Stop showing its Claude Code chats": its token and everything it sent go.
      pattern: /^\/api\/senders\/([^/]+)$/,
      DELETE: ({ params }) => {
        if (!senders?.remove(params[0])) throw httpError(404, 'no such Mac');
        return { removed: true };
      },
    },
    { pattern: /^\/api\/events$/, GET: ({ req, res }) => events.open(req, res) },
    { pattern: /^\/api\/search$/, GET: ({ query }) => boardState.search(query.get('q')) },
    { pattern: /^\/api\/threads\/meta$/, PATCH: ({ body }) => store.patchThreads(bodyObject(body).ids, body.patch) },
    {
      // Settle, unsettle, rename, new title: the one place the board asks T3 Code to change something (see t3actions.mjs).
      // Claude Code chats (this Mac's and another Mac's) can only be settled and unsettled, and that is the board's
      // own mark in board.json (claudesettle.mjs): Claude Code's files are never written. Another computer's T3 Code
      // sessions can only be settled and unsettled too, and only on that computer, by its own sender (senders.mjs,
      // sender.mjs): the board holds no write token for it. A call may mix all three; each id is done or failed.
      pattern: /^\/api\/threads\/organize$/,
      POST: async ({ body }) => {
        const { ids, action, title } = bodyObject(body);
        if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string' || !boardState.isListed(id))) throw httpError(400, 'unknown session');
        const unique = [...new Set(ids)];
        const claudeIds = unique.filter((id) => boardState.isClaude(id));
        const t3Ids = unique.filter((id) => !boardState.isClaude(id) && boardState.isLocal(id));
        const farIds = unique.filter((id) => !boardState.isClaude(id) && !boardState.isLocal(id));
        if (claudeIds.length > 0 && !CLAUDE_ACTIONS.includes(action)) throw httpError(400, CLAUDE_REFUSAL);
        if (farIds.length > 0 && !ORGANIZE_ACTIONS.includes(action)) throw httpError(400, 'that session lives on another computer; change it in T3 Code there');
        if (claudeIds.length > MAX_CLAUDE_SETTLE) throw httpError(400, `at most ${MAX_CLAUDE_SETTLE} Claude Code chats at once`);
        // Another computer's sessions, by computer: each group goes to that computer's sender.
        const far = new Map();
        for (const id of farIds) {
          const machine = boardState.machineOf(id);
          const group = far.get(machine.id) ?? { id: machine.id, name: machine.name, ids: [] };
          group.ids.push(id);
          far.set(machine.id, group);
        }
        for (const group of far.values()) {
          if (group.ids.length > MAX_ORGANIZE_IDS) throw httpError(400, `at most ${MAX_ORGANIZE_IDS} sessions of ${group.name} at once`);
        }
        // The chats' marks first: when board.json cannot take them, the error is the whole answer and nothing
        // changed anywhere (T3 Code's changes cannot be taken back).
        if (claudeIds.length > 0) store.setClaudeSettle(boardState.claudeSettleChanges(claudeIds, action));
        const failedAll = (list, why) => ({ done: [], failed: list, reasons: Object.fromEntries(list.map((id) => [id, why])) });
        const local = async () => {
          if (t3Ids.length === 0) return null;
          try {
            return await actions.organize(t3Ids, action, { title });
          } catch (error) {
            // Alone, T3 Code's answer is the answer; next to other sessions, it names the T3 ids that failed.
            if (claudeIds.length === 0 && farIds.length === 0) throw error;
            return failedAll(t3Ids, String(error.message ?? 'T3 Code did not answer'));
          } finally {
            // Show the change on the page's next read instead of up to a second later.
            if (boardState.pollT3()) events.changed('t3');
          }
        };
        const elsewhere = async (group) => {
          const ready = boardState.senderSettle(group.id, group.name);
          if (!ready.ok) return failedAll(group.ids, ready.why);
          const answer = await senders.requestOrganize(group.id, action, group.ids);
          // Never picked up: that Mac never got it.
          if (!answer) return failedAll(group.ids, `${group.name} did not answer (asleep or offline?)`);
          // Its T3 Code changed: read its list again at once (at most 3 s here; the page hears of it anyway).
          await Promise.race([Promise.resolve(boardState.refreshRemote(group.id)).catch(() => {}), new Promise((resolve) => { setTimeout(resolve, 3000).unref?.(); })]);
          // Picked up, no answer yet: it may still happen there (its late answer reads its list again).
          if (answer.unanswered) return failedAll(group.ids, `${group.name} got it but has not answered yet; it may still happen there: look again in a minute`);
          return answer;
        };
        const parts = (await Promise.all([local(), ...[...far.values()].map(elsewhere)])).filter(Boolean);
        const done = [...parts.flatMap((part) => part.done ?? []), ...claudeIds];
        const failed = parts.flatMap((part) => part.failed ?? []);
        const reasons = Object.assign({}, ...parts.map((part) => part.reasons ?? {}));
        const result = { action, done, failed };
        if (Object.keys(reasons).length > 0) result.reasons = reasons;
        return result;
      },
    },
    {
      // A message to the agents of local sessions, through T3 Code's own `t3 thread send` (see t3actions.mjs).
      pattern: /^\/api\/threads\/send$/,
      POST: async ({ body }) => {
        const { ids, message } = bodyObject(body);
        if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string' || !boardState.isListed(id))) throw httpError(400, 'unknown session');
        if (ids.some((id) => boardState.isClaude(id))) throw httpError(400, CLAUDE_REFUSAL);
        if (ids.some((id) => !boardState.isLocal(id))) throw httpError(400, 'that session lives on another computer; write to it in T3 Code there');
        // Claude Code takes /command, Codex $command: each session gets the form its agent knows.
        const groups = new Map();
        for (const id of [...new Set(ids)]) {
          const text = commandFor(message, boardState.threadList().find((thread) => thread.id === id)?.model);
          groups.set(text, [...(groups.get(text) ?? []), id]);
        }
        const result = { action: 'send', done: [], failed: [] };
        for (const [text, group] of groups) {
          const part = await actions.send(group, text);
          result.done.push(...part.done);
          result.failed.push(...part.failed);
        }
        if (boardState.pollT3()) events.changed('t3');
        return result;
      },
    },
    {
      // A new session in a project on this computer, through T3 Code's own `t3 thread start` (see t3actions.mjs).
      pattern: /^\/api\/threads\/start$/,
      POST: async ({ body }) => {
        const { projectId, message, title, base, provider, model } = bodyObject(body);
        const where = boardState.projectPlace(projectId);
        if (!where) throw httpError(400, 'unknown project');
        if (where === 'claude') throw httpError(400, 'a Claude Code folder, not a T3 Code project: start the session in Claude Code');
        if (where !== 'here') throw httpError(400, 'that project lives on another computer; start the session in T3 Code there');
        // A model is one of those offered (see topModels), or none: the project's default.
        if ((provider || model) && !boardState.knownModel(provider, model)) throw httpError(400, 'unknown model');
        const result = await actions.start({ projectId, message, title, base, provider: provider || '', model: model || '' });
        if (boardState.pollT3()) events.changed('t3');
        return result;
      },
    },
    {
      pattern: /^\/api\/threads\/([^/]+)$/,
      GET: async ({ params, query }) => {
        const found = await boardState.detail(params[0], query.get('before'));
        if (!found) throw httpError(404, 'thread not found');
        return found;
      },
    },
    { pattern: /^\/api\/folders$/, POST: ({ body }) => store.createFolder(body) },
    {
      pattern: /^\/api\/folders\/([^/]+)$/,
      PATCH: ({ params, body }) => store.updateFolder(params[0], body),
      DELETE: ({ params }) => store.deleteFolder(params[0]),
    },
    { pattern: /^\/api\/folders\/([^/]+)\/restore$/, POST: ({ params }) => store.restoreFolder(params[0]) },
    { pattern: /^\/api\/notes$/, POST: ({ body }) => store.addNote(body) },
    {
      pattern: /^\/api\/notes\/([^/]+)$/,
      PATCH: ({ params, body }) => store.updateNote(params[0], body),
      DELETE: ({ params }) => store.deleteNote(params[0]),
    },
    { pattern: /^\/api\/stages$/, PUT: ({ body }) => store.setStages(bodyObject(body).stages) },
    { pattern: /^\/api\/stack$/, PUT: ({ body }) => store.setStack(bodyObject(body).items) },
    { pattern: /^\/api\/prompts$/, PUT: ({ body }) => store.setPrompts(bodyObject(body).items ?? null) },
    // New titles after the 3rd run: switch on or off; and the catch-up for older open sessions.
    { pattern: /^\/api\/titles$/, PUT: ({ body }) => { const board = store.setAutoTitle(bodyObject(body)); resetTitleCount(); return board; } },
    {
      pattern: /^\/api\/titles\/catch-up$/,
      POST: async () => {
        if (!autoTitler) throw httpError(503, 'new titles are not available');
        const result = await autoTitler.catchUp();
        resetTitleCount();
        if (boardState.pollT3()) events.changed('t3');
        return result;
      },
    },
    {
      // The refresh runs on its own; the page hears about new data through /api/events.
      pattern: /^\/api\/refresh$/,
      POST: () => {
        integrations.refresh({ force: true }).catch((error) => logError('refresh failed', error));
        return boardState.board();
      },
    },
  ];
}

const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];

function decodeParams(match) {
  try {
    return match.slice(1).map(decodeURIComponent);
  } catch {
    throw httpError(400, 'bad escape in the address');
  }
}

async function handleApi(routes, req, res, url) {
  const route = routes.find((candidate) => candidate.pattern.test(url.pathname));
  if (!route) throw httpError(404, 'not found');
  const handler = METHODS.includes(req.method) ? route[req.method] : undefined;
  if (!handler) {
    const allow = METHODS.filter((method) => route[method]).join(', ');
    return sendJson(res, 405, { error: `${req.method} is not allowed here` }, { allow });
  }
  const params = decodeParams(route.pattern.exec(url.pathname));
  const body = req.method === 'GET' ? undefined : await readJson(req, route.bodyLimit ?? BODY_LIMIT);
  const result = await handler({ params, query: url.searchParams, body, req, res });
  if (result !== STREAMING) sendJson(res, 200, result);
  return undefined;
}

// ---------- live updates (Server-Sent Events) ----------

function createEvents() {
  const clients = new Set();

  function open(req, res) {
    if (clients.size >= MAX_EVENT_CLIENTS) throw httpError(503, 'too many open pages');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    res.write(': connected\n\n');
    clients.add(res);
    const drop = () => clients.delete(res);
    req.on('close', drop);
    res.on('close', drop);
    res.on('error', drop);
    return STREAMING;
  }

  function write(frame) {
    for (const res of clients) {
      // A page that stopped reading must not make us hold its events forever.
      if (res.writableLength > MAX_EVENT_BACKLOG) {
        clients.delete(res);
        res.destroy();
      } else {
        res.write(frame);
      }
    }
  }

  return {
    open,
    changed: (what) => write(`event: changed\ndata: ${JSON.stringify({ what })}\n\n`),
    keepAlive: () => write(': keep-alive\n\n'),
    close() {
      for (const res of clients) res.end();
      clients.clear();
    },
  };
}

// ---------- the server ----------

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/**
 * Starts the server and resolves { url, port, close() } once it listens.
 * `integrations` (a ready-made object), `clock` and `publicDir` are for tests.
 */
export async function startServer({
  port = DEFAULT_PORT,
  t3Home,
  boardHome,
  noIntegrations = false,
  noActions = false,
  pollMs = 1000,
  claudeTidyMs = CLAUDE_MARK_TIDY_MS,
  remote: givenRemote = null,
  integrations: givenIntegrations,
  actions: givenActions,
  remotes: givenRemotes,
  // Claude Code sessions: read from `claudeHome` (the program passes CLAUDE_CONFIG_DIR or ~/.claude); none without it.
  // Tests pass a ready-made reader as `claude`, or false.
  claude: givenClaude,
  claudeHome = null,
  // The Claude app's session list (titles, archived, scheduled runs); read only with claudeHome.
  claudeAppDir = null,
  localName,
  clock = Date.now,
  publicDir = PUBLIC_DIR,
  // true: /api/ from this Mac needs the key cookie (the real server); tests leave it off.
  localLock = false,
  // true: ask T3 Code for new titles after the 3rd run (the real server); tests leave it off.
  autoTitles = false,
  // (url) => Promise: opens a link in this Mac's default browser (the real server); tests pass a fake, null turns it off.
  openLink = null,
  // The folder whose code the bug button's agent fixes: this checkout (tests pass their own).
  bugRepoRoot = BOARD_ROOT,
  // Claude Code chats other Macs send (senders.mjs): kept under boardHome. Tests pass a ready-made one, or false.
  senders: givenSenders,
  // This Mac's own Tailscale addresses, for `viewer` (an array or a function; the program reads `tailscale ip`).
  selfIps = null,
} = {}) {
  if (!t3Home || !boardHome) throw new Error('startServer needs { t3Home, boardHome }');
  const remote = givenRemote ? cleanRemote(givenRemote.host, givenRemote.ownerLogin, 'startServer') : null;
  const audit = remote ? createAudit(boardHome, clock) : null;
  const publicRoot = fs.realpathSync(publicDir);
  const key = localLock ? localKey(boardHome) : null;
  const pairing = createPairing(clock);
  const store = openStore({ home: boardHome });
  const t3 = openT3({ t3Home });
  const integrations = givenIntegrations ?? createIntegrations({ home: boardHome, disabled: noIntegrations });
  const actions = givenActions ?? createT3Actions({ t3Home, disabled: noActions });
  // Other computers: given (tests), or the ones saved in machines.json with their tokens in the Keychain.
  const saved = givenRemotes ? { machines: [], warning: null } : loadMachines(boardHome);
  const remotes = givenRemotes ?? saved.machines.map((machine) => openRemote({ url: machine.url, name: machine.name, token: () => keychainToken(machine.url), clock, mask: maskSecrets }));
  const claude = givenClaude === false ? null
    : givenClaude ?? (claudeHome ? openClaudeSessions({ home: claudeHome, appDir: claudeAppDir, mask: maskSecrets, now: clock }) : null);
  const senders = givenSenders === false ? null : givenSenders ?? openSenders({ home: boardHome, clock, selfIps, log: (line) => logError('senders', line) });
  const pageVersion = createPageVersion(publicRoot, clock);
  let announcedPage = pageVersion();
  let titleStatusNow = () => ({ enabled: false, waiting: 0 });
  const boardName = localName ?? localMachineName();
  const boardState = createBoardState({
    titleStatus: () => titleStatusNow(),
    t3, store, integrations, actions, clock, remotes, claude, senders,
    claudeOff: givenClaude === false || claudeHome ? null : 'switched off on this Mac (T3_BOARD_NO_CLAUDE=1)',
    localName: boardName, extraWarnings: saved.warning ? [saved.warning] : [],
    pageVersion,
  });
  const events = createEvents();
  // New titles from T3 Code after a session's 3rd run (see autotitle.mjs).
  const autoTitler = createAutoTitler({ t3, store, actions, threads: () => boardState.threadList(), clock, log: (line) => logError(line) });
  let waitingCache = { at: 0, count: 0 };
  const titleStatus = () => {
    if (clock() - waitingCache.at > 30000) waitingCache = { at: clock(), count: autoTitler.waiting() };
    const settings = autoTitler.settings();
    return { enabled: settings.enabled !== false, waiting: waitingCache.count };
  };
  titleStatusNow = titleStatus;
  const bugs = createBugReports({ boardState, actions, boardHome, clock, environmentId: () => t3.environmentId, repoRoot: bugRepoRoot });
  const routes = buildRoutes({ boardState, store, integrations, actions, events, autoTitler, resetTitleCount: () => { waitingCache.at = 0; }, bugs, senders, remote });
  let actualPort = null;

  async function handle(req, res) {
    const caller = identify(req, actualPort, remote);
    if (caller.refuse) {
      audit?.('denied', req, caller.refuse);
      return sendJson(res, 403, { error: 'forbidden host' });
    }
    if (caller.remote) audit('ok', req, '');
    const { origin } = caller;
    const url = parseTarget(req.url, origin);
    if (!url) return sendJson(res, 400, { error: 'bad address' });
    // Another Mac pushing its Claude Code chats: its own door, locked by a token instead of the key cookie.
    if (url.pathname.startsWith('/api/push/')) {
      return handlePush({ req, res, url, caller, senders, localId: t3.environmentId ?? 'local', boardName, afterOrganize: (id) => { boardState.refreshRemote(id).catch?.(() => {}); } });
    }
    const reading = req.method === 'GET' || req.method === 'HEAD';
    const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/');
    if (key) {
      // Every caller needs the key cookie, this Mac and the other one alike: a request sent straight to
      // 127.0.0.1 can carry the same headers as one that came through `tailscale serve`.
      const cookie = `${KEY_COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${caller.remote ? '; Secure' : ''}`;
      const unlocked = sameKey(cookieValue(req, KEY_COOKIE), key);
      // A one-time pairing code, as a link (`t3-board open`) or typed into the locked page.
      if (url.pathname === '/unlock' && reading) {
        if (!pairing.use(url.searchParams.get('code'))) return sendJson(res, 403, { error: 'this code is wrong, used or too old' });
        res.writeHead(302, { location: '/', 'set-cookie': cookie, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        return res.end();
      }
      // Agent pairing (see createPairing): ask and collect need no key; approve needs it.
      if (url.pathname === '/api/pair/ask' && req.method === 'POST') {
        if (req.headers['x-t3-board'] !== '1' || isForeign(req, origin)) return sendJson(res, 403, { error: 'not allowed' });
        return sendJson(res, 200, { id: pairing.ask(), minutes: PAIR_TTL_MS / 60000 }, { 'cache-control': 'no-store' });
      }
      if (url.pathname === '/api/pair/collect' && req.method === 'POST') {
        if (req.headers['x-t3-board'] !== '1' || isForeign(req, origin)) return sendJson(res, 403, { error: 'not allowed' });
        const body = await readJson(req).catch(() => null);
        const result = pairing.collect(body?.id);
        if (result === 'in') return sendJson(res, 200, { ok: true }, { 'set-cookie': cookie, 'cache-control': 'no-store' });
        return sendJson(res, result === 'waiting' ? 202 : 410, { waiting: result === 'waiting' });
      }
      if (url.pathname === '/api/pair' && req.method === 'POST') {
        if (req.headers['x-t3-board'] !== '1' || isForeign(req, origin)) return sendJson(res, 403, { error: 'not allowed' });
        const body = await readJson(req).catch(() => null);
        if (!pairing.use(body?.code)) return sendJson(res, 403, { error: 'this code is wrong, used or too old' });
        return sendJson(res, 200, { ok: true }, { 'set-cookie': cookie });
      }
      // Where the board lives, so the page can hand an agent a command with the real path (the pairing page
      // has no key yet). Only for this Mac: the other Mac gets nothing.
      if (url.pathname === '/api/agent-hints' && reading) return sendJson(res, 200, agentHints(caller));
      if (isApi && !unlocked) return sendJson(res, 401, { error: 'locked', locked: true });
      // A new pairing code, for another browser; only a caller that already has the key gets one.
      if (url.pathname === '/api/pair/approve' && req.method === 'POST') {
        if (req.headers['x-t3-board'] !== '1' || isForeign(req, origin)) return sendJson(res, 403, { error: 'not allowed' });
        const body = await readJson(req).catch(() => null);
        return pairing.approve(body?.id) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'no such request, or it ran out (10 minutes)' });
      }
      if (url.pathname === '/api/pair/new' && req.method === 'POST') {
        if (req.headers['x-t3-board'] !== '1' || isForeign(req, origin)) return sendJson(res, 403, { error: 'not allowed' });
        return sendJson(res, 200, { code: pairing.make(), minutes: PAIR_TTL_MS / 60000 });
      }
    }
    if (!reading && req.headers['x-t3-board'] !== '1') return sendJson(res, 403, { error: 'missing x-t3-board header' });
    if ((isApi || !reading) && isForeign(req, origin)) return sendJson(res, 403, { error: 'requests from other sites are not allowed' });
    // The installed app is a Chrome app, so its links open in Chrome; this opens them in the default browser instead.
    // Only for this Mac: from the other one it would open the page on the wrong screen.
    if (url.pathname === '/api/open-link' && req.method === 'POST') {
      if (caller.remote || !openLink) return sendJson(res, 409, { opened: false, error: 'links open on this Mac only' });
      const body = await readJson(req).catch(() => null);
      const link = webLink(body?.url);
      if (!link) return sendJson(res, 400, { error: 'only http and https links' });
      await openLink(link);
      return sendJson(res, 200, { opened: true });
    }
    if (url.pathname === '/api/agent-hints' && reading) return sendJson(res, 200, agentHints(caller));
    if (isApi) return handleApi(routes, req, res, url);
    if (!reading) return sendJson(res, 405, { error: `${req.method} is not allowed here` }, { allow: 'GET, HEAD' });
    return serveStatic(req, res, publicRoot, url.pathname);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => sendError(req, res, error));
  });

  const stopStore = store.onChange(() => {
    boardState.boardChanged();
    events.changed('board');
  });
  const stopRemotes = remotes.map((remote) => remote.onChange(() => {
    boardState.remoteChanged();
    events.changed('t3');
  }));
  for (const remote of remotes) remote.start();
  // A change in a Claude Code transcript (or a session going quiet) reaches open pages like a T3 change.
  const stopClaude = claude?.onChange(() => events.changed('t3'));
  claude?.start();
  // Another Mac's chats arrived, it left, or it turned stale or fresh.
  const stopSenders = senders?.onChange(() => events.changed('t3'));
  const stopIntegrations = integrations.onChange(() => {
    boardState.integrationsChanged();
    events.changed('integrations');
  });

  const timers = [
    setInterval(() => {
      try {
        if (boardState.pollT3()) events.changed('t3');
      } catch (error) {
        logError('change check failed', error);
      }
    }, pollMs),
    setInterval(() => events.keepAlive(), KEEP_ALIVE_MS),
    // Open tabs hear that the page itself changed, read the state and reload themselves.
    setInterval(() => {
      const version = pageVersion();
      if (version === announcedPage) return;
      announcedPage = version;
      events.changed('page');
    }, PAGE_VERSION_MAX_AGE_MS + 1000),
    setInterval(() => {
      integrations.refresh().catch((error) => logError('refresh failed', error));
    }, REFRESH_TICK_MS),
    ...(autoTitles ? [setInterval(() => { autoTitler.tick(); }, AUTO_TITLE_MS)] : []),
    ...(senders ? [setInterval(() => { senders.check(); }, SENDER_CHECK_MS)] : []),
    // Settle / Unsettle marks on Claude Code chats: a gone chat's mark goes after 30 days, a mark the chat moved past goes.
    setInterval(() => {
      try {
        const changes = boardState.tidyClaudeMarks();
        if (Object.keys(changes).length > 0) store.setClaudeSettle(changes);
      } catch (error) {
        logError('tidying the Claude Code settle marks failed', error);
      }
    }, claudeTidyMs),
  ];
  for (const timer of timers) timer.unref();
  let warmUp = null;

  function releaseAll() {
    for (const timer of timers) clearInterval(timer);
    clearImmediate(warmUp);
    stopStore?.();
    stopIntegrations?.();
    for (const stop of stopRemotes) stop?.();
    for (const remote of remotes) remote.close();
    stopClaude?.();
    claude?.close();
    stopSenders?.();
    senders?.close();
    events.close();
    integrations.close?.();
    store.close();
    t3.close();
  }

  try {
    await listen(server, port);
  } catch (error) {
    releaseAll();
    throw error;
  }
  actualPort = server.address().port;

  // Read everything once now, so the first page load is not the slow one.
  warmUp = setImmediate(() => {
    try {
      boardState.state();
    } catch (error) {
      logError('first read failed', error);
    }
  });

  let closing = null;
  function close() {
    closing ??= new Promise((resolve) => {
      releaseAll();
      server.close(() => resolve());
      server.closeAllConnections();
    });
    return closing;
  }

  return { url: `http://${HOST}:${actualPort}`, port: actualPort, remote: remote ? { host: remote.host } : null, close };
}

// ---------- run as a program ----------

// Remote access is off unless both settings are given: in the environment, or in <boardHome>/remote.json
// as { "host": "<this-mac>.<tailnet>.ts.net", "ownerLogin": "<the owner's Tailscale login>" }.
function remoteFromEnv(env, boardHome) {
  if (env.T3_BOARD_REMOTE_HOST || env.T3_BOARD_OWNER_LOGIN) return cleanRemote(env.T3_BOARD_REMOTE_HOST, env.T3_BOARD_OWNER_LOGIN, 'T3_BOARD_REMOTE_HOST and T3_BOARD_OWNER_LOGIN');
  const file = path.join(boardHome, 'remote.json');
  if (!fs.existsSync(file)) return null;
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  return cleanRemote(saved?.host, saved?.ownerLogin, file);
}

function configFromEnv(env = process.env) {
  const port = env.PORT === undefined || env.PORT === '' ? DEFAULT_PORT : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT must be a number from 0 to 65535, got "${env.PORT}"`);
  return {
    port,
    t3Home: env.T3_HOME || path.join(os.homedir(), '.t3'),
    boardHome: env.T3_BOARD_HOME || path.join(os.homedir(), '.t3-board'),
    noIntegrations: env.T3_BOARD_NO_INTEGRATIONS === '1',
    noActions: env.T3_BOARD_NO_ACTIONS === '1',
    remote: remoteFromEnv(env, env.T3_BOARD_HOME || path.join(os.homedir(), '.t3-board')),
    localLock: env.T3_BOARD_NO_LOCK !== '1',
    autoTitles: env.T3_BOARD_NO_ACTIONS !== '1',
    claudeHome: env.T3_BOARD_NO_CLAUDE === '1' ? null : (env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')),
    claudeAppDir: path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'),
  };
}

/** Folders 700 and files 600 under the board's home (logs and cache included). Errors are ignored. */
export function tightenHome(boardHome) {
  const walk = (dir, depth) => {
    let entries;
    try { fs.chmodSync(dir, 0o700); entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { if (depth < 3) walk(full, depth + 1); }
      else { try { fs.chmodSync(full, 0o600); } catch { /* not ours to change */ } }
    }
  };
  walk(boardHome, 0);
}

async function main() {
  // One bad request or a broken timer must not take the page down.
  process.on('uncaughtException', (error) => logError('uncaught exception', error));
  process.on('unhandledRejection', (error) => logError('unhandled rejection', error));

  let running;
  try {
    const config = configFromEnv();
    // The board's own folder and its logs are for the owner only (other accounts on this Mac must not read them).
    tightenHome(config.boardHome);
    // This Mac's own Tailscale addresses tell its pages apart from the other Mac's (`viewer`); only in remote mode.
    running = await startServer({ openLink: openInDefaultBrowser, selfIps: config.remote ? () => readTailscaleIps() : null, ...config });
  } catch (error) {
    const why = error?.code === 'EADDRINUSE' ? 'that port is already in use (is t3-board running already?)' : oneLine(error?.message);
    console.error(`[t3-board] could not start: ${why}`);
    process.exit(1);
  }
  console.log(`t3-board listening on ${running.url}`);
  if (running.remote) console.log(`t3-board also answers the owner's Tailscale login at https://${running.remote.host} (through "tailscale serve" only)`);

  const stop = () => {
    setTimeout(() => process.exit(0), 2000).unref();
    running.close().then(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

function runDirectly() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  try {
    return fs.realpathSync(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (runDirectly()) main();
