// Sessions that live on another computer, read through that computer's own T3 Code API
// with a read-only access token (scope orchestration:read). Nothing is ever written there.
//
// The session list is kept in memory; threadRows() gives rows in the shape derive.mjs expects from
// t3db.mjs. It is fetched whole when T3 Code there says something changed (a live subscription over
// its WebSocket, `orchestration.subscribeShell`), and every `pollMs` as a fallback (every minute while
// the subscription is up). What that list does not carry stays empty: message text (so no previews,
// no "ended on a question"), the pending question's words, and the time of the last timeline item.
// One session's conversation is read on demand (`detail`, from `/threads/:id/bounded`).

const LIST_PATH = '/api/orchestration/shell?omitIdleSubagents=1';
const IDENTITY_PATH = '/.well-known/t3/environment';
const SESSION_PATH = '/api/auth/session';
const CALL_TIMEOUT_MS = 15000;
const LIVE = new Set(['preparing', 'starting', 'running', 'waiting']);
const TICKET_PATH = '/api/auth/websocket-ticket/rpc';
const DETAIL_PATH = (threadId) => `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`;
// While the live subscription is up, the full list is still fetched this often, in case a change was missed.
const LIVE_POLL_MS = 60000;
// After a live change, wait this long for more before fetching (a run sends many changes in a row).
const LIVE_DEBOUNCE_MS = 400;
const RECONNECT_MS = [2000, 5000, 15000, 60000];
const TIMELINE_ITEMS = 60;
const TIMELINE_CHARS = 1200;

const TOOL_NAMES = { command_execution: 'Bash', file_change: 'Edit', file_search: 'Search', web_search: 'WebSearch', subagent: 'Subagent' };
const KIND_BY_TYPE = {
  assistant_message: 'assistant', error: 'error',
  user_input_request: 'question', secret_request: 'question', approval_request: 'question', link_request: 'question',
};
const NOTICE_TEXT = { compaction: 'Context compacted', handoff: 'Handed off to another model' };
const SKIPPED = new Set(['reasoning', 'checkpoint']);

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const plainText = (value) => (typeof value === 'string' ? value : '');

function itemText(item) {
  switch (item.type) {
    case 'user_message': case 'assistant_message': return plainText(item.text);
    case 'notification': case 'handoff': return plainText(item.summary);
    case 'system_notice': case 'run_interrupt_request': case 'run_interrupt_result': return plainText(item.message);
    case 'error': return plainText(item.failure?.message ?? item.message);
    case 'user_input_request': return plainText(item.questions?.[0]?.question ?? item.title);
    case 'secret_request': return plainText(item.reason ?? item.label);
    default: return NOTICE_TEXT[item.type] ?? plainText(item.title);
  }
}

/**
 * One session's conversation from that computer's `/threads/:id/bounded`, in the shape t3db.mjs gives
 * for a local one: `{ pendingQuestions, timeline, runs, tokens, subagents, partial }`. Text is cut and
 * passed through `mask` (secrets out) like local text. `partial`: older history was not sent.
 */
