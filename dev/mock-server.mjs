#!/usr/bin/env node
// A stand-in for server/server.mjs with INVENTED data: serves public/ and the
// whole JSON API from memory, so the page can be demoed and screenshotted
// without touching T3 Code or showing anything private.
//
//   PORT=3791 node dev/mock-server.mjs        (127.0.0.1 only; default port 3791)
//   MOCK_WARN=1    adds a state warning and a failing GitHub integration
//   MOCK_FLIP_MS   how often a few statuses flip (default 10000; 0 = never)
//   POST /mock/fail-next   makes the next mutation answer 500 (to see a rollback)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { senderCommand } from '../server/senders.mjs';

const PORT = Number(process.env.PORT || 3791);
const HOST = '127.0.0.1';
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const FLIP_MS = Number(process.env.MOCK_FLIP_MS ?? 10000);
const ENVIRONMENT_ID = 'mock-0000-environment';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const started = Date.now();
const isoAgo = (ms) => new Date(started - ms).toISOString();
const isoNow = () => new Date().toISOString();

// ---------- invented projects, folders, sessions ----------

// Invented: the models this computer's sessions used lately (the real server counts them from T3 Code).
let lastBug = null;
const RECENT_MODELS = [
  { provider: 'claudeAgent', model: 'claude-opus-5-5', count: 40 },
  { provider: 'claudeAgent', model: 'claude-fable-5-2', count: 12 },
  { provider: 'claudeAgent', model: 'claude-haiku-5-5', count: 3 },
  { provider: 'codex', model: 'gpt-6.2-sol', count: 2 },
];

const PROJECTS = [
  { id: 'p-harbor', title: 'harbor-api', pinned: true },
  { id: 'p-lantern', title: 'lantern-web', pinned: true },
  { id: 'p-atlas', title: 'atlas-billing', pinned: false },
  { id: 'p-orchard', title: 'orchard-mobile', pinned: false },
  { id: 'p-tide', title: 'tidepool-infra', pinned: false },
  { id: 'p-ember', title: 'ember-design', pinned: false },
  { id: 'p-quill', title: 'quill-docs', pinned: false },
  { id: 'p-pebble', title: 'pebble-cli', pinned: false },
  { id: 'p-scratch', title: 'scratch', pinned: false },
].map((project) => ({ ...project, workspaceRoot: `/Users/demo/code/${project.title}` }));

const FOLDERS = [
  ['f_client', null, 'Client work', 'blue'],
  ['f_billing', 'f_client', 'Billing revamp', null],
  ['f_inv', 'f_billing', 'Invoices', null],
  ['f_pay', 'f_billing', 'Payments', null],
  ['f_web', 'f_client', 'Web app', null],
  ['f_infra', null, 'Infrastructure', 'green'],
  ['f_ci', 'f_infra', 'CI and tests', null],
  ['f_design', null, 'Design', null],
  ['f_cam', 'f_design', 'Camera screen', null],
  ['f_snd', 'f_design', 'Sound', null],
  ['f_research', null, 'Research and spikes', null],
  ['f_perf', 'f_research', 'Performance', null],
];

const pr = (number, state, extra = {}) => ({ number, state, ...extra });
const ticket = (id, stateType, stateName, source = 'pr') => ({ id, stateType, stateName, source });

const LONG_TITLE = 'Investigate why the nightly sync job sometimes doubles rows when the upstream feed retries after a timeout, and write up the findings with a proposed fix';

