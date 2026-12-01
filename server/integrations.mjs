// Linear tickets (linear CLI) and live pull request state (gh CLI).
// Read-only by construction: the only commands ever built here are
//   linear team list --json --no-input
//   linear api --no-input            (a GraphQL query on stdin)
//   gh api graphql -f query=...
// Results live in $home/cache/{linear,github}.json so the page has them right after a restart.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REFRESH_EVERY = 5 * MINUTE;
const BACKOFF = [2 * MINUTE, 5 * MINUTE, 15 * MINUTE];
const CLI_TIMEOUT = 20_000;
// The linear CLI exits 4 when it has no usable login and 5 when Linear cannot be reached.
const LINEAR_LOGGED_OUT = 4;
const LINEAR_UNAVAILABLE = 5;
// New ids start a refresh early, but never more often than this: a guard against a refresh loop.
const NEW_WORK_GAP = 5_000;
const WAKE_DELAY = 25;
const MAX_OUTPUT = 16 * 1024 * 1024;

const ISSUES_PER_ALIAS = 150;
const MINE_LIMIT = 50;
const ALIASES_PER_DOCUMENT = 8;
const LOOKUPS_PER_DOCUMENT = 50;
const LOOKUP_CALLS_PER_CYCLE = 30;
const PRS_PER_CALL = 40;

// Both patterns also keep anything odd out of the GraphQL text we build.
const TICKET_ID = /^([A-Z][A-Z0-9]{0,9})-([1-9][0-9]{0,5})$/;
const TEAM_KEY = /^[A-Z][A-Z0-9]{0,9}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/;

const ISSUE_FIELDS = 'fragment F on Issue { identifier title url updatedAt state { name type } assignee { name displayName } }';
const PR_FIELDS =
  'fragment F on PullRequest { number title state isDraft headRefName reviewDecision mergeable ' +
  'commits(last: 1) { nodes { commit { statusCheckRollup { state } } } } }';
// Open pull requests also bring their latest comments: CI bots post preview links there.
const PR_FIELDS_WITH_COMMENTS =
  'fragment G on PullRequest { ...F comments(last: 30) { nodes { author { login __typename } body } } }';

const MAX_PREVIEWS = 4;
// Hosts a preview deployment usually lives on, besides any host with "preview" in its name.
const PREVIEW_HOSTS = /(^|\.)(vercel\.app|netlify\.app|pages\.dev|onrender\.com|fly\.dev|web\.app|firebaseapp\.com|herokuapp\.com|up\.railway\.app|surge\.sh|ngrok\.app|ngrok-free\.app)$/;
// Links a bot comment carries that are never the preview itself.
const NOT_A_PREVIEW = /(^|\.)(github\.com|githubusercontent\.com|slack\.com|linear\.app|vercel\.com|netlify\.com|atlassian\.net|sentry\.io|codecov\.io|sonarcloud\.io|notion\.so|google\.com|signoz\.cloud|grafana\.net|datadoghq\.com|newrelic\.com|honeycomb\.io|logrocket\.com)$/;

/**
 * Preview links a CI bot posted on a pull request: `[{ url, host, kind }]`, newest comment first.
 * Only comments written by bots count (a person's comment could point anywhere). A link is taken when
 * its host looks like a preview deployment, or when the comment itself is about a preview.
 * `kind` is "api" for a host with an "api" label, else "app".
 */
// A backend rather than a page: an "api" label in the name, or a domain that is all about an API.
function isApiHost(host) {
  return /(^|[.-])api([.-]|$)/.test(host) || /api[a-z0-9-]*\.[a-z]+$/.test(host);
}

