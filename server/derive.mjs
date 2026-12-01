// Pure rules: no I/O, and `now` is always passed in. See "Derived fields" in docs/ARCHITECTURE.md.
//
// deriveThread takes one row of t3db.threadRows():
//   id, projectId, title, createdAt, updatedAt, branch, worktreePath, model,
//   parentThreadId, rootThreadId, relationship ('fork' | null), forkedFromThreadId,
//   settledOverride, settledAt, snoozedUntil, pinnedAt, lastVisitedAt,
//   pullRequests [{ repository, number, url, source, title, state, isDraft, checksState,
//                   reviewDecision, mergeability, headBranch, syncedAt }],
//   runStatus, runRequestedAt, runStartedAt, runCompletedAt, runFailureClass   (the presented run)
//   liveRunStatus, liveRunRequestedAt                                          (newest run in flight)
//   oldestQueuedAt, runCount, pendingInputCount, pendingApprovalCount, pendingQuestion,
//   itemCount, lastItemAt, pendingBackgroundCount, subagentTotal, subagentLive,
//   lastUserText, lastUserAt, lastAssistantText, lastAssistantTail, lastAssistantAt

const MINUTE = 60_000;
const QUEUED_STUCK_MS = 60 * MINUTE;
const RUNNING_STUCK_MS = 60 * MINUTE;
const NO_PROGRESS_MS = 30 * MINUTE;
const PREVIEW_CHARS = 280;
const MAX_MENTIONS = 5;
const MASK = '••••';

const LIVE_RUN = new Set(['preparing', 'starting', 'running', 'waiting']);
const ENDED_OK = new Set(['completed', 'interrupted', 'cancelled', 'rolled_back']);

export function deriveThread(raw, { now, environmentId } = {}) {
  const nowMs = toMs(now) ?? Date.now();
  const status = deriveStatus(raw);
  const section = deriveSection(raw, nowMs);
  const settled = section === 'settled';
  const prs = normalisePrs(raw.pullRequests);
  const rollup = prRollup(prs);
  const stuck = settled ? null : deriveStuck(raw, status, nowMs);
  const needsMe = settled ? null : deriveNeedsMe(raw, status);
  return {
    id: raw.id,
    projectId: raw.projectId ?? null,
    title: raw.title ?? '',
    createdAt: raw.createdAt ?? null,
    updatedAt: raw.updatedAt ?? null,
    lastActivityAt: lastActivityAt(raw),
    status,
    section,
    lane: deriveLane({ section, needsMe, stuck, status, rollup }),
    unread: isUnread(raw, status),
    stuck,
    needsMe,
    pinned: Boolean(raw.pinnedAt),
    settledAt: raw.settledAt ?? null,
    snoozedUntil: raw.snoozedUntil ?? null,
    branch: raw.branch ?? null,
    worktreePath: raw.worktreePath ?? null,
    model: raw.model ?? null,
    parentThreadId: raw.parentThreadId ?? null,
    rootThreadId: raw.rootThreadId ?? raw.id,
    isFork: raw.relationship === 'fork',
    itemCount: raw.itemCount ?? 0,
    runCount: raw.runCount ?? 0,
    lastRun: raw.runStatus
      ? { status: raw.runStatus, requestedAt: raw.runRequestedAt ?? null, completedAt: raw.runCompletedAt ?? null }
      : null,
    subagents: { running: raw.subagentLive ?? 0, total: raw.subagentTotal ?? 0 },
    lastUserText: preview(raw.lastUserText),
    lastUserAt: raw.lastUserAt ?? null,
    lastAssistantText: preview(raw.lastAssistantText),
    lastAssistantAt: raw.lastAssistantAt ?? null,
    prs,
    prRollup: rollup,
    tickets: [],
    openUrl: `t3code://threads/${environmentId ?? ''}/${encodeURIComponent(raw.id)}`,
  };
}

// ---- status, section, unread ----

function deriveStatus(raw) {
  if (raw.pendingApprovalCount > 0) return 'approval';
  if (raw.pendingInputCount > 0) return 'input';
  if (LIVE_RUN.has(raw.liveRunStatus) || raw.runStatus === 'queued' || LIVE_RUN.has(raw.runStatus)) return 'working';
  if (!raw.runStatus) return 'idle';
  if (raw.runStatus === 'failed') return raw.runFailureClass === 'usage_limit' ? 'limited' : 'failed';
  if (raw.subagentLive > 0 || raw.pendingBackgroundCount > 0) return 'waiting';
  return 'ready';
}