// p = project, ago = minutes since last activity, age = days since created.
const SESSIONS = [
  // needs me
  { k: 'retry', title: 'Choose the retry policy for webhook delivery', p: 'harbor', status: 'input', ago: 6, age: 3,
    needsMe: { reason: 'asked you a question', question: 'Which retry policy should the webhook sender use?' },
    prs: [pr(214, 'open', { isDraft: true, checks: 'pending' })], tickets: [ticket('API-412', 'started', 'In Progress')],
    folder: 'f_pay', stage: 'doing', next: 'Answer the retry question, then ask for a load test', section: 'pinned', branch: 'feat/api-412-webhook-retries' },
  { k: 'migrate', title: 'Run the staging migration for invoices', p: 'atlas', status: 'approval', ago: 18, age: 1,
    needsMe: { reason: 'asked you a question', question: 'Allow running "npm run migrate:staging"?' },
    folder: 'f_inv', stage: 'doing', tickets: [ticket('BILL-88', 'started', 'In Progress', 'title')] },
  { k: 'checklist', title: 'Draft the onboarding checklist copy', p: 'quill', status: 'ready', ago: 95, age: 6,
    needsMe: { reason: 'ended on a question', question: 'Should the checklist mention the mobile app, or stay web only?' }, unread: true },
  { k: 'icons', title: 'Pick icons for the settings screen', p: 'ember', status: 'input', ago: 240, age: 4,
    needsMe: { reason: 'asked you a question', question: 'Outline or filled icons for the settings rows?' }, folder: 'f_design' },
  { k: 'notes-tpl', title: 'Tidy the release notes template', p: 'pebble', status: 'ready', ago: 1500, age: 9,
    needsMe: { reason: 'ended on a question', question: 'Do you want a "Breaking changes" section even when it is empty?' } },
  { k: 'pricing', title: 'Rebuild the pricing table with the new tiers', p: 'lantern', status: 'input', ago: 2, age: 2,
    needsMe: { reason: 'asked you a question', question: 'Show yearly prices by default?' },
    prs: [pr(531, 'open', { review: 'review_required', checks: 'passing' })], tickets: [ticket('WEB-1204', 'started', 'In Review')],
    folder: 'f_web', stage: 'waiting', sub: [1, 4] },

  // stuck
  { k: 'backfill', title: 'Backfill order totals for last quarter', p: 'atlas', status: 'working', ago: 190, age: 2,
    stuck: { reason: 'running with no progress for 3h' }, folder: 'f_inv', stage: 'doing', next: 'Check the job log before restarting' },
  { k: 'client-gen', title: 'Regenerate the API client after the schema change', p: 'harbor', status: 'working', ago: 130, age: 1,
    stuck: { reason: 'queued for 2h' }, runStatus: 'queued' },
  { k: 'flaky', title: 'Fix the flaky checkout test on CI', p: 'lantern', status: 'failed', ago: 75, age: 5,
    stuck: { reason: 'last run failed' }, prs: [pr(509, 'open', { checks: 'failing', review: 'review_required' })],
    tickets: [ticket('WEB-1178', 'started', 'In Progress')], folder: 'f_ci', lastError: 'Test command exited with code 1 after 3 retries' },
  { k: 'interviews', title: 'Summarise customer interviews into themes', p: 'quill', status: 'limited', ago: 400, age: 3,
    stuck: { reason: 'stopped by the usage limit' }, folder: 'f_research', lastError: 'Usage limit reached; resets at 18:00' },
  { k: 'map-nav', title: 'Port the map screen to the new navigation', p: 'orchard', status: 'ready', ago: 2900, age: 12,
    stuck: { reason: 'interrupted' }, runStatus: 'interrupted', tickets: [ticket('MOB-301', 'unstarted', 'Todo', 'title')] },
  { k: 'cold-start', title: 'Explain the spike in cold-start time', p: 'tide', status: 'ready', ago: 50, age: 2,
    stuck: { reason: 'your last message got no answer' }, folder: 'f_perf', lastIsUser: true },
  { k: 'linter', title: 'Upgrade the linter and fix the new warnings', p: 'pebble', status: 'failed', ago: 5000, age: 20,
    stuck: { reason: 'last run failed' }, lastError: 'Could not resolve the shared config package' },

  // working
  { k: 'csv', title: 'Add CSV export to the reports page', p: 'lantern', status: 'working', ago: 1, age: 2,
    prs: [pr(528, 'open', { isDraft: true, checks: 'pending' })], tickets: [ticket('WEB-1190', 'started', 'In Progress')],
    folder: 'f_web', stage: 'doing', sub: [2, 5], section: 'pinned' },
  { k: 'pay-tests', title: 'Write integration tests for the payments webhook', p: 'atlas', status: 'working', ago: 3, age: 1, folder: 'f_pay', stage: 'doing' },
  { k: 'img-audit', title: 'Audit image sizes across the marketing pages', p: 'ember', status: 'waiting', ago: 9, age: 1, sub: [3, 8], folder: 'f_design' },
  { k: 'cron', title: 'Migrate cron jobs to the new scheduler', p: 'tide', status: 'working', ago: 0.5, age: 4,
    prs: [pr(96, 'open', { review: 'review_required', checks: 'passing' })], tickets: [ticket('OPS-31', 'started', 'In Progress')], folder: 'f_infra' },
  { k: 'feed-index', title: 'Profile the feed query and add an index', p: 'harbor', status: 'working', ago: 4, age: 1, folder: 'f_perf' },
  { k: 'csv-stream', title: 'Add CSV export to the reports page (streaming variant)', p: 'lantern', status: 'working', ago: 2, age: 1, fork: 'csv' },
  { k: 'offline', title: 'Prototype offline mode for the notes screen', p: 'orchard', status: 'working', ago: 12, age: 3, tickets: [ticket('MOB-288', 'started', 'In Progress', 'mention')] },

  // in review
  { k: 'rate-limit', title: 'Add rate limiting to the public endpoints', p: 'harbor', status: 'ready', ago: 210, age: 6,
    prs: [pr(211, 'open', { checks: 'failing', review: 'approved' })], tickets: [ticket('API-398', 'started', 'In Review')], stage: 'waiting', next: 'Fix the failing lint check' },
  { k: 'routes', title: 'Rename the workspace settings routes', p: 'lantern', status: 'ready', ago: 1300, age: 8,
    prs: [pr(518, 'open', { checks: 'passing', review: 'review_required', mergeable: 'conflicting' })], folder: 'f_web' },
  { k: 'summary-cache', title: 'Cache the dashboard summary query', p: 'harbor', status: 'ready', ago: 800, age: 7,
    prs: [pr(209, 'open', { checks: 'passing', review: 'changes_requested' })], tickets: [ticket('API-377', 'started', 'In Review')], folder: 'f_perf', unread: true },
  { k: 'pdf-dark', title: 'Dark mode for the invoice PDF', p: 'atlas', status: 'ready', ago: 340, age: 5,
    prs: [pr(77, 'open', { checks: 'passing', review: 'review_required' })], folder: 'f_inv', stage: 'waiting' },
  { k: 'sdk-bump', title: 'Bump the mobile SDK and fix deprecations', p: 'orchard', status: 'ready', ago: 150, age: 4,
    prs: [pr(131, 'open', { checks: 'passing', review: 'approved', live: true })], tickets: [ticket('MOB-295', 'started', 'In Review')], stage: 'next', next: 'Merge after the release branch is cut' },
  { k: 'empty-state', title: 'Sketch a new empty state for projects', p: 'ember', status: 'ready', ago: 2000, age: 10,
    prs: [pr(45, 'open', { isDraft: true })], folder: 'f_design' },
  { k: 'auth-split', title: 'Split the auth middleware into smaller parts', p: 'harbor', status: 'ready', ago: 600, age: 14,
    prs: [pr(201, 'merged'), pr(215, 'open', { checks: 'pending', review: 'review_required', live: true })], tickets: [ticket('API-350', 'started', 'In Progress'), ticket('API-351', 'unstarted', 'Todo'), ticket('API-352', 'unstarted', 'Todo')] },
  { k: 'sync-doubles', title: LONG_TITLE, p: 'tide', status: 'ready', ago: 4200, age: 16,
    prs: [pr(88, 'open', { checks: 'passing', review: 'review_required' })], tickets: [ticket('OPS-27', 'started', 'In Review'), ticket('OPS-19', 'backlog', 'Backlog', 'mention')], folder: 'f_infra' },
  { k: 'shortcuts', title: 'Add keyboard shortcuts to the editor toolbar', p: 'lantern', status: 'ready', ago: 45, age: 3,
    prs: [pr(522, 'open', { checks: 'passing', review: 'approved', live: true })], tickets: [ticket('WEB-1166', 'started', 'In Review')], folder: 'f_web', stage: 'next' },
  { k: 'deploy-doc', title: 'Document the deploy checklist', p: 'quill', status: 'ready', ago: 3100, age: 11,
    prs: [pr(12, 'open', { review: 'review_required' })] },

  // idle
  { k: 'charts', title: 'Compare three charting libraries', p: 'lantern', status: 'ready', ago: 30, age: 2, unread: true, folder: 'f_research' },
  { k: 'flags', title: 'Remove the legacy feature flags', p: 'harbor', status: 'ready', ago: 700, age: 9, prs: [pr(190, 'merged')], tickets: [ticket('API-340', 'completed', 'Done')] },
  { k: 'virtual-list', title: 'Try a virtualised list for the activity feed', p: 'orchard', status: 'ready', ago: 6000, age: 21, prs: [pr(120, 'closed')], folder: 'f_research' },
  { k: 'roadmap', title: 'Ideas for the next quarter roadmap', p: 'scratch', status: 'idle', ago: 9000, age: 7, noRun: true },
  { k: 'terraform', title: 'Clean up unused Terraform modules', p: 'tide', status: 'ready', ago: 1700, age: 6, folder: 'f_infra' },
  { k: 'standup', title: 'Daily standup notes', p: 'scratch', status: 'ready', ago: 480, age: 30, section: 'pinned' },
  { k: 'vendor', title: 'Follow up on the vendor contract questions', p: 'atlas', status: 'ready', ago: 2600, age: 5, section: 'snoozed' },
  { k: 'charts-size', title: 'Compare three charting libraries (bundle size only)', p: 'lantern', status: 'ready', ago: 26, age: 1, fork: 'charts' },
  { k: 'charts-a11y', title: 'Compare three charting libraries (screen reader support)', p: 'lantern', status: 'ready', ago: 22, age: 1, fork: 'charts-size' },
  { k: 'rotate-db', title: 'Write a script to rotate the staging database', p: 'tide', status: 'ready', ago: 3900, age: 13, folder: 'f_infra', tickets: [ticket('OPS-40', 'triage', 'Triage', 'title')] },
  { k: 'tokens', title: 'Colour tokens for the new brand palette', p: 'ember', status: 'ready', ago: 5200, age: 15, folder: 'f_design', stage: 'next' },
  { k: 'cli-errors', title: 'Improve error messages in the CLI', p: 'pebble', status: 'ready', ago: 880, age: 4, tickets: [ticket('CLI-52', 'unstarted', 'Todo', 'title')] },
  { k: 'regex', title: 'Scratch: a regex for parsing durations', p: 'scratch', status: 'idle', ago: 12000, age: 9, noRun: true },
  { k: 'customers-page', title: 'Add pagination to the customers endpoint', p: 'harbor', status: 'ready', ago: 1100, age: 3, tickets: [ticket('API-420', 'backlog', 'Backlog', 'title')], stage: 'next' },
  { k: 'a11y-signup', title: 'Review accessibility of the signup form', p: 'lantern', status: 'ready', ago: 2300, age: 6, folder: 'f_web' },
  { k: 'runtime-bench', title: 'Benchmark cold start on the new runtime', p: 'tide', status: 'ready', ago: 7000, age: 18, folder: 'f_old' },
  { k: 'flaky-retry', title: 'Fix the flaky checkout test on CI (retry approach)', p: 'lantern', status: 'ready', ago: 70, age: 1, fork: 'flaky' },

  // settled
  { k: 's1', title: 'Fix the timezone bug in the weekly report', p: 'atlas', status: 'ready', ago: 9000, age: 30, section: 'settled', prs: [pr(70, 'merged')], tickets: [ticket('BILL-71', 'completed', 'Done')], folder: 'f_inv', stage: 'done' },
  { k: 's2', title: 'Add a health check endpoint', p: 'harbor', status: 'ready', ago: 12000, age: 40, section: 'settled', prs: [pr(180, 'merged')] },
  { k: 's3', title: 'Update the README quick start', p: 'quill', status: 'ready', ago: 15000, age: 33, section: 'settled' },
  { k: 's4', title: 'Replace the date library with the built-in API', p: 'lantern', status: 'ready', ago: 20000, age: 45, section: 'settled', prs: [pr(470, 'merged')], tickets: [ticket('WEB-1099', 'completed', 'Done')], folder: 'f_web', stage: 'done' },
  { k: 's5', title: 'Set up preview deployments', p: 'tide', status: 'ready', ago: 26000, age: 50, section: 'settled', folder: 'f_infra' },
  { k: 's6', title: 'Remove dead code from the importer', p: 'harbor', status: 'ready', ago: 30000, age: 52, section: 'settled', tickets: [ticket('API-301', 'canceled', 'Canceled', 'title')] },
  { k: 's7', title: 'Onboarding carousel copy tweaks', p: 'orchard', status: 'ready', ago: 33000, age: 55, section: 'settled', prs: [pr(101, 'merged')] },
  { k: 's8', title: 'Spike: server-sent events for notifications', p: 'lantern', status: 'ready', ago: 36000, age: 58, section: 'settled', prs: [pr(455, 'closed')], folder: 'f_research' },
  { k: 's9', title: 'Rename CLI flags for consistency', p: 'pebble', status: 'ready', ago: 40000, age: 60, section: 'settled', prs: [pr(31, 'merged')] },
  { k: 's10', title: 'Archive old design explorations', p: 'ember', status: 'ready', ago: 43000, age: 62, section: 'settled', folder: 'f_design' },
  { k: 's11', title: 'Tune the Postgres connection pool', p: 'harbor', status: 'failed', ago: 47000, age: 66, section: 'settled', prs: [pr(166, 'merged')], folder: 'f_perf' },
  { k: 's12', title: 'Fix broken links in the handbook', p: 'quill', status: 'ready', ago: 52000, age: 70, section: 'settled' },

  // hidden by the owner
  { k: 'h1', title: 'Test session, ignore', p: 'scratch', status: 'ready', ago: 8000, age: 8, hidden: true },
  { k: 'h2', title: 'Throwaway: try the new model on a toy task', p: 'scratch', status: 'idle', ago: 16000, age: 12, hidden: true, noRun: true },
];

const USER_LINES = [
  'Start with the smallest change that could work, then show me the diff.',
  'Looks good. Can you also cover the empty case?',
  'Run the tests again and tell me what still fails.',
  'Keep the public interface the same and only change the inside.',
  'I pasted the staging key earlier (••••). Please never print it back.',
  'Before you go on: what are the two riskiest parts of this plan?',
  'Use the existing helper instead of adding a new dependency.',
  'Write the summary in plain words, three lines at most.',
];