export function extractPreviews(comments) {
  const found = [];
  const seen = new Set();
  const list = Array.isArray(comments) ? comments : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const comment = list[index];
    if (comment?.author?.__typename !== 'Bot' || typeof comment.body !== 'string') continue;
    const aboutPreview = /preview/i.test(comment.body.slice(0, 4000));
    for (const raw of comment.body.match(/https:\/\/[^\s<>"'`\])|]+/g) ?? []) {
      let url;
      try { url = new URL(raw.replace(/[.,;:!?*_]+$/, '')); } catch { continue; }
      const host = url.hostname.toLowerCase();
      if (url.username || url.password || !host.includes('.') || NOT_A_PREVIEW.test(host)) continue;
      const looksLikeOne = PREVIEW_HOSTS.test(host) || host.includes('preview');
      if (!looksLikeOne && !aboutPreview) continue;
      // The site itself, not a deep link into a build log or an asset.
      if (!looksLikeOne && /\.(png|jpe?g|gif|svg|zip|log|txt)$/i.test(url.pathname)) continue;
      const clean = `${url.origin}${url.pathname === '/' ? '' : url.pathname}`.slice(0, 300);
      if (seen.has(clean)) continue;
      seen.add(clean);
      found.push({ url: clean, host, kind: isApiHost(host) ? 'api' : 'app' });
    }
    // The newest bot comment that has previews is the current one; older ones name dead deployments.
    if (found.length > 0) break;
  }
  // The thing to look at first, services after it.
  return [...found.filter((item) => item.kind === 'app'), ...found.filter((item) => item.kind === 'api')].slice(0, MAX_PREVIEWS);
}

const PR_STATE = { OPEN: 'open', MERGED: 'merged', CLOSED: 'closed' };
const PR_REVIEW = { APPROVED: 'approved', CHANGES_REQUESTED: 'changes_requested', REVIEW_REQUIRED: 'review_required' };
const PR_MERGEABLE = { MERGEABLE: 'mergeable', CONFLICTING: 'conflicting' };
const PR_CHECKS = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'pending', EXPECTED: 'pending' };

const SECRET = /\b(lin_(api|oauth)_\w+|gh[pousr]_\w+|github_pat_\w+)|\bBearer\s+\S+/gi;

export function createIntegrations({ home = defaultHome(), disabled = false, run = runCli, now = Date.now } = {}) {
  return disabled ? offIntegrations() : liveIntegrations({ home, run, now });
}

// ---------- running a CLI ----------