function deriveSection(raw, nowMs) {
  const snoozedUntil = toMs(raw.snoozedUntil);
  if (snoozedUntil !== null && snoozedUntil > nowMs) return 'snoozed';
  if (raw.settledOverride === 'settled') return 'settled';
  if (raw.pinnedAt) return 'pinned';
  return 'active';
}

function isUnread(raw, status) {
  const visited = toMs(raw.lastVisitedAt);
  const completed = toMs(raw.runCompletedAt);
  return status === 'ready' && visited !== null && completed !== null && completed > visited;
}

function lastActivityAt(raw) {
  const candidates = [raw.lastUserAt, raw.runRequestedAt, raw.runStartedAt, raw.runCompletedAt, raw.liveRunRequestedAt];
  let best = null;
  for (const iso of candidates) {
    const ms = toMs(iso);
    if (ms !== null && (best === null || ms > best.ms)) best = { ms, iso };
  }
  return best?.iso ?? raw.updatedAt ?? null;
}

// ---- stuck ----

function deriveStuck(raw, status, nowMs) {
  const reason =
    noProgressReason(raw, status, nowMs) ??
    queuedReason(raw, nowMs) ??
    failedReason(status) ??
    (status === 'ready' && raw.runStatus === 'interrupted' ? 'interrupted' : null) ??
    unansweredReason(raw, status);
  return reason ? { reason } : null;
}

function noProgressReason(raw, status, nowMs) {
  if (status !== 'working' || !LIVE_RUN.has(raw.liveRunStatus ?? raw.runStatus)) return null;
  const requested = toMs(raw.liveRunRequestedAt ?? raw.runRequestedAt);
  if (requested === null || nowMs - requested <= RUNNING_STUCK_MS) return null;
  const lastProgress = Math.max(requested, toMs(raw.lastItemAt) ?? 0);
  if (nowMs - lastProgress <= NO_PROGRESS_MS) return null;
  return `running with no progress for ${duration(nowMs - lastProgress)}`;
}

// A queued run waiting behind a run that is in flight is not stuck: the no-progress rule watches that one.
function queuedReason(raw, nowMs) {
  if (LIVE_RUN.has(raw.liveRunStatus)) return null;
  const queued = toMs(raw.oldestQueuedAt);
  if (queued === null || nowMs - queued <= QUEUED_STUCK_MS) return null;
  return `queued for ${duration(nowMs - queued)}`;
}

function failedReason(status) {
  if (status === 'failed') return 'last run failed';
  if (status === 'limited') return 'stopped by the usage limit';
  return null;
}

function unansweredReason(raw, status) {
  if (status !== 'ready' && status !== 'idle') return null;
  const userAt = toMs(raw.lastUserAt);
  const requested = toMs(raw.runRequestedAt);
  if (userAt === null || requested === null || userAt <= requested) return null;
  const assistantAt = toMs(raw.lastAssistantAt);
  if (assistantAt !== null && assistantAt >= userAt) return null;
  return 'your last message got no answer';
}

// ---- needs me ----

function deriveNeedsMe(raw, status) {
  if (status === 'approval' || status === 'input') {
    const fallback = status === 'input' ? 'Waiting for your answer' : 'Waiting for your approval';
    return { reason: 'asked you a question', question: preview(raw.pendingQuestion) || fallback };
  }
  if (status !== 'ready') return null;
  const assistantAt = toMs(raw.lastAssistantAt);
  const userAt = toMs(raw.lastUserAt);
  if (assistantAt === null || (userAt !== null && userAt > assistantAt)) return null;
  const question = closingQuestion(raw.lastAssistantTail ?? raw.lastAssistantText);
  return question ? { reason: 'ended on a question', question: preview(question) } : null;
}