const ASSISTANT_LINES = [
  'I read the module and its tests. The change touches two files, so I will start with the parser and keep the old behaviour behind the same function name.',
  'Done. The new test covers the empty case and the whole suite passes: 42 passed, 0 failed.',
  'I found the cause: the cache key ignored the locale, so two users could share one entry. The fix is a one-line change plus a test.',
  'The first attempt failed on CI only. Locally it passes, so I am checking whether the runner uses a different timezone.',
  'Here is the plan: 1) add the column, 2) backfill in batches of 500, 3) switch the reads, 4) drop the old column next week.',
  'I pushed the branch and opened a draft PR. Two checks are still running.',
  'Nothing else references the old flag, so it is safe to delete. I left the migration in place.',
  'Summary: the endpoint is 3x faster with the index, and the slow query log is quiet again.',
];

const TOOL_SETS = [{ Bash: 4, Edit: 2 }, { Read: 6, Grep: 3 }, { Edit: 1 }, { Bash: 1, Read: 2, Write: 1 }, { Bash: 9 }, { Read: 3, Edit: 5, Bash: 2 }];
const NOTICES = ['Context was compacted to make room', 'Model changed to claude-fable-5-2', 'Run resumed after a restart'];
const MODELS = ['claude-fable-5-2', 'claude-fable-5-2', 'gpt-5.5-codex', 'claude-sonnet-5'];

function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
}

function laneOf(thread) {
  if (thread.section === 'settled') return 'done';
  if (thread.needsMe) return 'needs-me';
  if (thread.stuck) return 'stuck';
  if (thread.status === 'working' || thread.status === 'waiting') return 'working';
  if (thread.prs.some((item) => item.state === 'open')) return 'review';
  return 'idle';
}

function toneOf(item) {
  if (item.checks === 'failing' || item.mergeable === 'conflicting') return 'failing';
  if (item.review === 'changes_requested') return 'changes';
  if (item.isDraft) return 'draft';
  if (item.review === 'approved' && item.checks !== 'pending') return 'approved';
  return 'review';
}

function rollupOf(prs) {
  if (prs.length === 0) return null;
  const count = (state) => prs.filter((item) => item.state === state).length;
  const open = prs.filter((item) => item.state === 'open');
  const order = ['failing', 'changes', 'review', 'approved', 'draft'];
  const tones = open.map(toneOf);
  const tone = open.length
    ? order.find((name) => tones.includes(name))
    : (prs.every((item) => item.state === 'merged') ? 'merged' : 'closed');
  return { open: open.length, merged: count('merged'), closed: count('closed'), tone };
}

function buildThread(spec, index, idOfKey) {
  const random = seededRandom(index + 11);
  const id = `th-${String(index + 1).padStart(2, '0')}`;
  const project = PROJECTS.find((item) => item.id === `p-${spec.p}`);
  const section = spec.section ?? 'active';
  const lastActivityAt = isoAgo(spec.ago * MIN);
  const branch = spec.branch ?? (spec.noRun ? null : `t3/${slug(spec.title)}`);
  const prs = (spec.prs ?? []).map((item) => ({
    repo: `acme/${project.title}`,
    number: item.number,
    url: `https://github.com/acme/${project.title}/pull/${item.number}`,
    title: spec.title.replace(/\s*\(.*\)$/, ''),
    state: item.state,
    isDraft: Boolean(item.isDraft),
    checks: item.checks ?? (item.state === 'open' ? null : 'passing'),
    review: item.review ?? null,
    mergeable: item.mergeable ?? (item.state === 'open' ? 'mergeable' : null),
    headBranch: branch,
    live: Boolean(item.live),
    syncedAt: isoAgo((spec.ago + 20) * MIN),
  }));
  const parentKey = spec.fork ?? null;
  const rootKey = parentKey ? rootOf(parentKey) : null;
  const itemCount = spec.noRun ? 0 : 40 + Math.floor(random() * 420);
  const runCount = spec.noRun ? 0 : 1 + Math.floor(random() * 36);
  const runStatus = spec.runStatus ?? ({ working: 'running', waiting: 'completed', failed: 'failed', limited: 'failed' }[spec.status] ?? 'completed');
  const thread = {
    id,
    key: spec.k,
    projectId: project.id,
    title: spec.title,
    createdAt: isoAgo(spec.age * DAY + spec.ago * MIN),
    updatedAt: lastActivityAt,
    lastActivityAt,
    status: spec.status,
    section,
    unread: Boolean(spec.unread),
    stuck: spec.stuck ?? null,
    needsMe: spec.needsMe ?? null,
    pinned: section === 'pinned',
    settledAt: section === 'settled' ? lastActivityAt : null,
    snoozedUntil: section === 'snoozed' ? new Date(started + 2 * DAY).toISOString() : null,
    branch,
    worktreePath: index % 3 === 0 && branch ? `/Users/demo/.t3/worktrees/${project.title}/${slug(spec.title)}` : null,
    model: MODELS[index % MODELS.length],
    parentThreadId: parentKey ? idOfKey(parentKey) : null,
    rootThreadId: rootKey ? idOfKey(rootKey) : id,
    isFork: Boolean(parentKey),
    itemCount,
    runCount,
    lastRun: spec.noRun ? null : {
      status: runStatus,
      requestedAt: isoAgo((spec.ago + 14) * MIN),
      completedAt: runStatus === 'running' || runStatus === 'queued' ? null : lastActivityAt,
    },
    subagents: { running: spec.sub?.[0] ?? 0, total: spec.sub?.[1] ?? Math.floor(random() * 4) },
    lastUserText: spec.noRun ? null : USER_LINES[index % USER_LINES.length],
    lastUserAt: spec.noRun ? null : isoAgo((spec.ago + (spec.lastIsUser ? 0 : 15)) * MIN),
    lastAssistantText: spec.noRun ? null : (spec.needsMe?.question && spec.needsMe.reason === 'ended on a question'
      ? `${ASSISTANT_LINES[index % ASSISTANT_LINES.length]} ${spec.needsMe.question}`
      : ASSISTANT_LINES[index % ASSISTANT_LINES.length]),
    lastAssistantAt: spec.noRun ? null : isoAgo((spec.ago + (spec.lastIsUser ? 30 : 0)) * MIN),
    prs,
    // Invented preview links: open pull requests with passing or pending checks have one or several.
    previews: prs.filter((item) => item.state === 'open' && item.checks && item.checks !== 'failing').flatMap((item) => {
      const name = `pr-${item.number}-${slug(spec.title).slice(0, 18)}`;
      const links = [{ url: `https://${name}.preview.example.test`, host: `${name}.preview.example.test`, kind: 'app' }];
      if (item.number % 2 === 0) {
        links.push({ url: `https://${name}.api.example.test/api`, host: `${name}.api.example.test`, kind: 'api' });
        links.push({ url: `https://${name}.api.example.test`, host: `${name}.api.example.test`, kind: 'api' });
      }
      return links.map((link) => ({ ...link, pr: item.number, repo: item.repo }));
    }).slice(0, 4),
    prRollup: rollupOf(prs),
    tickets: (spec.tickets ?? []).map((item) => ({
      id: item.id,
      source: item.source,
      title: `${spec.title.replace(/\s*\(.*\)$/, '')} (ticket)`,
      url: `https://linear.app/acme/issue/${item.id}`,
      stateName: item.stateName,
      stateType: item.stateType,
      assignee: 'Sam Rivers',
    })),
    openUrl: `t3code://threads/${ENVIRONMENT_ID}/${encodeURIComponent(id)}`,
    // mock-only fields, stripped before sending
    lastError: spec.lastError ?? null,
    lastIsUser: Boolean(spec.lastIsUser),
  };
  thread.lane = laneOf(thread);
  return thread;
}

function rootOf(key) {
  let spec = SESSIONS.find((item) => item.k === key);
  while (spec?.fork) spec = SESSIONS.find((item) => item.k === spec.fork);
  return spec.k;
}