export function detailFromProjection(answer, { mask = (text) => text } = {}) {
  const projection = answer?.projection ?? {};
  const visible = Array.isArray(projection.visibleTurnItems) ? [...projection.visibleTurnItems] : [];
  visible.sort((a, b) => (a?.position ?? 0) - (b?.position ?? 0));
  const timeline = [];
  for (const entry of visible) {
    const item = entry?.item;
    if (!item || typeof item.type !== 'string' || SKIPPED.has(item.type)) continue;
    const tool = item.type === 'dynamic_tool' ? (plainText(item.toolName) || 'Tool') : TOOL_NAMES[item.type];
    const previous = timeline[timeline.length - 1];
    const at = item.updatedAt ?? item.completedAt ?? item.startedAt ?? null;
    if (tool) {
      if (previous?.kind === 'tools') { previous.tools[tool] = (previous.tools[tool] ?? 0) + 1; previous.at = at; }
      else timeline.push({ ordinal: entry.position ?? 0, kind: 'tools', text: '', at, tools: { [tool]: 1 } });
      continue;
    }
    const kind = item.type === 'user_message' ? ((item.createdBy ?? 'user') === 'user' ? 'user' : 'notice') : KIND_BY_TYPE[item.type] ?? 'notice';
    timeline.push({ ordinal: entry.position ?? 0, kind, text: cut(mask(itemText(item)), TIMELINE_CHARS), at: item.startedAt ?? at });
  }
  for (const entry of timeline) {
    if (entry.kind === 'tools') entry.text = Object.entries(entry.tools).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ');
  }

  const runs = Array.isArray(projection.runs) ? projection.runs : [];
  const seconds = (run) => {
    const start = Date.parse(run?.startedAt ?? '');
    const end = Date.parse(run?.completedAt ?? '');
    return Number.isFinite(start) && Number.isFinite(end) && end > start ? (end - start) / 1000 : 0;
  };
  const tokens = { input: 0, output: 0 };
  for (const turn of Array.isArray(projection.providerTurns) ? projection.providerTurns : []) {
    tokens.input += Number(turn?.turnTokenUsage?.inputTokens) || 0;
    tokens.output += Number(turn?.turnTokenUsage?.outputTokens) || 0;
  }

  const itemsByNode = new Map();
  for (const entry of visible) if (entry?.item?.nodeId) itemsByNode.set(entry.item.nodeId, entry.item);
  const pendingQuestions = [];
  for (const request of Array.isArray(projection.runtimeRequests) ? projection.runtimeRequests : []) {
    if (request?.status !== 'pending' || request.kind === 'auth_refresh') continue;
    const item = itemsByNode.get(request.nodeId);
    const questions = Array.isArray(item?.questions) ? item.questions : [];
    if (questions.length === 0) {
      const fallback = plainText(item?.reason ?? item?.label ?? item?.title) || (request.kind === 'user_input' ? 'Waiting for your answer' : 'Waiting for your approval');
      pendingQuestions.push({ header: request.kind === 'user_input' ? '' : 'Approval', question: cut(mask(fallback), 1000), options: [], askedAt: request.createdAt ?? null });
      continue;
    }
    for (const question of questions) {
      pendingQuestions.push({
        header: cut(mask(plainText(question?.header)), 120),
        question: cut(mask(plainText(question?.question)), 1000),
        options: (Array.isArray(question?.options) ? question.options : []).map((option) => ({
          label: cut(mask(plainText(option?.label)), 200), description: cut(mask(plainText(option?.description)), 400),
        })),
        askedAt: request.createdAt ?? null,
      });
    }
  }

  return {
    pendingQuestions,
    timeline: timeline.slice(-TIMELINE_ITEMS),
    runs: {
      count: runs.length,
      failed: runs.filter((run) => run?.status === 'failed').length,
      workSeconds: Math.round(runs.reduce((sum, run) => sum + seconds(run), 0)),
      lastError: null,
    },
    tokens,
    subagents: (Array.isArray(projection.subagents) ? projection.subagents : []).map((agent) => ({
      title: cut(mask(plainText(agent?.title)), 200),
      status: agent?.status ?? null,
      progress: agent?.progress ? cut(mask(plainText(agent.progress)), 200) : null,
      done: agent?.status === 'completed' ? 1 : 0,
      total: 1,
    })),
    partial: answer?.hasMoreHistory === true,
    lastWords: lastWordsOf(projection.messages, mask),
  };
}

const LAST_WORDS_CHARS = 20000;

// The owner's last real message and the agent's last answer, in full (very long ones are cut).
function lastWordsOf(messages, mask) {
  const list = Array.isArray(messages) ? messages : [];
  const latest = (pick) => list.filter(pick).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))[0];
  const words = (message) => {
    const text = plainText(message?.text);
    if (!text.trim()) return null;
    const long = text.length > LAST_WORDS_CHARS;
    return { text: mask(long ? text.slice(0, LAST_WORDS_CHARS) : text), at: message.createdAt ?? null, cut: long };
  };
  return {
    user: words(latest((m) => m?.role === 'user' && (m.createdBy ?? 'user') === 'user')),
    agent: words(latest((m) => m?.role === 'assistant')),
  };
}