// The last non-empty line, when it ends in "?" (markdown emphasis, quotes and brackets after it are ignored).
function closingQuestion(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  const bare = last.replace(/[\s*_`~"'”’»)\]]+$/u, '');
  if (!/[?？]$/.test(bare)) return null;
  return last.replace(/^(?:[-*+>#]+|\d+[.)])\s+/, '').replace(/^[*_`~]+/, '').replace(/[*_`~]+$/, '').trim();
}

// ---- lane ----

function deriveLane({ section, needsMe, stuck, status, rollup }) {
  if (section === 'settled') return 'done';
  if (needsMe) return 'needs-me';
  if (stuck) return 'stuck';
  if (status === 'working' || status === 'waiting') return 'working';
  if (rollup && rollup.open > 0) return 'review';
  return 'idle';
}

// ---- pull requests ----

const PR_STATES = new Set(['open', 'merged', 'closed']);
const CHECKS = {
  passing: 'passing', passed: 'passing', success: 'passing', successful: 'passing',
  failing: 'failing', failed: 'failing', failure: 'failing', error: 'failing',
  timed_out: 'failing', action_required: 'failing', startup_failure: 'failing',
  pending: 'pending', expected: 'pending', queued: 'pending', in_progress: 'pending', waiting: 'pending',
};
const REVIEWS = { approved: 'approved', changes_requested: 'changes_requested', review_required: 'review_required' };
const MERGEABLE = { mergeable: 'mergeable', clean: 'mergeable', conflicting: 'conflicting', dirty: 'conflicting' };

// Accepts T3's spellings ("review-required", isDraft 0/1) and GitHub's ("REVIEW_REQUIRED", "SUCCESS").
function enumKey(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
}

export function normalisePr(link) {
  const state = enumKey(link.state);
  return {
    repo: link.repository ?? link.repo ?? null,
    number: link.number ?? null,
    url: link.url ?? null,
    title: link.title ?? null,
    state: PR_STATES.has(state) ? state : 'open',
    isDraft: link.isDraft === true || link.isDraft === 1,
    checks: CHECKS[enumKey(link.checksState ?? link.checks)] ?? null,
    review: REVIEWS[enumKey(link.reviewDecision ?? link.review)] ?? null,
    mergeable: MERGEABLE[enumKey(link.mergeability ?? link.mergeable)] ?? null,
    headBranch: link.headBranch ?? null,
    live: false,
    syncedAt: link.syncedAt ?? null,
  };
}

function normalisePrs(links) {
  if (!Array.isArray(links)) return [];
  const seen = new Set();
  const prs = [];
  for (const link of links) {
    if (!link || link.source === 'stack-dismissed') continue;
    const pr = normalisePr(link);
    const key = pr.url ?? `${pr.repo}#${pr.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    prs.push(pr);
  }
  return prs;
}

const TONE_RANK = ['draft', 'approved', 'review', 'changes', 'failing'];

function prTone(pr) {
  if (pr.checks === 'failing' || pr.mergeable === 'conflicting') return 'failing';
  if (pr.review === 'changes_requested') return 'changes';
  if (pr.isDraft) return 'draft';
  if (pr.review === 'approved') return 'approved';
  return 'review';
}

export function prRollup(prs) {
  const list = (Array.isArray(prs) ? prs : []).filter((pr) => pr && pr.source !== 'stack-dismissed');
  if (list.length === 0) return null;
  const open = list.filter((pr) => pr.state === 'open');
  const merged = list.filter((pr) => pr.state === 'merged').length;
  const closed = list.length - open.length - merged;
  let tone = merged === list.length ? 'merged' : 'closed';
  if (open.length > 0) {
    tone = open.map(prTone).reduce((worst, next) => (TONE_RANK.indexOf(next) > TONE_RANK.indexOf(worst) ? next : worst));
  }
  return { open: open.length, merged, closed, tone };
}

// ---- tickets ----

const LINEAR_URL = /linear\.app\/[A-Za-z0-9_-]+\/issue\/([A-Za-z0-9]+-[0-9]+)/gi;

export function buildTicketRegex(teamKeys) {
  const keys = [...new Set((Array.isArray(teamKeys) ? teamKeys : []).filter((key) => typeof key === 'string' && key.trim() !== ''))]
    .map((key) => key.trim().toUpperCase())
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (keys.length === 0) return { strict: /(?!)/g, branch: /(?!)/g };
  const source = `(?<![A-Za-z0-9])(${keys.join('|')})-([1-9][0-9]{0,5})(?![A-Za-z0-9])`;
  return { strict: new RegExp(source, 'g'), branch: new RegExp(source, 'gi') };
}

function idsIn(text, regex) {
  if (typeof text !== 'string' || text === '') return [];
  return Array.from(text.matchAll(regex), (match) => `${match[1].toUpperCase()}-${match[2]}`);
}

function linearUrlIds(text, regex) {
  const ids = [];
  for (const match of text.matchAll(LINEAR_URL)) ids.push(...idsIn(match[1], regex.branch));
  return ids;
}

function rankMentions(messages, regex) {
  const mentions = new Map();
  let order = 0;
  const note = (id, urlScore) => {
    const entry = mentions.get(id) ?? { id, urlScore: 0, count: 0, order: order++ };
    entry.urlScore = Math.max(entry.urlScore, urlScore);
    entry.count += 1;
    mentions.set(id, entry);
  };
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = typeof message === 'string' ? message : message?.text;
    if (typeof text !== 'string' || text === '') continue;
    const urlScore = message?.role === 'user' ? 2 : 1;
    for (const id of linearUrlIds(text, regex)) note(id, urlScore);
    for (const id of idsIn(text, regex.strict)) note(id, 0);
  }
  return [...mentions.values()].sort((a, b) => b.urlScore - a.urlScore || b.count - a.count || a.order - b.order);
}