function buildData() {
  const idOfKey = (key) => `th-${String(SESSIONS.findIndex((item) => item.k === key) + 1).padStart(2, '0')}`;
  const threads = SESSIONS.map((spec, index) => buildThread(spec, index, idOfKey));

  const folders = FOLDERS.map(([id, parentId, name, color], index) => ({
    id, parentId, name, color, icon: null, order: index, createdAt: isoAgo(40 * DAY - index * 1000), deletedAt: null,
  }));
  // A deleted folder that still holds a session: the session must show one level up (the root).
  folders.push({ id: 'f_old', parentId: null, name: 'Old experiments', color: null, icon: null, order: 99, createdAt: isoAgo(90 * DAY), deletedAt: isoAgo(3 * DAY) });

  const entries = {};
  SESSIONS.forEach((spec, index) => {
    const entry = {
      folderId: spec.folder ?? null,
      // A few sessions carry a second tag, to show that one session can sit under several.
      folderIds: spec.folder ? [spec.folder, ...(spec.stage === 'doing' && spec.folder !== 'f_perf' ? ['f_perf'] : [])] : [],
      stage: spec.stage ?? null,
      stageOrder: null,
      nextAction: spec.next ?? null,
      hidden: Boolean(spec.hidden),
      tickets: spec.k === 'feed-index' ? ['API-431'] : [],
      // Some sessions have a priority: importance, an urgent mark, a deadline (one passed).
      importance: [0, 3, 0, 0, 2, 0, 1, 0, 0, 0][index % 10],
      urgent: index % 7 === 1,
      dueAt: index % 6 === 4 ? new Date(started + [-30, 5, 30, 100, 400][(index / 6 | 0) % 5] * 3600000).toISOString() : null,
      updatedAt: isoAgo(2 * DAY),
    };
    const empty = !entry.folderId && !entry.stage && !entry.nextAction && !entry.hidden && entry.tickets.length === 0
      && !entry.importance && !entry.urgent && !entry.dueAt;
    if (!empty) entries[threads[index].id] = entry;
  });

  const note = (key, text, minutesAgo, done = false) => ({
    id: `n_${key}_${minutesAgo}`, threadId: idOfKey(key), text, done,
    createdAt: isoAgo(minutesAgo * MIN), updatedAt: isoAgo(minutesAgo * MIN), deletedAt: null,
  });
  const notes = [
    note('retry', 'Leaning towards **exponential backoff** with a cap of 5 tries.\n- check what the partner API allows\n- ask Dana about the dead-letter queue', 30),
    note('retry', 'Docs for the sender: https://example.com/docs/webhooks and the helper is `sendWithRetry()`.', 200),
    note('retry', 'Confirm the timeout with the platform team', 1500, true),
    note('flaky', 'Seen three times this week. Probably the shared test database.', 90),
    note('csv', 'Needs a size limit before it ships: [ticket thread](https://example.com/t/1190)', 400),
    note('backfill', 'Do **not** restart during business hours.', 180),
    note('sdk-bump', 'Approved. Waiting for the release branch.', 140, true),
    note('summary-cache', '1. answer the review comments\n2. rerun the benchmark', 700),
  ];

  return {
    threads,
    board: {
      version: 1,
      folders,
      stages: [{ id: 'next', name: 'Next' }, { id: 'doing', name: 'Doing' }, { id: 'waiting', name: 'Waiting' }, { id: 'done', name: 'Done' }],
      threads: entries,
      notes,
      // An invented Today stack: a session, a ticket with no session yet, a to-do left from yesterday, one done.
      stack: [
        { id: 'k_mock0001', kind: 'thread', text: null, threadId: threads[0].id, ticketId: null, createdAt: isoAgo(3 * HOUR), doneAt: null },
        { id: 'k_mock0002', kind: 'ticket', text: null, threadId: null, ticketId: 'WEB-1301', createdAt: isoAgo(2 * HOUR), doneAt: null },
        { id: 'k_mock0003', kind: 'todo', text: 'Reply to the vendor about the invoice export', threadId: null, ticketId: null, createdAt: isoAgo(26 * HOUR), doneAt: null },
        { id: 'k_mock0005', kind: 'todo', text: 'Find the export settings screen', threadId: null, ticketId: null, createdAt: isoAgo(25 * HOUR), doneAt: isoAgo(2 * HOUR), parentId: 'k_mock0003' },
        { id: 'k_mock0006', kind: 'todo', text: 'Draft the reply', threadId: null, ticketId: null, createdAt: isoAgo(25 * HOUR), doneAt: null, parentId: 'k_mock0003' },
        { id: 'k_mock0007', kind: 'todo', text: 'Ask finance which columns they need', threadId: null, ticketId: null, createdAt: isoAgo(24 * HOUR), doneAt: null, parentId: 'k_mock0006' },
        { id: 'k_mock0008', kind: 'todo', text: 'Make the realtime sync between the board and every T3 Code window work both ways, so a rename, a tag or a settle on one side shows on the other within a second, without a reload', threadId: null, ticketId: null, createdAt: isoAgo(3 * HOUR), doneAt: null },
        { id: 'k_mock0004', kind: 'todo', text: 'Write the standup note', threadId: null, ticketId: null, createdAt: isoAgo(5 * HOUR), doneAt: isoAgo(HOUR) },
      ],
    },
  };
}

// Invented "my open Linear tickets" for the Today pool.
const MY_TICKETS = [
  ['WEB-1301', 'Empty state for the reports page', 'unstarted', 'Todo'],
  ['WEB-1204', 'Pricing table with the new tiers', 'started', 'In Progress'],
  ['API-431', 'Index for the feed query', 'started', 'In Review'],
  ['OPS-40', 'Rotate the staging certificates', 'unstarted', 'Todo'],
  ['MOB-302', 'Offline banner copy', 'backlog', 'Backlog'],
].map(([id, title, stateType, stateName]) => ({ id, title, stateType, stateName, url: `https://linear.example.test/issue/${id}`, assignee: null, updatedAt: null }));

const data = buildData();

// ---------- invented Claude Code sessions (the real server reads them from ~/.claude; see server/claudecode.mjs) ----------

const CLAUDE_FOLDER = '/Users/demo/code/notes-garden';
const CLAUDE_PROJECT = { id: `claude-project:${CLAUDE_FOLDER}`, title: 'notes-garden', workspaceRoot: CLAUDE_FOLDER, pinned: false, source: 'claude' };

function claudeThread({ n, title, cwd, projectId, entrypoint, status, lane, minutesAgo, needsMe = null, subagents = [0, 0], prs = [], user, assistant }) {
  const sessionId = `c1a0de00-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const id = `claude:${sessionId}`;
  const lastActivityAt = isoAgo(minutesAgo * MIN);
  return {
    id, key: `claude-${n}`, projectId, title,
    createdAt: isoAgo((minutesAgo + 90) * MIN), updatedAt: lastActivityAt, lastActivityAt,
    status, section: 'active', lane, unread: false, stuck: null, needsMe, pinned: false, settledAt: null, snoozedUntil: null,
    branch: n === 4 ? 'fix/csv-header' : null, worktreePath: cwd, model: 'claude-opus-5-5',
    parentThreadId: null, rootThreadId: id, isFork: false, itemCount: 0, runCount: 1,
    lastRun: status === 'working' ? { status: 'running', requestedAt: isoAgo((minutesAgo + 5) * MIN), completedAt: null } : { status: 'completed', requestedAt: isoAgo((minutesAgo + 5) * MIN), completedAt: lastActivityAt },
    subagents: { running: subagents[0], total: subagents[1] },
    lastUserText: user, lastUserAt: isoAgo((minutesAgo + 5) * MIN), lastAssistantText: assistant, lastAssistantAt: lastActivityAt,
    prs, previews: [], prRollup: rollupOf(prs), tickets: [], openUrl: `claude://resume?session=${sessionId}`,
    source: 'claude',
    claude: { sessionId, cwd, entrypoint, resume: `cd '${cwd}' && claude --resume ${sessionId}`, inApp: true },
    lastError: null, lastIsUser: false,
  };
}

const CLAUDE_SESSIONS = [
  claudeThread({ n: 1, title: 'Tidy the release notes script', cwd: '/Users/demo/code/quill-docs', projectId: 'p-quill', entrypoint: 'cli', status: 'working', lane: 'working', minutesAgo: 0.2,
    user: 'Make the release notes script skip empty sections.', assistant: 'Reading the script now.' }),
  claudeThread({ n: 2, title: 'Pick a chart library', cwd: CLAUDE_FOLDER, projectId: CLAUDE_PROJECT.id, entrypoint: 'claude-desktop', status: 'input', lane: 'needs-me', minutesAgo: 12,
    needsMe: { reason: 'asked you a question', question: 'Use the light chart library or the full one?' },
    user: 'Compare two chart libraries for the notes page.', assistant: 'Both work; one is much smaller.' }),
  claudeThread({ n: 3, title: 'Audit the onboarding copy and rewrite every empty state so a first run says what each column is for', cwd: '/Users/demo/code/ember-design', projectId: 'p-ember', entrypoint: 'cli', status: 'ready', lane: 'idle', minutesAgo: 95, subagents: [0, 2],
    user: 'Check every onboarding screen for unclear words.', assistant: 'Done: 14 screens read, 6 lines rewritten. The list is in the notes file.' }),
  claudeThread({ n: 4, title: 'Fix the CSV export header', cwd: '/Users/demo/code/atlas-billing', projectId: 'p-atlas', entrypoint: 'sdk-ts', status: 'ready', lane: 'review', minutesAgo: 240,
    prs: [{ repo: 'acme/atlas-billing', number: 812, url: 'https://github.com/acme/atlas-billing/pull/812', title: 'Fix the CSV export header', state: 'open', isDraft: false, checks: 'passing', review: 'review_required', mergeable: 'mergeable', headBranch: 'fix/csv-header', live: true, syncedAt: isoAgo(5 * MIN), previews: [] }],
    user: 'Open a pull request for the header fix.', assistant: 'Opened the pull request; checks pass.' }),
];
data.threads.push(...CLAUDE_SESSIONS);
// One of them on the Today stack, so its mark shows there too.
data.board.stack.splice(1, 0, { id: 'k_mock0009', kind: 'thread', text: null, threadId: CLAUDE_SESSIONS[1].id, ticketId: null, createdAt: isoAgo(2 * HOUR), doneAt: null });

const isClaude = (thread) => thread?.source === 'claude';
const CLAUDE_REFUSAL = 'a Claude Code session: only Settle and Unsettle work here; rename, pin or write to it in Claude Code';