// Resolves { code, stdout, stderr }. Rejects with error.code 'ENOENT' (no such program),
// 'ETIMEDOUT' or 'EOUTPUT' (runaway output). Never goes through a shell.
export function runCli(cmd, args, { input, timeoutMs = CLI_TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let size = 0;
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(value);
    };
    const abort = (code, message) => {
      child.kill('SIGKILL');
      finish(reject, Object.assign(new Error(message), { code }));
    };
    const timer = setTimeout(() => abort('ETIMEDOUT', `${cmd} timed out`), timeoutMs);
    child.on('error', (error) => finish(reject, error));
    child.stdout.on('data', (part) => {
      size += part.length;
      if (size > MAX_OUTPUT) abort('EOUTPUT', `${cmd} printed too much`);
      else out.push(part);
    });
    child.stderr.on('data', (part) => {
      if (err.length < 16) err.push(part);
    });
    child.on('close', (code) => finish(resolve, { code, stdout: text(out), stderr: text(err) }));
    // The CLI may exit before it reads stdin; that is not an error for us.
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

// A LaunchAgent starts with a bare PATH, so add the places Homebrew installs to.
function cliEnv() {
  const path = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':');
  return { ...process.env, PATH: path, NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
}

function text(parts) {
  return Buffer.concat(parts).toString('utf8');
}

// stderr can echo a token: keep one line, cut it short, blank anything token-shaped.
function firstLine(value) {
  const line = String(value ?? '').split('\n').find((candidate) => candidate.trim()) ?? '';
  return line.trim().replace(/^(gh|linear|error):\s*/i, '').replace(SECRET, '••••').slice(0, 200);
}

function failureText(tool, detail, code) {
  return `${tool} failed: ${firstLine(detail) || `exit code ${code}`}`;
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

// ---------- Linear: documents and answers ----------

function normalId(value) {
  const id = String(value ?? '').trim().toUpperCase();
  return TICKET_ID.test(id) ? id : null;
}

function numbersByTeam(ids) {
  const teams = new Map();
  for (const id of ids) {
    const [, key, number] = TICKET_ID.exec(id);
    if (!teams.has(key)) teams.set(key, []);
    teams.get(key).push(Number(number));
  }
  return teams;
}

// One alias per team and per 150 numbers. A filter on team + number is the only shape used:
// Linear ignores an `or` filter and answers with the whole workspace.
function batchDocuments(ids) {
  const parts = [];
  for (const [key, numbers] of numbersByTeam(ids)) {
    numbers.sort((a, b) => a - b);
    chunk(numbers, ISSUES_PER_ALIAS).forEach((slice, index) => {
      parts.push(
        `${key.toLowerCase()}_${index}: issues(filter: {team: {key: {eq: "${key}"}}, number: {in: [${slice.join(', ')}]}}, ` +
          `first: ${ISSUES_PER_ALIAS}, includeArchived: true) { nodes { ...F } }`,
      );
    });
  }
  return chunk(parts, ALIASES_PER_DOCUMENT).map((group) => `query {\n${group.join('\n')}\n}\n${ISSUE_FIELDS}`);
}

function lookupDocument(ids) {
  const parts = ids.map((id, index) => `i${index}: issue(id: "${id}") { ...F }`);
  return `query {\n${parts.join('\n')}\n}\n${ISSUE_FIELDS}`;
}

function toTicket(node) {
  if (!node || !normalId(node.identifier)) return null;
  return {
    id: node.identifier,
    title: String(node.title ?? ''),
    url: node.url ?? null,
    stateName: node.state?.name ?? null,
    stateType: node.state?.type ?? null,
    assignee: node.assignee?.name || node.assignee?.displayName || null,
    updatedAt: node.updatedAt ?? null,
  };
}

function isNotFound(error) {
  return /not found/i.test(String(error?.message ?? ''));
}

function linearLoggedOut(result) {
  return result.code === LINEAR_LOGGED_OUT || /not logged in|auth login|no usable api key|unauthori[sz]ed/i.test(result.stderr ?? '');
}

// ---------- GitHub: documents and answers ----------

function prKey(repo, number) {
  return `${String(repo).toLowerCase()}#${Number(number)}`;
}

function validPr(pr) {
  const onGithub = !pr?.host || pr.host === 'github.com';
  return onGithub && REPO.test(String(pr?.repo ?? '')) && Number.isInteger(Number(pr.number)) && Number(pr.number) > 0;
}

// One repository alias per repo, one pullRequest alias per number.
function prDocument(prs) {
  const groups = [];
  const open = new Set(prs.filter((pr) => pr.open).map((pr) => `${pr.repo.toLowerCase()}#${pr.number}`));
  for (const pr of prs) {
    let group = groups.find((candidate) => candidate.repo.toLowerCase() === pr.repo.toLowerCase());
    if (!group) groups.push((group = { alias: `r${groups.length}`, repo: pr.repo, numbers: [] }));
    group.numbers.push(pr.number);
  }
  const lines = groups.map(({ alias, repo, numbers }) => {
    const [owner, name] = repo.split('/');
    const pulls = numbers.map((number) => `p${number}: pullRequest(number: ${number}) { ...${open.has(`${repo.toLowerCase()}#${number}`) ? 'G' : 'F'} }`).join(' ');
    return `${alias}: repository(owner: "${owner}", name: "${name}") { ${pulls} }`;
  });
  return { groups, document: `query {\n${lines.join('\n')}\n}\n${PR_FIELDS}${open.size > 0 ? `\n${PR_FIELDS_WITH_COMMENTS}` : ''}` };
}

function toLivePr(node, previous, fetchedAt) {
  const state = PR_STATE[node?.state];
  if (!state) return null;
  // GitHub answers UNKNOWN while it recomputes; keep what we knew for an open PR.
  const stale = state === 'open' ? (previous?.mergeable ?? null) : null;
  return {
    state,
    isDraft: Boolean(node.isDraft),
    review: PR_REVIEW[node.reviewDecision] ?? null,
    mergeable: PR_MERGEABLE[node.mergeable] ?? stale,
    checks: PR_CHECKS[node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state] ?? null,
    title: node.title ?? null,
    headBranch: node.headRefName ?? null,
    // Comments are asked for open pull requests only; a merged one has no preview worth a click.
    previews: state === 'open' ? (node.comments ? extractPreviews(node.comments.nodes) : (previous?.previews ?? [])) : [],
    fetchedAt,
  };
}

function saysNotFound(errors, path) {
  return errors.some(
    (error) =>
      error?.type === 'NOT_FOUND' &&
      Array.isArray(error.path) &&
      error.path.length <= path.length &&
      error.path.every((step, index) => step === path[index]),
  );
}

function githubLoggedOut(result) {
  return result.code === 4 || /gh auth login|not logged in|bad credentials|http 401/i.test(result.stderr ?? '');
}

// ---------- cache files ----------

function defaultHome() {
  return process.env.T3_BOARD_HOME || join(homedir(), '.t3-board');
}

function readCache(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return isRecord(data) ? data : {};
  } catch {
    return {};
  }
}

function writeCache(file, data) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  renameSync(temp, file);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function recordOf(value, keep) {
  const out = {};
  if (!isRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) if (keep(entry)) out[key] = entry;
  return out;
}

function loadLinear(file) {
  const data = readCache(file);
  return {
    refreshedAt: typeof data.refreshedAt === 'string' ? data.refreshedAt : null,
    teamKeys: Array.isArray(data.teamKeys) ? data.teamKeys.filter((key) => TEAM_KEY.test(String(key))) : [],
    teamKeysAt: Number(data.teamKeysAt) || 0,
    tickets: recordOf(data.tickets, (ticket) => isRecord(ticket) && typeof ticket.id === 'string'),
    unknown: recordOf(data.unknown, (at) => Number.isFinite(at)),
    // My open tickets (assigned to the Linear login, not done or canceled), newest change first.
    mine: Array.isArray(data.mine) ? data.mine.filter((id) => typeof id === 'string' && TICKET_ID.test(id)) : [],
  };
}

function loadGithub(file) {
  const data = readCache(file);
  return {
    refreshedAt: typeof data.refreshedAt === 'string' ? data.refreshedAt : null,
    prs: recordOf(data.prs, (pr) => isRecord(pr) && typeof pr.state === 'string'),
    missing: recordOf(data.missing, (at) => Number.isFinite(at)),
  };
}

// ---------- small helpers ----------

function chunk(list, size) {
  const out = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
}

function unique(list) {
  return [...new Set(list)];
}

function newSchedule(refreshedAt) {
  const seen = refreshedAt ? Date.parse(refreshedAt) : NaN;
  return {
    ok: Boolean(refreshedAt),
    error: null,
    refreshedAt,
    lastRunAt: Number.isFinite(seen) ? seen : null,
    failures: 0,
    retryAt: 0,
  };
}

// ---------- switched off ----------

function offIntegrations() {
  const off = () => ({ ok: false, refreshedAt: null, error: 'off' });
  return {
    teamKeys: () => [],
    tickets: () => new Map(),
    myTickets: () => [],
    livePr: () => undefined,
    track: () => {},
    refresh: () => Promise.resolve(),
    status: () => ({ linear: off(), github: off() }),
    onChange: () => () => {},
    close: () => {},
  };
}

// ---------- the real thing ----------

function liveIntegrations({ home, run, now }) {
  const cacheDir = join(home, 'cache');
  const files = { linear: join(cacheDir, 'linear.json'), github: join(cacheDir, 'github.json') };
  const linear = loadLinear(files.linear);
  const github = loadGithub(files.github);
  const schedule = { linear: newSchedule(linear.refreshedAt), github: newSchedule(github.refreshedAt) };
  const listeners = new Set();

  let trackedTickets = [];
  let mineWanted = false;
  const askedTickets = new Set(); // asked through tickets() and not answered by Linear yet
  let trackedPrs = new Map(); // key -> { repo, number, open }
  let newTickets = false;
  let newPrs = false;

  let running = null;
  let runningForced = false;
  let forceAgain = false;
  let wakeTimer = null;
  let closed = false;

  // ----- shared -----

  async function call(tool, args, input) {
    try {
      return await run(tool, args, { input, timeoutMs: CLI_TIMEOUT });
    } catch (error) {
      if (error?.code === 'ENOENT') return { failure: `${tool} CLI not found` };
      if (error?.code === 'ETIMEDOUT') return { failure: `${tool} timed out after ${CLI_TIMEOUT / 1000} s` };
      return { failure: failureText(tool, error?.message, error?.code) };
    }
  }

  function dueIn(name, hasNew) {
    const plan = schedule[name];
    if (plan.failures > 0) return plan.retryAt - now();
    if (plan.lastRunAt === null) return 0;
    return plan.lastRunAt + (hasNew ? NEW_WORK_GAP : REFRESH_EVERY) - now();
  }

  function fingerprint(name) {
    const { ok, error } = schedule[name];
    if (name === 'linear') return JSON.stringify([ok, error, linear.teamKeys, linear.tickets, linear.mine]);
    const prs = Object.entries(github.prs).map(([key, pr]) => [key, { ...pr, fetchedAt: null }]);
    return JSON.stringify([ok, error, prs]);
  }

  function save(name) {
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      writeCache(files[name], { version: 1, ...(name === 'linear' ? linear : github) });
    } catch {
      // A cache we cannot write only costs a refetch after the next restart.
    }
  }

  function emit(name) {
    for (const listener of listeners) {
      try {
        listener(name);
      } catch {
        // A listener's bug must not stop a refresh.
      }
    }
  }

  function settle(name, failure) {
    const plan = schedule[name];
    if (failure) {
      plan.failures += 1;
      plan.retryAt = now() + BACKOFF[Math.min(plan.failures, BACKOFF.length) - 1];
      plan.ok = false;
      plan.error = failure;
      return;
    }
    plan.failures = 0;
    plan.retryAt = 0;
    plan.ok = true;
    plan.error = null;
    plan.refreshedAt = new Date(now()).toISOString();
    (name === 'linear' ? linear : github).refreshedAt = plan.refreshedAt;
  }

  async function runCycle(name, cycle, force, hasNew) {
    if (!force && dueIn(name, hasNew) > 0) return;
    const before = fingerprint(name);
    schedule[name].lastRunAt = now();
    let failure;
    try {
      failure = await cycle();
    } catch (error) {
      failure = failureText(name, error?.message, 'internal');
    }
    settle(name, failure);
    save(name);
    if (fingerprint(name) !== before) emit(name);
  }

  // ----- Linear -----

  function teamKeysStale() {
    return !linear.teamKeysAt || now() - linear.teamKeysAt >= DAY;
  }

  function isUnknown(id) {
    const at = linear.unknown[id];
    return at !== undefined && now() - at < DAY;
  }

  // A moved ticket is cached under the id we asked for; its current identifier is what the batch must ask.
  function currentId(id) {
    return linear.tickets[id]?.id ?? id;
  }

  function wantedTickets() {
    return unique([...trackedTickets, ...askedTickets]).filter((id) => !isUnknown(id));
  }

  function linearHasNew() {
    return teamKeysStale() || newTickets || askedTickets.size > 0;
  }

  function storeTicket(askedId, ticket) {
    linear.tickets[askedId] = ticket;
    linear.tickets[ticket.id] = ticket;
    delete linear.unknown[askedId];
  }

  // { data } when Linear answered, { rejected } when it answered with errors (an unknown id does that),
  // { failure } when the CLI, the login or the network is the problem.
  async function linearQuery(document) {
    const result = await call('linear', ['api', '--no-input'], document);
    if (result.failure) return result;
    if (linearLoggedOut(result)) return { failure: 'linear is not logged in' };
    const json = parseJson(result.stdout);
    if (isRecord(json?.data)) return { data: json.data };
    const errors = Array.isArray(json?.errors) ? json.errors : [];
    if (errors.length === 0 || result.code === LINEAR_UNAVAILABLE) return { failure: failureText('linear', result.stderr, result.code) };
    return {
      rejected: true,
      notFound: errors.every(isNotFound),
      alias: errors[0].path?.[0] ?? null,
      message: errors[0].message,
    };
  }

  async function fetchTeamKeys() {
    const result = await call('linear', ['team', 'list', '--json', '--no-input']);
    if (result.failure) return result.failure;
    if (linearLoggedOut(result)) return 'linear is not logged in';
    if (result.code !== 0) return failureText('linear', result.stderr, result.code);
    const teams = parseJson(result.stdout);
    if (!Array.isArray(teams)) return 'linear failed: the team list could not be read';
    linear.teamKeys = unique(teams.map((team) => String(team?.key ?? '')).filter((key) => TEAM_KEY.test(key)));
    linear.teamKeysAt = now();
    return null;
  }

  async function fetchBatch(asked) {
    const found = new Map();
    for (const document of batchDocuments(unique(asked.map(currentId)))) {
      const result = await linearQuery(document);
      if (!result.data) return result.failure ?? failureText('linear', result.message, 1);
      for (const group of Object.values(result.data)) {
        for (const node of group?.nodes ?? []) {
          const ticket = toTicket(node);
          if (ticket) found.set(ticket.id, ticket);
        }
      }
    }
    for (const id of asked) if (found.has(currentId(id))) storeTicket(id, found.get(currentId(id)));
    return { found };
  }

  function forgetTicket(id) {
    delete linear.tickets[id];
    linear.unknown[id] = now();
  }

  function storeLookup(ids, data) {
    ids.forEach((id, index) => {
      const ticket = toTicket(data[`i${index}`]);
      if (ticket) storeTicket(id, ticket);
      else forgetTicket(id);
    });
  }

  // Only "not found" drops a ticket we already show; any other rejection keeps the cached copy.
  function giveUpOn(id, notFound) {
    if (notFound || !linear.tickets[id]) forgetTicket(id);
  }

  // issue(id:) follows moved tickets, but one unknown id nulls the whole answer.
  // Linear names the first unknown alias; when it does not, split the group in halves.
  function splitRejected(ids, { alias, notFound }) {
    if (ids.length === 1) {
      giveUpOn(ids[0], notFound);
      return [];
    }
    const named = /^i\d+$/.test(String(alias)) ? Number(String(alias).slice(1)) : -1;
    if (named >= 0 && named < ids.length) {
      giveUpOn(ids[named], notFound);
      return [ids.filter((_, index) => index !== named)];
    }
    const half = Math.ceil(ids.length / 2);
    return [ids.slice(0, half), ids.slice(half)];
  }

  async function lookupMisses(misses) {
    const queue = chunk(misses, LOOKUPS_PER_DOCUMENT);
    for (let calls = 0; queue.length > 0 && calls < LOOKUP_CALLS_PER_CYCLE; calls += 1) {
      const ids = queue.shift();
      const result = await linearQuery(lookupDocument(ids));
      if (result.failure) return result.failure;
      if (result.data) storeLookup(ids, result.data);
      else queue.unshift(...splitRejected(ids, result));
    }
    return null;
  }

  function dropExpiredUnknown() {
    for (const id of Object.keys(linear.unknown)) if (!isUnknown(id)) delete linear.unknown[id];
  }

  // The tickets assigned to me that are still open: the pool for the Today stack.
  async function fetchMine() {
    const document = `query {\nviewer { assignedIssues(filter: {state: {type: {nin: ["completed", "canceled"]}}}, first: ${MINE_LIMIT}, orderBy: updatedAt) { nodes { ...F } } }\n}\n${ISSUE_FIELDS}`;
    const result = await linearQuery(document);
    if (!result.data) return result.failure ?? failureText('linear', result.message, 1);
    const mine = [];
    for (const node of result.data?.viewer?.assignedIssues?.nodes ?? []) {
      const ticket = toTicket(node);
      if (!ticket) continue;
      linear.tickets[ticket.id] = ticket;
      mine.push(ticket.id);
    }
    linear.mine = mine;
    return null;
  }

  async function linearCycle() {
    if (teamKeysStale()) {
      const failure = await fetchTeamKeys();
      if (failure) return failure;
    }
    // Only once something asked for them (the board's state does), so a plain ticket refresh stays one call.
    if (mineWanted) {
      const mineFailure = await fetchMine();
      if (mineFailure) return mineFailure;
    }
    dropExpiredUnknown();
    const asked = wantedTickets();
    if (asked.length === 0) return null;
    const batch = await fetchBatch(asked);
    if (typeof batch === 'string') return batch;
    return lookupMisses(asked.filter((id) => !batch.found.has(currentId(id))));
  }

  function afterLinear() {
    for (const id of askedTickets) if (linear.tickets[id] || isUnknown(id)) askedTickets.delete(id);
    newTickets = wantedTickets().some((id) => !linear.tickets[id]);
  }

  async function refreshLinear(force) {
    await runCycle('linear', linearCycle, force, linearHasNew());
    afterLinear();
  }

  // ----- GitHub -----

  function prNeedsFetch(key, tracked) {
    const cached = github.prs[key];
    if (cached) return cached.state === 'open'; // merged and closed are final
    const missedAt = github.missing[key];
    if (missedAt === undefined) return true; // never seen live: look once
    return tracked.open && now() - missedAt >= DAY;
  }

  function prTargets() {
    return [...trackedPrs]
      .filter(([key, tracked]) => prNeedsFetch(key, tracked))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, tracked]) => tracked);
  }

  function hasNewPrs() {
    return [...trackedPrs.keys()].some((key) => !github.prs[key] && github.missing[key] === undefined);
  }

  async function githubQuery(document) {
    const result = await call('gh', ['api', 'graphql', '-f', `query=${document}`]);
    if (result.failure) return result;
    if (githubLoggedOut(result)) return { failure: 'gh is not logged in' };
    const json = parseJson(result.stdout);
    const errors = Array.isArray(json?.errors) ? json.errors : [];
    if (isRecord(json?.data)) return { data: json.data, errors };
    return { failure: failureText('gh', errors[0]?.message ?? result.stderr, result.code) };
  }

  // Returns how many pull requests came back empty with no "not found" to explain it.
  function storePrs({ data, errors }, groups, fetchedAt) {
    let unexplained = 0;
    for (const { alias, repo, numbers } of groups) {
      for (const number of numbers) {
        const key = prKey(repo, number);
        const node = data[alias]?.[`p${number}`];
        const live = node ? toLivePr(node, github.prs[key], fetchedAt) : null;
        if (live) {
          github.prs[key] = live;
          delete github.missing[key];
        } else if (node || saysNotFound(errors, [alias, `p${number}`])) {
          github.missing[key] = now();
        } else {
          unexplained += 1;
        }
      }
    }
    return unexplained;
  }

  async function githubCycle() {
    for (const part of chunk(prTargets(), PRS_PER_CALL)) {
      const { groups, document } = prDocument(part);
      const result = await githubQuery(document);
      if (result.failure) return result.failure;
      if (storePrs(result, groups, new Date(now()).toISOString()) > 0) {
        return failureText('gh', result.errors[0]?.message ?? 'some pull requests came back empty', 1);
      }
    }
    return null;
  }

  async function refreshGithub(force) {
    await runCycle('github', githubCycle, force, newPrs);
    newPrs = hasNewPrs();
  }

  // ----- scheduling -----

  async function cycles(force) {
    let forced = force;
    do {
      forceAgain = false;
      runningForced = forced;
      await refreshLinear(forced);
      await refreshGithub(forced);
      forced = true;
    } while (forceAgain && !closed);
  }

  function refresh({ force = false } = {}) {
    clearTimeout(wakeTimer);
    wakeTimer = null;
    if (running) {
      // A forced refresh that arrives during a plain one runs right after it, on the same promise.
      if (force && !runningForced) forceAgain = true;
      return running;
    }
    if (closed) return Promise.resolve();
    running = cycles(force).finally(() => {
      running = null;
      wake();
    });
    return running;
  }

  // Reads start a background refresh when one is due, so the caches stay fresh while the page is in use.
  function wake() {
    if (closed || running || wakeTimer) return;
    const wait = Math.min(dueIn('linear', linearHasNew()), dueIn('github', newPrs));
    if (wait > NEW_WORK_GAP) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      refresh();
    }, Math.max(wait, WAKE_DELAY));
    wakeTimer.unref();
  }

  // ----- public -----

  function teamKeys() {
    wake();
    return [...linear.teamKeys];
  }

  function tickets(ids = []) {
    const out = new Map();
    for (const raw of ids) {
      const id = normalId(raw);
      if (!id) continue;
      const cached = linear.tickets[id];
      if (cached) out.set(raw, { ...cached });
      else if (!isUnknown(id)) askedTickets.add(id);
    }
    wake();
    return out;
  }

  function myTickets() {
    if (!mineWanted) {
      mineWanted = true;
      // Fetch them soon, not only at the next scheduled refresh.
      if (linear.mine.length === 0) schedule.linear.lastRunAt = null;
    }
    wake();
    return linear.mine.map((id) => linear.tickets[id]).filter(Boolean).map((ticket) => ({ ...ticket }));
  }

  function livePr(repo, number) {
    wake();
    const cached = github.prs[prKey(repo, number)];
    return cached ? { ...cached } : undefined;
  }

  function track({ ticketIds, prs } = {}) {
    if (ticketIds) {
      trackedTickets = unique([...ticketIds].map(normalId).filter(Boolean));
      newTickets = wantedTickets().some((id) => !linear.tickets[id]);
    }
    if (prs) {
      trackedPrs = new Map();
      for (const pr of prs) {
        if (!validPr(pr)) continue;
        const number = Number(pr.number);
        trackedPrs.set(prKey(pr.repo, number), { repo: String(pr.repo), number, open: pr.state === 'open' });
      }
      newPrs = hasNewPrs();
    }
    wake();
  }

  function status() {
    const view = ({ ok, refreshedAt, error }) => ({ ok, refreshedAt, error });
    return { linear: view(schedule.linear), github: view(schedule.github) };
  }

  function onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function close() {
    closed = true;
    clearTimeout(wakeTimer);
    wakeTimer = null;
    listeners.clear();
  }

  return { teamKeys, tickets, myTickets, livePr, track, refresh, status, onChange, close };
}