/** `https://host` or `http://host:port`, no path; null when it is not a web address. */
export function cleanMachineUrl(value) {
  try {
    const url = new URL(String(value ?? '').trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function runCountOf(latestRunId) {
  const match = /:ordinal:(\d+)$/.exec(String(latestRunId ?? ''));
  return match ? Number(match[1]) + 1 : latestRunId ? 1 : 0;
}

function mapPullRequest(pr) {
  const snapshot = pr?.snapshot ?? {};
  return {
    repository: pr?.repository ?? null, number: pr?.number ?? null, url: pr?.url ?? null, source: pr?.source ?? null,
    title: snapshot.title ?? null, state: snapshot.state ?? null, isDraft: snapshot.isDraft ?? null,
    checksState: snapshot.checksState ?? null, reviewDecision: snapshot.reviewDecision ?? null,
    mergeability: snapshot.mergeability ?? null, headBranch: snapshot.headBranch ?? null, syncedAt: snapshot.syncedAt ?? null,
  };
}

function isListed(thread) {
  return thread && thread.deletedAt == null && thread.archivedAt == null
    && thread.lineage?.relationshipToParent !== 'subagent' && thread.lineage?.sideChat !== true;
}

/** The API's list of threads -> rows for deriveThread (subagents, side chats and archived ones left out). */
export function rowsFromShell(shell) {
  const all = Array.isArray(shell?.threads) ? shell.threads : [];
  const liveChildren = new Map();
  for (const thread of all) {
    if (thread?.lineage?.relationshipToParent !== 'subagent') continue;
    const parent = thread.lineage.parentThreadId;
    const entry = liveChildren.get(parent) ?? { total: 0, live: 0 };
    entry.total += 1;
    if (thread.activeRunId != null || LIVE.has(thread.status)) entry.live += 1;
    liveChildren.set(parent, entry);
  }
  return all.filter(isListed).map((thread) => {
    const status = thread.status === 'idle' ? null : thread.status ?? null;
    const pending = thread.pendingRuntimeRequest ?? null;
    const children = liveChildren.get(thread.id) ?? { total: 0, live: 0 };
    return {
      id: thread.id,
      projectId: thread.projectId ?? null,
      title: thread.title ?? '',
      createdAt: thread.createdAt ?? null,
      updatedAt: thread.updatedAt ?? null,
      branch: thread.branch ?? null,
      worktreePath: thread.worktreePath ?? null,
      model: thread.modelSelection?.model ?? null,
      parentThreadId: thread.lineage?.parentThreadId ?? null,
      rootThreadId: thread.lineage?.rootThreadId ?? thread.id,
      relationship: thread.lineage?.relationshipToParent ?? null,
      forkedFromThreadId: null,
      settledOverride: thread.settledOverride ?? null,
      settledAt: thread.settledAt ?? null,
      snoozedUntil: thread.snoozedUntil ?? null,
      pinnedAt: thread.pinnedAt ?? null,
      lastVisitedAt: thread.lastVisitedAt ?? null,
      pullRequests: (thread.pullRequests ?? []).map(mapPullRequest),
      runStatus: status,
      runRequestedAt: thread.latestRunRequestedAt ?? null,
      runStartedAt: thread.latestRunStartedAt ?? null,
      runCompletedAt: thread.latestRunCompletedAt ?? null,
      runFailureClass: thread.lastErrorClass ?? null,
      liveRunStatus: thread.activeRunId != null ? (thread.activityRunStatus ?? status) : null,
      liveRunRequestedAt: thread.activeRunId != null ? (thread.activityRunStartedAt ?? thread.latestRunRequestedAt ?? null) : null,
      oldestQueuedAt: status === 'queued' ? (thread.latestRunRequestedAt ?? null) : null,
      runCount: runCountOf(thread.latestRunId),
      pendingInputCount: pending?.kind === 'user_input' ? 1 : 0,
      pendingApprovalCount: pending && pending.kind !== 'user_input' ? 1 : 0,
      pendingQuestion: null,
      itemCount: thread.itemCount ?? 0,
      // Not in the list. The newest time the list does carry stands in, so "last activity" is close.
      lastItemAt: thread.latestRunCompletedAt ?? thread.latestRunStartedAt ?? thread.latestRunRequestedAt ?? null,
      // Only work the session is waiting for; a task left running on the side does not hold it.
      pendingBackgroundCount: (thread.pendingBackgroundTasks ?? []).filter((task) => task?.awaited !== false).length,
      subagentTotal: children.total,
      subagentLive: children.live,
      lastUserText: null,
      lastUserAt: thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt ?? null,
      lastAssistantText: null,
      lastAssistantTail: null,
      // No message times in the list, so "your last message got no answer" cannot be told apart
      // from "answered": the later of the two times we do have stands in, which keeps that alarm off.
      lastAssistantAt: [thread.latestRunCompletedAt, thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt]
        .filter(Boolean).sort().at(-1) ?? null,
    };
  });
}

function projectsFromShell(shell) {
  return (Array.isArray(shell?.projects) ? shell.projects : [])
    .filter((project) => project && project.archivedAt == null)
    .map((project) => ({ id: project.id, title: project.title ?? '', workspaceRoot: project.workspaceRoot ?? null, pinned: project.pinnedAt != null }));
}

function sayWhy(status) {
  if (status === 401 || status === 403) return 'the access token was refused (it may have run out)';
  if (status === 404) return 'this address is not a T3 Code';
  return `T3 Code answered ${status}`;
}

/**
 * `{ url, name?, token }` -> a reader with the same calls as t3db.mjs where the server needs them.
 * `token` may be a function, so it can be read from the Keychain at each try.
 */
export function openRemote({
  url, name = null, token, fetchImpl = globalThis.fetch, pollMs = 10000, clock = Date.now,
  live = true, WebSocketImpl = globalThis.WebSocket, mask = (text) => text,
} = {}) {
  const origin = cleanMachineUrl(url);
  if (!origin) throw new Error('a computer needs a web address like https://name.tailnet.ts.net');
  const state = {
    environmentId: null, label: null, rows: [], projects: [], sequence: 0, version: 0,
    ok: false, error: 'not read yet', refreshedAt: null, expiresAt: null,
  };
  const listeners = new Set();
  let timer = null;
  let running = null;
  let socket = null;
  let liveUp = false;
  let liveTries = 0;
  let liveTimer = null;
  let debounceTimer = null;
  let closed = false;
  let lastRefreshAt = 0;

  async function getJson(path, headers = {}) {
    const answer = await fetchImpl(`${origin}${path}`, { headers, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
    if (!answer.ok) throw Object.assign(new Error(sayWhy(answer.status)), { status: answer.status });
    return answer.json();
  }

  async function refreshNow() {
    lastRefreshAt = clock();
    try {
      if (!state.environmentId) {
        const identity = await getJson(IDENTITY_PATH);
        if (identity?.orchestrationProtocolVersion !== 2 || typeof identity.environmentId !== 'string') throw new Error('this T3 Code is too old or too new for the board');
        state.environmentId = identity.environmentId;
        state.label = typeof identity.label === 'string' ? identity.label.slice(0, 80) : null;
      }
      const secret = typeof token === 'function' ? await token() : token;
      if (!secret) throw new Error('no access token saved for this computer');
      const headers = { authorization: `Bearer ${secret}`, 'x-t3-orchestration-protocol': '2', 'accept-encoding': 'gzip' };
      const shell = await getJson(LIST_PATH, headers);
      const rows = rowsFromShell(shell);
      const changed = shell.snapshotSequence !== state.sequence || !state.ok;
      state.rows = rows;
      state.projects = projectsFromShell(shell);
      state.sequence = shell.snapshotSequence ?? 0;
      state.refreshedAt = new Date(clock()).toISOString();
      if (state.expiresAt === null) {
        state.expiresAt = await getJson(SESSION_PATH, headers).then((session) => session?.expiresAt ?? null, () => null);
      }
      state.ok = true;
      state.error = null;
      if (changed) bump();
    } catch (error) {
      const why = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'no answer (is that computer awake and on Tailscale?)'
        : error?.status ? error.message
        : error?.cause?.code === 'ECONNREFUSED' || error?.cause?.code === 'ENOTFOUND' ? 'could not connect (is T3 Code\'s Tailscale HTTPS switched on there?)'
        : String(error?.message ?? 'could not be read').slice(0, 160);
      const wasOk = state.ok;
      state.ok = false;
      state.error = why;
      if (wasOk) bump();
    }
  }

  function bump() {
    state.version += 1;
    for (const listener of listeners) {
      try { listener(); } catch { /* one listener must not stop the others */ }
    }
  }

  async function authHeaders() {
    const secret = typeof token === 'function' ? await token() : token;
    if (!secret) throw new Error('no access token saved for this computer');
    return { authorization: `Bearer ${secret}`, 'x-t3-orchestration-protocol': '2', 'accept-encoding': 'gzip' };
  }

  /** One session's conversation, read now. Null when that computer does not know it. */
  async function detail(threadId) {
    const headers = await authHeaders();
    try {
      return detailFromProjection(await getJson(DETAIL_PATH(threadId), headers), { mask });
    } catch (error) {
      if (error?.status === 404) return null;
      throw error;
    }
  }

  // ----- live: T3 Code there tells us when its sessions change -----

  function scheduleLive() {
    if (closed || !live || typeof WebSocketImpl !== 'function') return;
    clearTimeout(liveTimer);
    const wait = liveTries === 0 ? 0 : RECONNECT_MS[Math.min(liveTries, RECONNECT_MS.length) - 1];
    liveTimer = setTimeout(connectLive, wait);
    liveTimer.unref?.();
  }

  async function connectLive() {
    if (closed) return;
    liveTries += 1;
    let ticket;
    try {
      const headers = await authHeaders();
      const answer = await fetchImpl(`${origin}${TICKET_PATH}`, { method: 'POST', headers, signal: AbortSignal.timeout(CALL_TIMEOUT_MS) });
      if (!answer.ok) throw new Error(sayWhy(answer.status));
      ticket = (await answer.json())?.ticket;
      if (typeof ticket !== 'string' || !ticket) throw new Error('no ticket');
    } catch {
      scheduleLive();
      return;
    }
    let first = true;
    const ws = new WebSocketImpl(`${origin.replace(/^http/, 'ws')}/ws?orchestrationProtocol=2&wsTicket=${encodeURIComponent(ticket)}`);
    socket = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ _tag: 'Request', id: '1', tag: 'orchestration.subscribeShell', payload: {}, headers: [] }));
    };
    ws.onmessage = (event) => {
      let message;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message?._tag === 'Exit') { ws.close(); return; }
      if (message?._tag !== 'Chunk') return;
      // The first chunk is the whole list as it is now; the list is fetched over HTTP instead.
      if (first) {
        first = false;
        liveUp = true;
        liveTries = 0;
        bump();
        return;
      }
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(refresh, LIVE_DEBOUNCE_MS);
      debounceTimer.unref?.();
    };
    ws.onclose = () => {
      if (socket !== ws) return;
      socket = null;
      const wasUp = liveUp;
      liveUp = false;
      if (wasUp) bump();
      scheduleLive();
    };
    ws.onerror = () => { try { ws.close(); } catch { /* closing anyway */ } };
  }

  // One read at a time; a slow computer never piles up requests. `fresh`: the answer must be read after this call
  // (a change was just made there), so a read already running is followed by one more, shared by every fresh ask.
  let followUp = null;
  function refresh({ fresh = false } = {}) {
    if (fresh && running) {
      followUp ??= running.then(() => undefined, () => undefined).then(() => { followUp = null; return refresh(); });
      return followUp;
    }
    running ??= refreshNow().finally(() => { running = null; });
    return running;
  }

  return {
    url: origin,
    get environmentId() { return state.environmentId; },
    get name() { return name || state.label || new URL(origin).hostname.split('.')[0]; },
    dataVersion: () => state.version,
    threadRows: () => state.rows,
    projects: () => state.projects,
    status: () => ({ ok: state.ok, error: state.error, refreshedAt: state.refreshedAt, expiresAt: state.expiresAt, live: liveUp }),
    refresh,
    detail,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (timer) return;
      refresh();
      // While the live subscription is up, the poll only runs once a minute as a safety net.
      timer = setInterval(() => { if (!liveUp || clock() - lastRefreshAt >= LIVE_POLL_MS) refresh(); }, pollMs);
      timer.unref?.();
      scheduleLive();
    },
    close() {
      closed = true;
      clearInterval(timer);
      clearTimeout(liveTimer);
      clearTimeout(debounceTimer);
      timer = null;
      try { socket?.close(); } catch { /* closing anyway */ }
      socket = null;
      listeners.clear();
    },
  };
}