function claudeDetail(thread, before) {
  const at = (minutes) => isoAgo(minutes * MIN);
  const n = Number(thread.key.slice(7));
  const timeline = [
    { ordinal: 100, kind: 'user', text: thread.lastUserText, at: thread.lastUserAt },
    { ordinal: 220, kind: 'tools', text: 'Read ×3, Grep, Edit', at: at(3), tools: { Read: 3, Grep: 1, Edit: 1 } },
    { ordinal: 480, kind: n === 2 ? 'question' : 'assistant', text: n === 2 ? thread.needsMe.question : thread.lastAssistantText, at: thread.lastAssistantAt },
  ];
  return {
    thread: publicThread(thread),
    pendingQuestions: n === 2 ? [{ header: 'Charts', question: thread.needsMe.question, options: [{ label: 'Light', description: 'Small, enough for line charts' }, { label: 'Full', description: 'Every chart type, much bigger' }], askedAt: thread.lastActivityAt }] : [],
    // Older pages: none (the whole invented conversation fits in one).
    timeline: before == null ? timeline : [],
    runs: null,
    tokens: { input: 182000, output: 6400 },
    subagents: n === 3 ? [
      { title: 'Read the signup screens', status: 'completed', progress: null, done: 1, total: 1 },
      { title: 'Read the settings screens', status: 'completed', progress: null, done: 1, total: 1 },
    ] : [],
    partial: false,
    lastWords: {
      user: { text: thread.lastUserText, at: thread.lastUserAt, cut: false },
      agent: { text: thread.lastAssistantText, at: thread.lastAssistantAt, cut: false },
    },
    // The second computer is not heard from: the copy read from it last (see senderDetail in server/server.mjs).
    ...(farClaude(thread) ? {
      elsewhere: true, readFrom: MACHINES[1].name, readAt: SENDER_HEARD, canPage: false,
      elsewhereNote: `${MACHINES[1].name} did not answer (asleep or offline?); showing what was read at ${new Date(SENDER_HEARD).toTimeString().slice(0, 5)}`,
    } : {}),
  };
}
const integrations = {
  linear: { ok: true, refreshedAt: isoAgo(2 * MIN), error: null },
  github: process.env.MOCK_WARN
    ? { ok: false, refreshedAt: isoAgo(50 * MIN), error: 'gh: not signed in (run "gh auth login")' }
    : { ok: true, refreshedAt: isoAgo(3 * MIN), error: null },
};
let dataVersion = 12;
let failNext = false;

// ---------- reads ----------

// Two made-up computers, so the page can show where a session lives. MOCK_ONE_MACHINE=1 gives one.
// The second computer also sends its Claude Code chats (server/sender.mjs), and was last heard 25 minutes ago, so
// they show "as of". "Stop showing" in Settings drops that (senderGone). MOCK_VIEWER=far: the page is on that Mac.
const SENDER_HEARD = isoAgo(25 * MIN);
let senderGone = false;
const MACHINES = [
  { id: ENVIRONMENT_ID, name: 'Desk Mac', local: true, ok: true, error: null, refreshedAt: null, expiresAt: null },
  { id: 'mock-0000-second', name: 'Travel Mac', local: false, ok: true, error: null, refreshedAt: null, expiresAt: null },
];
// Every computer says how its Claude Code chats come in (`claude`), and the second one whether its T3 Code sessions
// can be settled from here (`settle`, through its sender). MOCK_SENDER=fresh: the second computer's sender is awake
// and can settle (its sessions settle in the mock as if it had).
const senderFresh = () => process.env.MOCK_SENDER === 'fresh';
const machinesShown = () => {
  const chatsOn = (id) => data.threads.filter((thread) => isClaude(thread) && machineOf(thread).id === id).length;
  const here = { ...MACHINES[0], claude: { ok: true, lastSeenAt: null, error: null, state: 'local', chats: chatsOn(MACHINES[0].id) } };
  if (process.env.MOCK_ONE_MACHINE) return [here];
  const far = MACHINES[1];
  if (senderGone) {
    return [here, { ...far, claude: { ok: null, lastSeenAt: null, error: null, state: 'none', chats: 0 },
      settle: { ok: false, why: `${far.name} does not send to this board yet: Settings → Other computers` } }];
  }
  if (senderFresh()) {
    return [here, { ...far, claude: { ok: true, lastSeenAt: isoAgo(8000), error: null, state: 'sending', chats: chatsOn(far.id) }, settle: { ok: true, why: null } }];
  }
  return [here, { ...far, claude: { ok: false, lastSeenAt: SENDER_HEARD, error: `last heard ${new Date(SENDER_HEARD).toTimeString().slice(0, 5)}`, state: 'stale', chats: chatsOn(far.id) },
    settle: { ok: false, why: `${far.name} did not answer (asleep or offline?)` } }];
};
// "Audit the onboarding copy" is a Claude Code chat the second computer sent.
const farClaude = (thread) => isClaude(thread) && thread.key === 'claude-3' && !process.env.MOCK_ONE_MACHINE && !senderGone;

function machineOf(thread) {
  // Every third session of two of the projects lives on the second computer.
  const far = farClaude(thread) || (!isClaude(thread) && !process.env.MOCK_ONE_MACHINE && ['lantern', 'orchard'].some((p) => String(thread.projectId).includes(p)) && thread.title.length % 3 === 0);
  const { id, name, local } = far ? MACHINES[1] : MACHINES[0];
  return { id, name, local };
}

function publicThread(thread) {
  const { key, lastError, lastIsUser, ...rest } = thread;
  return { ...rest, machine: machineOf(thread), ...(farClaude(thread) && !senderFresh() ? { asOf: SENDER_HEARD } : {}) };
}

function boardView() {
  const copy = structuredClone(data.board);
  for (const item of copy.notes) if (item.deletedAt) item.text = '';
  return copy;
}

function stateView() {
  const threads = [...data.threads].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  return {
    generatedAt: isoNow(),
    t3: { environmentId: ENVIRONMENT_ID, dbPath: '(mock data, no database)', dataVersion, actions: { ok: !process.env.MOCK_NO_ACTIONS, error: process.env.MOCK_NO_ACTIONS ? 'T3 Code is not running' : null } },
    machines: machinesShown(),
    warnings: process.env.MOCK_WARN ? ['Could not read run history: no such column "queueHeld" (T3 Code may have changed its database).'] : [],
    integrations,
    myTickets: MY_TICKETS,
    titles: { enabled: data.board.autoTitle?.enabled !== false, waiting: data.board.autoTitle?.caughtUp ? 0 : 6 },
    projects: [...PROJECTS, CLAUDE_PROJECT].map((project) => ({ ...project, machineId: ENVIRONMENT_ID })),
    models: RECENT_MODELS,
    threads: threads.filter((thread) => !(senderGone && isClaude(thread) && thread.key === 'claude-3')).map(publicThread),
    board: boardView(),
    viewer: { machineId: process.env.MOCK_VIEWER === 'far' ? MACHINES[1].id : ENVIRONMENT_ID },
  };
}

const QUESTIONS = {
  retry: [{
    header: 'Retry policy',
    question: 'Which retry policy should the webhook sender use?',
    options: [
      { label: 'Exponential backoff', description: 'Start at 1 s, double each time, give up after 5 tries.' },
      { label: 'Fixed delay', description: 'Retry every 30 s for 10 minutes.' },
      { label: 'No retries', description: 'Report the failure and let the caller decide.' },
    ],
  }],
  icons: [{
    header: 'Icon style',
    question: 'Outline or filled icons for the settings rows?',
    options: [{ label: 'Outline', description: 'Matches the tab bar.' }, { label: 'Filled', description: 'Easier to see at small sizes.' }],
  }],
  pricing: [
    { header: 'Default', question: 'Show yearly prices by default?', options: [{ label: 'Yearly', description: '' }, { label: 'Monthly', description: '' }] },
    { header: 'Currency', question: 'Which currencies should the switch offer?', options: [{ label: 'USD and EUR', description: '' }, { label: 'USD only', description: '' }] },
  ],
};

function timelineItem(thread, index, total) {
  const seed = Number(thread.id.slice(3)) * 1000 + index;
  const random = seededRandom(seed);
  const fromEnd = total - 1 - index;
  const at = new Date(Date.parse(thread.lastActivityAt) - fromEnd * 3 * MIN).toISOString();
  const base = { ordinal: (index + 1) * 10 + 7, at };
  if (fromEnd === 0) {
    if (thread.status === 'input' || thread.status === 'approval') return { ...base, kind: 'question', text: thread.needsMe?.question ?? 'Waiting for your answer' };
    if (thread.lastError) return { ...base, kind: 'error', text: thread.lastError };
    if (thread.lastIsUser) return { ...base, kind: 'user', text: thread.lastUserText };
    return { ...base, kind: 'assistant', text: thread.lastAssistantText };
  }
  if (fromEnd === 1 && !thread.lastIsUser && !thread.lastError) return { ...base, kind: 'tools', text: '', tools: TOOL_SETS[seed % TOOL_SETS.length] };
  const slot = index % 7;
  if (slot === 0) return { ...base, kind: 'user', text: USER_LINES[Math.floor(random() * USER_LINES.length)] };
  if (slot === 2 || slot === 4) return { ...base, kind: 'tools', text: '', tools: TOOL_SETS[Math.floor(random() * TOOL_SETS.length)] };
  if (slot === 5 && random() < 0.25) return { ...base, kind: 'notice', text: NOTICES[Math.floor(random() * NOTICES.length)] };
  if (slot === 6 && random() < 0.12) return { ...base, kind: 'error', text: 'Command failed: exit code 1 (the agent retried)' };
  return { ...base, kind: 'assistant', text: ASSISTANT_LINES[Math.floor(random() * ASSISTANT_LINES.length)] };
}

function timelineFor(thread, before) {
  const total = Math.min(thread.itemCount, 200);
  const items = [];
  for (let index = 0; index < total; index += 1) {
    const item = timelineItem(thread, index, total);
    if (before == null || item.ordinal < before) items.push(item);
  }
  return items.slice(-60);
}