export function extractTicketIds({ title, prs, messages } = {}, regex = buildTicketRegex([])) {
  const found = new Map();
  const add = (id, source) => {
    if (!found.has(id)) found.set(id, source);
  };
  const list = Array.isArray(prs) ? prs : [];
  for (const pr of list) for (const id of idsIn(pr?.headBranch, regex.branch)) add(id, 'pr');
  for (const pr of list) for (const id of idsIn(pr?.title, regex.strict)) add(id, 'pr');
  for (const id of idsIn(title, regex.strict)) add(id, 'title');
  let mentioned = 0;
  for (const mention of rankMentions(messages, regex)) {
    if (mentioned >= MAX_MENTIONS) break;
    if (found.has(mention.id)) continue;
    add(mention.id, 'mention');
    mentioned += 1;
  }
  return [...found].map(([id, source]) => ({ id, source }));
}

// ---- time ----

function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

// Floored, like T3's own sidebar label: 59m, 23h, 2d.
function duration(ms) {
  const minutes = Math.floor(Math.max(0, ms) / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

export function timeLabel(iso, now) {
  const then = toMs(iso);
  if (then === null) return '';
  const elapsed = Math.max(0, (toMs(now) ?? Date.now()) - then);
  return elapsed < MINUTE ? 'now' : duration(elapsed);
}

// ---- text ----

function preview(text) {
  if (typeof text !== 'string' || text === '') return null;
  const masked = maskSecrets(text).trim();
  if (masked.length <= PREVIEW_CHARS) return masked;
  let end = PREVIEW_CHARS - 1;
  const last = masked.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${masked.slice(0, end)}…`;
}

// ---- secrets ----

const NOT_AFTER_WORD = '(?<![A-Za-z0-9])';
const TOKEN_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,
  /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g,
  new RegExp(`${NOT_AFTER_WORD}sk-[A-Za-z0-9_-]{12,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}[spr]k_(?:live|test)_[A-Za-z0-9]{8,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}sk_[A-Za-z0-9]{20,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}gh[pousr]_[A-Za-z0-9]{16,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}github_pat_[A-Za-z0-9_]{16,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}xox[baprs]-[A-Za-z0-9-]{8,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}xapp-[A-Za-z0-9-]{8,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}A[KS]IA[0-9A-Z]{16}(?![A-Za-z0-9])`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}lin_(?:api|oauth)_[A-Za-z0-9]{12,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}glpat-[A-Za-z0-9_-]{16,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}npm_[A-Za-z0-9]{20,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}hf_[A-Za-z0-9]{20,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}whsec_[A-Za-z0-9]{16,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}AIza[A-Za-z0-9_-]{30,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}`, 'g'),
  new RegExp(`${NOT_AFTER_WORD}[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])`, 'g'),
];

const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):([^\s@/]+)@/gi;
const WEBHOOK_URL = /(https:\/\/(?:hooks\.slack\.com\/services|discord(?:app)?\.com\/api\/webhooks)\/)[^\s"'`<>)]+/gi;
const AUTH_SCHEME = /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/=-]{8,})/g;

const KEYWORDS = 'pass(?:word|wd|phrase)|pwd|secret|token|api[_-]?key|пароль|токен|секрет';
const ASSIGNMENT = new RegExp(
  `(${KEYWORDS})([A-Za-z0-9_-]*)(["'\`*_]{0,3}\\s*[:=]\\s*[*_]{0,2}\\s*)(?:"([^"\\n]*)"|'([^'\\n]*)'|\`([^\`\\n]*)\`|([^\\s"'\`,;&]+))`,
  'gi',
);
const NEAR_KEYWORD = new RegExp(`(?:${KEYWORDS}|api key|bearer)(?:\\s+(?:is|was))?[\\s:=("'\`/-]{0,4}$`, 'i');