function detailView(thread, before) {
  if (isClaude(thread)) return claudeDetail(thread, before);
  const random = seededRandom(Number(thread.id.slice(3)) + 500);
  const total = thread.subagents.total;
  const running = thread.subagents.running;
  const subagents = Array.from({ length: total }, (unused, index) => {
    const live = index < running;
    return {
      title: ['Read the failing tests', 'Search for other callers', 'Draft the migration', 'Check the docs', 'Compare the options', 'Write the summary', 'Measure the baseline', 'Review the diff'][index % 8],
      status: live ? 'running' : 'completed',
      progress: live ? 'Reading files' : 'Finished',
      done: live ? 1 + (index % 3) : 5,
      total: 5,
    };
  });
  return {
    thread: publicThread(thread),
    pendingQuestions: (QUESTIONS[thread.key] ?? []).map((item) => ({ ...item, askedAt: thread.lastActivityAt })),
    timeline: timelineFor(thread, before),
    runs: {
      count: thread.runCount,
      failed: thread.lastError ? 1 + Math.floor(random() * 3) : 0,
      workSeconds: thread.runCount * (120 + Math.floor(random() * 400)),
      lastError: thread.lastError,
    },
    tokens: { input: Math.floor(thread.itemCount * (20000 + random() * 160000)), output: Math.floor(thread.itemCount * (300 + random() * 900)) },
    subagents,
    // The last words in full: an invented longer answer with formatting.
    lastWords: {
      user: thread.lastUserText ? { text: `${thread.lastUserText} Also, keep the old behaviour behind a flag so we can roll back, and tell me what you would test first.`, at: thread.lastUserAt, cut: false } : null,
      agent: thread.lastAssistantText ? { text: `${thread.lastAssistantText}\n\n**What changed**\n\n- the parser now reads the new format\n- the old path stays behind \`LEGACY_PARSE\`\n- two tests added for empty input\n\n**What I would check next**\n\n1. run the nightly job once by hand\n2. compare row counts with yesterday\n\nSee [the pull request](https://github.com/acme/example/pull/1) for the diff.`, at: thread.lastAssistantAt, cut: false } : null,
    },
  };
}

function snippetAround(text, needle) {
  const at = text.toLowerCase().indexOf(needle);
  const from = Math.max(0, at - 50);
  const cut = text.slice(from, from + 160);
  return (from > 0 ? '…' : '') + cut + (from + 160 < text.length ? '…' : '');
}

function search(query) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits = [];
  for (const thread of data.threads) {
    if (thread.title.toLowerCase().includes(q)) {
      hits.push({ threadId: thread.id, title: thread.title, role: 'title', at: thread.lastActivityAt, snippet: thread.title.slice(0, 160) });
    }
  }
  const tokens = q.split(/\s+/).filter((token) => token.length >= 3);
  if (tokens.length) {
    for (const thread of data.threads) {
      for (const [role, text, at] of [['user', thread.lastUserText, thread.lastUserAt], ['assistant', thread.lastAssistantText, thread.lastAssistantAt]]) {
        if (!text) continue;
        const lower = text.toLowerCase();
        if (tokens.every((token) => lower.includes(token))) {
          hits.push({ threadId: thread.id, title: thread.title, role, at, snippet: snippetAround(text, tokens[0]) });
        }
      }
    }
  }
  return hits.slice(0, 40);
}

// ---------- writes (same rules as server/store.mjs) ----------

const TICKET = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;
const COLOR = /^(#[0-9a-fA-F]{3,8}|[a-z][a-z0-9-]{0,23})$/;
const MAX_DEPTH = 6;

function fail(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function newId(prefix) {
  const taken = new Set([...data.board.folders, ...data.board.notes, ...data.board.stages].map((item) => item.id));
  for (;;) {
    const id = prefix + Math.random().toString(16).slice(2, 8);
    if (!taken.has(id)) return id;
  }
}

function cleanName(value, what, max) {
  if (typeof value !== 'string') throw fail(`${what} must be text`);
  const name = value.replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > max) throw fail(`${what} must be 1 to ${max} characters`);
  return name;
}

function findFolder(id) {
  const folder = data.board.folders.find((item) => item.id === id);
  if (!folder) throw fail('folder not found', 404);
  return folder;
}

function liveParent(parentId) {
  if (parentId === null) return null;
  const parent = data.board.folders.find((item) => item.id === parentId);
  if (!parent) throw fail('parent folder does not exist');
  if (parent.deletedAt) throw fail('parent folder is deleted');
  return parent;
}

function depthOf(id) {
  let depth = 0;
  const seen = new Set();
  while (id != null && !seen.has(id)) {
    const folder = data.board.folders.find((item) => item.id === id);
    if (!folder) break;
    seen.add(id);
    depth += 1;
    id = folder.parentId;
  }
  return depth;
}

function heightOf(id, seen = new Set()) {
  if (seen.has(id)) return 0;
  seen.add(id);
  const kids = data.board.folders.filter((item) => item.parentId === id);
  return 1 + Math.max(0, ...kids.map((kid) => heightOf(kid.id, seen)));
}

function isInside(id, ancestorId) {
  const seen = new Set();
  while (id != null && !seen.has(id)) {
    if (id === ancestorId) return true;
    seen.add(id);
    id = data.board.folders.find((item) => item.id === id)?.parentId ?? null;
  }
  return false;
}

function nextOrder(parentId, exceptId) {
  const orders = data.board.folders
    .filter((item) => item.parentId === parentId && !item.deletedAt && item.id !== exceptId)
    .map((item) => item.order);
  return orders.length ? Math.max(...orders) + 1 : 0;
}

function checkDepth(depth) {
  if (depth > MAX_DEPTH) throw fail(`folders can be nested at most ${MAX_DEPTH} levels deep`);
}

function createFolder(body) {
  const name = cleanName(body?.name, 'folder name', 64);
  const parentId = body?.parentId ?? null;
  const parent = liveParent(parentId);
  checkDepth((parent ? depthOf(parent.id) : 0) + 1);
  data.board.folders.push({ id: newId('f_'), parentId, name, color: null, icon: null, order: nextOrder(parentId, null), createdAt: isoNow(), deletedAt: null });
}

function updateFolder(id, patch) {
  if (!patch || typeof patch !== 'object') throw fail('folder patch must be an object');
  const folder = findFolder(id);
  if (folder.deletedAt) throw fail('folder is deleted; restore it first');
  if (patch.name !== undefined) folder.name = cleanName(patch.name, 'folder name', 64);
  if (patch.color !== undefined) {
    if (patch.color !== null && (typeof patch.color !== 'string' || !COLOR.test(patch.color))) throw fail('color must be null, a hex colour like #aabbcc or a short lower-case name');
    folder.color = patch.color;
  }
  if (patch.icon !== undefined) {
    if (patch.icon !== null && (typeof patch.icon !== 'string' || patch.icon.length > 16 || /[\x00-\x7f]/.test(patch.icon.replace(/^none$/, '')))) throw fail("icon must be null, 'none' or one emoji");
    folder.icon = patch.icon;
  }
  if (patch.parentId !== undefined && patch.parentId !== folder.parentId) {
    const parent = liveParent(patch.parentId);
    if (parent && isInside(parent.id, folder.id)) throw fail('a folder cannot be moved into itself or one of its own subfolders');
    checkDepth((parent ? depthOf(parent.id) : 0) + heightOf(folder.id));
    folder.parentId = patch.parentId;
    folder.order = nextOrder(patch.parentId, folder.id);
  }
  if (patch.order !== undefined) {
    if (typeof patch.order !== 'number' || !Number.isFinite(patch.order)) throw fail('order must be a number');
    folder.order = patch.order;
  }
}

function folderList(value) {
  if (value === null) return [];
  if (!Array.isArray(value) || value.some((id) => !data.board.folders.some((item) => item.id === id))) throw fail('folder ids must be a list of existing folder ids');
  return [...new Set(value)];
}

const THREAD_FIELDS = {
  folderId(value) {
    if (value === null) return null;
    const folder = data.board.folders.find((item) => item.id === value);
    if (!folder) throw fail('folderId must be an existing folder id or null');
    if (folder.deletedAt) throw fail('that folder is deleted');
    return value;
  },
  folderIds: (value) => folderList(value),
  addFolderIds: (value) => folderList(value),
  removeFolderIds: (value) => folderList(value),
  stage(value) {
    if (value === null) return null;
    if (!data.board.stages.some((stage) => stage.id === value)) throw fail('stage must be an existing stage id or null');
    return value;
  },
  stageOrder(value) {
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 1e9) throw fail('stageOrder must be a number');
    return value;
  },
  nextAction(value) {
    if (value === null) return null;
    if (typeof value !== 'string') throw fail('nextAction must be text or null');
    const text = value.replace(/\s+/g, ' ').trim();
    if (text.length > 500) throw fail('nextAction must be at most 500 characters');
    return text || null;
  },
  hidden(value) {
    if (value === null) return false;
    if (typeof value !== 'boolean') throw fail('hidden must be true, false or null');
    return value;
  },
  remindAt(value) {
    if (value === null) return null;
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(ms)) throw fail('remindAt must be a date and time or null');
    return new Date(ms).toISOString();
  },
  importance(value) {
    if (value === null) return 0;
    if (![0, 1, 2, 3].includes(value)) throw fail('importance must be 0, 1, 2, 3 or null');
    return value;
  },
  urgent(value) {
    if (value === null) return false;
    if (typeof value !== 'boolean') throw fail('urgent must be true, false or null');
    return value;
  },
  dueAt(value) {
    if (value === null) return null;
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(ms)) throw fail('dueAt must be a date and time or null');
    return new Date(ms).toISOString();
  },
  starredAt(value) {
    if (value === null) return null;
    const ms = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(ms)) throw fail('starredAt must be a date and time or null');
    return new Date(ms).toISOString();
  },
  tickets(value) {
    if (value === null) return [];
    if (!Array.isArray(value) || value.length > 20) throw fail('tickets must be a list of up to 20 ticket ids');
    for (const id of value) if (typeof id !== 'string' || !TICKET.test(id)) throw fail('a ticket id must look like ABC-123');
    return [...new Set(value)];
  },
};

function patchThreads(body) {
  const ids = body?.ids;
  const patch = body?.patch;
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string' || !id)) throw fail('ids must be a non-empty list of thread ids');
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw fail('thread patch must be an object');
  const clean = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!THREAD_FIELDS[key]) throw fail(`unknown field "${key.slice(0, 40)}" in thread patch`);
    if (value !== undefined) clean[key] = THREAD_FIELDS[key](value);
  }
  if (Object.keys(clean).length === 0) throw fail('thread patch is empty');
  const { addFolderIds, removeFolderIds, ...fields } = clean;
  for (const id of new Set(ids)) {
    const before = data.board.threads[id] ?? { folderId: null, folderIds: [], stage: null, stageOrder: null, nextAction: null, hidden: false, tickets: [], remindAt: null, importance: 0, urgent: false, dueAt: null, updatedAt: null };
    let folderIds = before.folderIds ?? (before.folderId ? [before.folderId] : []);
    if ('folderIds' in clean) folderIds = clean.folderIds;
    else if ('folderId' in clean) folderIds = clean.folderId === null ? [] : [clean.folderId];
    else {
      if (removeFolderIds) folderIds = folderIds.filter((item) => !removeFolderIds.includes(item));
      if (addFolderIds) folderIds = [...folderIds, ...addFolderIds.filter((item) => !folderIds.includes(item))];
    }
    data.board.threads[id] = { ...before, ...fields, folderIds, folderId: folderIds[0] ?? null, updatedAt: isoNow() };
  }
  syncManualTickets(ids);
}

// Tickets attached by hand show up on the thread, as the real server does after asking Linear.
function syncManualTickets(ids) {
  for (const id of ids) {
    const thread = data.threads.find((item) => item.id === id);
    if (!thread) continue;
    const manual = data.board.threads[id]?.tickets ?? [];
    thread.tickets = thread.tickets.filter((item) => item.source !== 'manual' || manual.includes(item.id));
    for (const ticketId of manual) {
      if (thread.tickets.some((item) => item.id === ticketId)) continue;
      thread.tickets.push({
        id: ticketId, source: 'manual', title: 'Ticket attached by hand', url: `https://linear.app/acme/issue/${ticketId}`,
        stateName: 'Todo', stateType: 'unstarted', assignee: 'Sam Rivers',
      });
    }
  }
}

function findNote(id) {
  const found = data.board.notes.find((item) => item.id === id);
  if (!found) throw fail('note not found', 404);
  return found;
}

function cleanNoteText(value) {
  if (typeof value !== 'string') throw fail('note text must be text');
  const text = value.trim();
  if (text.length < 1 || text.length > 20000) throw fail('note text must be 1 to 20000 characters');
  return text;
}

function addNote(body) {
  if (typeof body?.threadId !== 'string' || !body.threadId) throw fail('thread id must be a non-empty string of up to 200 characters');
  const text = cleanNoteText(body.text);
  const at = isoNow();
  data.board.notes.push({ id: newId('n_'), threadId: body.threadId, text, done: false, createdAt: at, updatedAt: at, deletedAt: null });
}

function updateNote(id, patch) {
  const found = findNote(id);
  if (found.deletedAt) throw fail('note is deleted');
  if (patch?.text !== undefined) found.text = cleanNoteText(patch.text);
  if (patch?.done !== undefined) {
    if (typeof patch.done !== 'boolean') throw fail('done must be true or false');
    found.done = patch.done;
  }
  found.updatedAt = isoNow();
}

function setStack(body) {
  const items = body?.items;
  if (!Array.isArray(items) || items.length > 200) throw fail('stack must be a list of up to 200 tasks');
  const before = new Map((data.board.stack ?? []).map((item) => [item.id, item]));
  data.board.stack = items.map((raw) => {
    if (!['todo', 'thread', 'ticket'].includes(raw?.kind)) throw fail('kind must be todo, thread or ticket');
    if (raw.kind === 'todo' && !String(raw.text ?? '').trim()) throw fail('a to-do needs its text');
    if (raw.kind === 'thread' && !raw.threadId) throw fail('a session task needs its threadId');
    if (raw.kind === 'ticket' && !TICKET.test(String(raw.ticketId ?? ''))) throw fail('a ticket id must look like ABC-123');
    const id = before.has(raw.id) || /^k_[a-z0-9]{4,20}$/.test(raw.id ?? '') ? raw.id : newId('k_');
    return { id, kind: raw.kind, text: raw.text ?? null, threadId: raw.threadId ?? null, ticketId: raw.ticketId ?? null, createdAt: before.get(raw.id)?.createdAt ?? isoNow(), doneAt: raw.doneAt ?? null, parentId: raw.parentId ?? null };
  });
}

function setStages(body) {
  const stages = body?.stages;
  if (!Array.isArray(stages)) throw fail('stages must be a list');
  if (stages.length > 20) throw fail('at most 20 stages');
  const known = new Set(data.board.stages.map((stage) => stage.id));
  const used = new Set();
  const names = new Set();
  const next = stages.map((stage) => {
    const name = cleanName(stage?.name, 'stage name', 40);
    if (names.has(name.toLowerCase())) throw fail(`two stages are named "${name}"`);
    names.add(name.toLowerCase());
    if (stage.id == null) return { id: newId('s_'), name };
    if (!known.has(stage.id)) throw fail('unknown stage id; leave id out to add a stage');
    if (used.has(stage.id)) throw fail('the same stage id is listed twice');
    used.add(stage.id);
    return { id: stage.id, name };
  });
  data.board.stages = next;
  const kept = new Set(next.map((stage) => stage.id));
  for (const entry of Object.values(data.board.threads)) {
    if (entry.stage !== null && !kept.has(entry.stage)) Object.assign(entry, { stage: null, stageOrder: null, updatedAt: isoNow() });
  }
}

function deleteFolder(id) {
  const folder = findFolder(id);
  folder.deletedAt = folder.deletedAt ?? isoNow();
}

function deleteNote(id) {
  const found = findNote(id);
  found.deletedAt = found.deletedAt ?? isoNow();
}

function refreshIntegrations() {
  integrations.linear.refreshedAt = isoNow();
  if (integrations.github.ok) integrations.github.refreshedAt = isoNow();
  return 'integrations';
}

// Settle and unsettle: the real server asks T3 Code; here the made-up sessions just change section.
function organizeThreads(body) {
  const { ids, action, title } = body ?? {};
  if (!['settle', 'unsettle', 'rename', 'retitle', 'pin', 'unpin'].includes(action)) throw fail('action must be settle, unsettle, rename, retitle, pin or unpin');
  if (action === 'rename' && !String(title ?? '').trim()) throw fail('a new name is needed');
  if (!Array.isArray(ids) || ids.length === 0) throw fail('ids must be a non-empty list');
  // A Claude Code chat takes Settle and Unsettle only (the real board keeps that mark in board.json).
  if (!['settle', 'unsettle'].includes(action) && ids.some((id) => isClaude(data.threads.find((item) => item.id === id)))) throw fail(CLAUDE_REFUSAL);
  const done = [];
  const failed = [];
  const reasons = {};
  // Another computer's T3 Code sessions: settle and unsettle only, and only while its sender can (see machinesShown).
  const farT3 = (thread) => thread && !isClaude(thread) && machineOf(thread).local === false;
  if (!['settle', 'unsettle'].includes(action) && ids.some((id) => farT3(data.threads.find((item) => item.id === id)))) throw fail('that session lives on another computer; change it in T3 Code there');
  const farWhy = machinesShown()[1]?.settle?.ok ? null : machinesShown()[1]?.settle?.why;
  for (const id of new Set(ids)) {
    const thread = data.threads.find((item) => item.id === id);
    if (!thread) { failed.push(id); continue; }
    if (farT3(thread) && farWhy) { failed.push(id); reasons[id] = farWhy; continue; }
    // Like T3 Code: a session still running something is not settled.
    if (action === 'settle' && laneOf(thread) === 'working') {
      failed.push(id);
      reasons[id] = `Thread ${id} is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.`;
      continue;
    }
    if (action === 'rename') thread.title = String(title).replace(/\s+/g, ' ').trim().slice(0, 200);
    else if (action === 'pin' || action === 'unpin') { thread.pinned = action === 'pin'; if (thread.section === 'pinned' && action === 'unpin') thread.section = 'active'; }
    else if (action === 'retitle') thread.title = `${thread.title.replace(/ \(new title\)$/, '')} (new title)`;
    else {
      thread.section = action === 'settle' ? 'settled' : 'active';
      thread.settledAt = action === 'settle' ? isoNow() : null;
      thread.lane = laneOf(thread);
      if (isClaude(thread)) thread.claude = { ...thread.claude, settle: action === 'settle' ? 'settled' : 'open' };
    }
    done.push(id);
  }
  dataVersion += 1;
  return Object.keys(reasons).length ? { action, done, failed, reasons } : { action, done, failed };
}