const NOT_A_SECRET_VALUE =
  /^(?:null|undefined|none|nil|true|false|yes|no|await|new|required|optional|string|redacted|\*+|x+|•+|\.{3}|…)$/i;
const REFERENCE_VALUE = /^(?:\$|<|\{|\[|process\.env|import\.meta|os\.environ|env\.|ENV\[)/;
const DOTTED_NAME = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/;
const PLAIN_NUMBER = /^[0-9][0-9.,_]*[A-Za-z%]{0,2}$/;
const PLAIN_WORDS = /^[a-zа-яё]+(?:[_.-][a-zа-яё]+)*[.,!?]?$/;

const URL_OR_RUN = /(https?:\/\/[^\s<>"'`]+)|([A-Za-z0-9_\-+/=]{32,})/g;
const LONG_RUN = /[A-Za-z0-9_\-+/=]{32,}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GIT_SHA = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SHA256_LABEL = /sha-?256[:=]\s*$/i;

export function maskSecrets(text) {
  if (typeof text !== 'string') return '';
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, MASK);
  out = out.replace(URL_PASSWORD, `$1:${MASK}@`);
  out = out.replace(WEBHOOK_URL, `$1${MASK}`);
  out = out.replace(AUTH_SCHEME, (match, scheme, gap, value) => (looksLikeCredential(value) ? `${scheme}${gap}${MASK}` : match));
  out = out.replace(ASSIGNMENT, maskAssignment);
  return out.replace(URL_OR_RUN, (match, url, run, offset, whole) => (url ? maskUrl(url) : maskRun(run, whole.slice(Math.max(0, offset - 24), offset))));
}

function looksLikeCredential(value) {
  if (/[0-9]/.test(value)) return true;
  return value.length >= 16 && /[a-z]/.test(value) && /[A-Z]/.test(value);
}

// "tokenizer = x" and "tokens: 12" are not assignments of a secret; "access_token = x" and "apiKey: x" are.
function maskAssignment(match, keyword, suffix, separator, doubleQuoted, singleQuoted, backQuoted, bare) {
  if (suffix !== '' && !/^[_\-A-Z]/.test(suffix)) return match;
  const value = doubleQuoted ?? singleQuoted ?? backQuoted ?? bare ?? '';
  if (value.length < 4 || NOT_A_SECRET_VALUE.test(value) || REFERENCE_VALUE.test(value)) return match;
  if (value.includes('(') || DOTTED_NAME.test(value)) return match;
  // A password can be a number or a plain word. A token or a key is not: "max_tokens: 4096", "api_key:create".
  const isPassword = /^(?:pass|pwd|пароль)/i.test(keyword);
  if (!isPassword && (PLAIN_NUMBER.test(value) || (value.length <= 24 && PLAIN_WORDS.test(value)))) return match;
  return match.slice(0, match.length - value.length - (bare === undefined ? 1 : 0)) + MASK + (bare === undefined ? match.slice(-1) : '');
}

// Scheme, host and path are left alone; only the query string and fragment are checked for long tokens.
function maskUrl(url) {
  const split = url.search(/[?#]/);
  if (split === -1) return url;
  return url.slice(0, split) + url.slice(split).replace(LONG_RUN, (run) => maskRun(run, ''));
}

function maskRun(run, before) {
  if (!/[A-Za-z]/.test(run) || !/[0-9]/.test(run)) return run;
  if (UUID.test(run) || GIT_SHA.test(run)) return NEAR_KEYWORD.test(before) ? MASK : run;
  if (SHA256.test(run) && SHA256_LABEL.test(before)) return run;
  return run.split(/[/_\-+=]+/).every(isWordLike) ? run : MASK;
}

// Paths, branch names and identifiers are made of words, short ids and numbers. Tokens are not.
function isWordLike(segment) {
  if (segment === '' || /^[0-9]+$/.test(segment)) return segment.length <= 20;
  if (/^[A-Za-z]+$/.test(segment)) return lettersReadAsWords(segment);
  if (segment.length <= 12 || GIT_SHA.test(segment)) return true;
  const parts = /^([A-Za-z]*)([0-9]{1,4})([A-Za-z]*)$/.exec(segment);
  return parts !== null && lettersReadAsWords(parts[1]) && lettersReadAsWords(parts[3]);
}

function lettersReadAsWords(letters) {
  if (letters.length <= 12) return true;
  const upper = letters.replace(/[^A-Z]/g, '').length;
  return upper === letters.length || upper <= letters.length * 0.4;
}