// [method, path, handler(pathParts, body)]; a handler may return what changed (default "board").
const WRITES = [
  ['POST', /^\/api\/folders$/, (parts, body) => createFolder(body)],
  ['PATCH', /^\/api\/folders\/([^/]+)$/, ([id], body) => updateFolder(id, body)],
  ['DELETE', /^\/api\/folders\/([^/]+)$/, ([id]) => deleteFolder(id)],
  ['POST', /^\/api\/folders\/([^/]+)\/restore$/, ([id]) => { findFolder(id).deletedAt = null; }],
  ['PATCH', /^\/api\/threads\/meta$/, (parts, body) => patchThreads(body)],
  ['POST', /^\/api\/notes$/, (parts, body) => addNote(body)],
  ['PATCH', /^\/api\/notes\/([^/]+)$/, ([id], body) => updateNote(id, body)],
  ['DELETE', /^\/api\/notes\/([^/]+)$/, ([id]) => deleteNote(id)],
  ['PUT', /^\/api\/stages$/, (parts, body) => setStages(body)],
  ['PUT', /^\/api\/stack$/, (parts, body) => setStack(body)],
  ['PUT', /^\/api\/titles$/, (parts, body) => { data.board.autoTitle = { ...(data.board.autoTitle ?? {}), enabled: body?.enabled !== false }; }],
  ['PUT', /^\/api\/prompts$/, (parts, body) => { data.board.prompts = Array.isArray(body?.items) ? body.items.map((item) => ({ ...item, id: item.id ?? newId('p_') })) : null; }],
  ['POST', /^\/api\/refresh$/, () => refreshIntegrations()],
];

// ---------- live updates ----------

const clients = new Set();

function broadcast(what) {
  const frame = `event: changed\ndata: ${JSON.stringify({ what })}\n\n`;
  for (const res of clients) res.write(frame);
}

const FLIPPERS = ['pay-tests', 'feed-index', 'offline', 'terraform', 'a11y-signup', 'cli-errors', 'charts-size', 'standup'];
let flipRound = 0;

// Every round a few sessions change state, so the page's live refresh can be seen.
function flipSome() {
  for (let i = 0; i < 3; i += 1) {
    const thread = data.threads.find((item) => item.key === FLIPPERS[(flipRound * 3 + i) % FLIPPERS.length]);
    if (!thread) continue;
    const working = thread.status === 'working';
    thread.status = working ? 'ready' : 'working';
    thread.unread = working;
    thread.lastActivityAt = isoNow();
    thread.updatedAt = thread.lastActivityAt;
    thread.lastRun = { status: working ? 'completed' : 'running', requestedAt: thread.lastActivityAt, completedAt: working ? thread.lastActivityAt : null };
    thread.lane = laneOf(thread);
  }
  flipRound += 1;
  dataVersion += 1;
  broadcast('t3');
}

// ---------- http ----------

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      text += chunk;
      if (text.length > 1e6) reject(fail('request body is too large', 413));
    });
    req.on('end', () => {
      if (!text) return resolve(undefined);
      try { resolve(JSON.parse(text)); } catch { reject(fail('request body is not valid JSON')); }
    });
    req.on('error', reject);
  });
}

function serveFile(res, urlPath) {
  const relative = decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath);
  const file = path.resolve(PUBLIC_DIR, `.${relative}`);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, content) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(content);
  });
}

function openEvents(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(': connected\n\n');
  clients.add(res);
  req.on('close', () => clients.delete(res));
}

function match(pathname, pattern) {
  const found = pattern.exec(pathname);
  return found ? found.slice(1).map(decodeURIComponent) : null;
}

async function handleWrite(req, res, pathname) {
  if (req.headers['x-t3-board'] !== '1') return sendJson(res, 403, { error: 'missing x-t3-board header' });
  const origin = req.headers.origin;
  if (origin && origin !== `http://${req.headers.host}`) return sendJson(res, 403, { error: 'wrong origin' });
  const body = await readBody(req);
  const method = req.method;

  if (method === 'POST' && pathname === '/mock/fail-next') {
    failNext = true;
    return sendJson(res, 200, { ok: true });
  }
  if (failNext) {
    failNext = false;
    return sendJson(res, 500, { error: 'The mock was asked to fail this call' });
  }

  if (method === 'POST' && pathname === '/api/senders/code') {
    return sendJson(res, 200, { code: 'M4RT9KQ2ZB7W', minutes: 10, command: senderCommand('desk-mac.example.ts.net', 'M4RT9KQ2ZB7W') });
  }
  if (method === 'DELETE' && pathname === `/api/senders/${MACHINES[1].id}`) {
    senderGone = true;
    sendJson(res, 200, { removed: true });
    broadcast('t3');
    return;
  }
  if (method === 'POST' && pathname === '/api/pair/new') {
    return sendJson(res, 200, { code: 'K7QPM2XDH4NA', minutes: 10 });
  }
  if (method === 'POST' && pathname === '/api/titles/catch-up') {
    data.board.autoTitle = { ...(data.board.autoTitle ?? {}), caughtUp: true };
    sendJson(res, 200, { asked: 6, done: 6, failed: 0, left: 0 });
    broadcast('board');
    return;
  }
  if (method === 'POST' && pathname === '/api/threads/send') {
    // Invented: the "agent" answers at once with a short status, so the page can be looked at.
    const { ids, message } = body ?? {};
    if (!String(message ?? '').trim()) throw fail('a message is needed');
    if ((ids ?? []).some((id) => isClaude(data.threads.find((item) => item.id === id)))) throw fail(CLAUDE_REFUSAL);
    const done = [];
    for (const id of new Set(ids ?? [])) {
      const thread = data.threads.find((item) => item.id === id);
      if (!thread) continue;
      thread.lastUserText = String(message).slice(0, 600);
      thread.lastUserAt = isoNow();
      thread.lastAssistantText = 'Going on: the PR is open, checks pass, one review comment is left. Left: answer it and rebase. Next: I fix the comment now. From you: nothing.';
      thread.lastAssistantAt = isoNow();
      thread.lastActivityAt = isoNow();
      done.push(id);
    }
    dataVersion += 1;
    sendJson(res, 200, { action: 'send', done, failed: [] });
    broadcast('t3');
    return;
  }
  if (method === 'POST' && pathname === '/api/bug') {
    // Invented: as if a T3 Code session started on the bug.
    if (!String(body?.text ?? '').trim()) throw fail('say what went wrong');
    lastBug = body;
    sendJson(res, 200, { action: 'start', threadId: 'th-bug', openUrl: 't3code://threads/mock-0000-environment/th-bug' });
    return;
  }
  if (method === 'GET' && pathname === '/api/last-bug') { sendJson(res, 200, lastBug); return; }
  if (method === 'POST' && pathname === '/api/threads/start') {
    // Invented: a new working session in the chosen project, as `t3 thread start` would make.
    const { projectId, message, title, base, provider, model } = body ?? {};
    const project = PROJECTS.find((item) => item.id === projectId);
    if (!project) throw fail('unknown project');
    if ((provider || model) && !RECENT_MODELS.some((item) => item.provider === provider && item.model === model)) throw fail('unknown model');
    if (!String(message ?? '').trim()) throw fail('a message is needed');
    const name = String(title ?? '').trim() || String(message).trim().split('\n')[0].slice(0, 80);
    const thread = buildThread({ k: `new-${data.threads.length}`, p: projectId.slice(2), title: name, status: 'working', ago: 0, age: 0, lastIsUser: true }, data.threads.length, () => null);
    thread.lastUserText = String(message).trim().slice(0, 600);
    if (base) thread.worktreePath = `/Users/demo/.t3/worktrees/${project.title}/${slug(name)}`;
    data.threads.push(thread);
    dataVersion += 1;
    sendJson(res, 200, { action: 'start', threadId: thread.id });
    broadcast('t3');
    return;
  }
  if (method === 'POST' && pathname === '/api/threads/organize') {
    const result = organizeThreads(body);
    sendJson(res, 200, result);
    broadcast('t3');
    return;
  }
  const route = WRITES.find(([verb, pattern]) => verb === method && pattern.test(pathname));
  if (!route) return sendJson(res, 404, { error: 'not found' });
  const what = route[2](match(pathname, route[1]), body) ?? 'board';
  sendJson(res, 200, boardView());
  broadcast(what);
}

function handleRead(req, res, url) {
  const { pathname } = url;
  if (pathname === '/api/state') return sendJson(res, 200, stateView());
  if (pathname === '/api/events') return openEvents(req, res);
  if (pathname === '/api/search') return sendJson(res, 200, search(url.searchParams.get('q') ?? ''));
  const [threadId] = match(pathname, /^\/api\/threads\/([^/]+)$/) ?? [];
  if (threadId) {
    const thread = data.threads.find((item) => item.id === threadId);
    if (!thread) return sendJson(res, 404, { error: 'thread not found' });
    const before = url.searchParams.has('before') ? Number(url.searchParams.get('before')) : null;
    return sendJson(res, 200, detailView(thread, Number.isFinite(before) ? before : null));
  }
  if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' });
  return serveFile(res, pathname);
}

const server = http.createServer((req, res) => {
  const port = server.address().port;
  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) {
    return sendJson(res, 403, { error: 'forbidden host' });
  }
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'GET' || req.method === 'HEAD') return handleRead(req, res, url);
  handleWrite(req, res, url.pathname).catch((err) => sendJson(res, err.status ?? 500, { error: err.message }));
});

server.listen(PORT, HOST, () => {
  console.log(`t3-board mock (invented data) on http://${HOST}:${server.address().port}`);
});

const keepAlive = setInterval(() => { for (const res of clients) res.write(': keep-alive\n\n'); }, 20000);
const flipper = FLIP_MS > 0 ? setInterval(flipSome, FLIP_MS) : null;

function shutdown() {
  clearInterval(keepAlive);
  if (flipper) clearInterval(flipper);
  for (const res of clients) res.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
