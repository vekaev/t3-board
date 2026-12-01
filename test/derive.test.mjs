import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  deriveThread,
  maskSecrets,
  buildTicketRegex,
  extractTicketIds,
  prRollup,
  timeLabel,
  normalisePr,
} from '../server/derive.mjs';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const MINUTE = 60_000;
const ago = (minutes) => new Date(NOW - minutes * MINUTE).toISOString();

function raw(overrides = {}) {
  return {
    id: 'thread-1',
    projectId: 'project-1',
    title: 'Tidy the bakery page',
    createdAt: ago(5000),
    updatedAt: ago(100),
    branch: 'main',
    worktreePath: null,
    model: 'claude-fixture-1',
    parentThreadId: null,
    rootThreadId: null,
    relationship: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    lastVisitedAt: null,
    pullRequests: [],
    runStatus: null,
    runRequestedAt: null,
    runStartedAt: null,
    runCompletedAt: null,
    runFailureClass: null,
    liveRunStatus: null,
    liveRunRequestedAt: null,
    oldestQueuedAt: null,
    runCount: 0,
    pendingInputCount: 0,
    pendingApprovalCount: 0,
    pendingQuestion: null,
    itemCount: 0,
    lastItemAt: null,
    pendingBackgroundCount: 0,
    subagentTotal: 0,
    subagentLive: 0,
    lastUserText: null,
    lastUserAt: null,
    lastAssistantText: null,
    lastAssistantTail: null,
    lastAssistantAt: null,
    ...overrides,
  };
}

const completedRun = (overrides = {}) => ({
  runStatus: 'completed', runRequestedAt: ago(120), runStartedAt: ago(120), runCompletedAt: ago(110), runCount: 1, ...overrides,
});
const runningRun = (requestedAgo, overrides = {}) => ({
  runStatus: 'running', runRequestedAt: ago(requestedAgo), runStartedAt: ago(requestedAgo),
  liveRunStatus: 'running', liveRunRequestedAt: ago(requestedAgo), runCount: 1, ...overrides,
});
const derive = (overrides) => deriveThread(raw(overrides), { now: NOW, environmentId: 'env-1' });
const pr = (overrides = {}) => ({
  repository: 'acme/shop', number: 1, url: `https://github.com/acme/shop/pull/${overrides.number ?? 1}`, source: 'created',
  title: 'Change', state: 'open', isDraft: 0, checksState: 'passing', reviewDecision: null, mergeability: 'mergeable',
  headBranch: 'sam/change', syncedAt: ago(600), ...overrides,
});

describe('status', () => {
  test('approval: a pending request that is not user_input wins over everything', () => {
    assert.equal(derive({ ...runningRun(5), pendingApprovalCount: 1, pendingInputCount: 1 }).status, 'approval');
  });

  test('input: a pending user_input request, even while a run is live', () => {
    assert.equal(derive({ ...runningRun(5), pendingInputCount: 1 }).status, 'input');
    assert.equal(derive({ ...completedRun(), pendingInputCount: 1 }).status, 'input');
  });

  test('no pending request: not approval and not input', () => {
    assert.equal(derive(completedRun()).status, 'ready');
  });

  test('working: the newest live run is preparing, starting, running or waiting', () => {
    for (const status of ['preparing', 'starting', 'running', 'waiting']) {
      assert.equal(derive({ ...completedRun(), liveRunStatus: status, liveRunRequestedAt: ago(1) }).status, 'working', status);
    }
  });

  test('working: the presented run is queued (a held queued run is never presented)', () => {
    assert.equal(derive({ runStatus: 'queued', runRequestedAt: ago(2), oldestQueuedAt: ago(2), runCount: 1 }).status, 'working');
    assert.equal(derive({ ...completedRun(), oldestQueuedAt: ago(2), runCount: 2 }).status, 'ready');
  });

  test('waiting: the run ended but subagents or background items are still live', () => {
    assert.equal(derive({ ...completedRun(), subagentLive: 1, subagentTotal: 2 }).status, 'waiting');
    assert.equal(derive({ ...completedRun({ runStatus: 'cancelled' }), pendingBackgroundCount: 1 }).status, 'waiting');
  });

  test('waiting does not apply to a failed run or to a thread with nothing live', () => {
    assert.equal(derive({ ...completedRun({ runStatus: 'failed' }), subagentLive: 1 }).status, 'failed');
    assert.equal(derive({ ...completedRun(), subagentLive: 0, subagentTotal: 3 }).status, 'ready');
  });

  test('limited: failed with error class usage_limit; failed otherwise', () => {
    assert.equal(derive(completedRun({ runStatus: 'failed', runFailureClass: 'usage_limit' })).status, 'limited');
    assert.equal(derive(completedRun({ runStatus: 'failed', runFailureClass: 'provider_error' })).status, 'failed');
    assert.equal(derive(completedRun({ runStatus: 'failed', runFailureClass: null })).status, 'failed');
  });

  test('ready: completed, interrupted, cancelled and rolled_back', () => {
    for (const status of ['completed', 'interrupted', 'cancelled', 'rolled_back']) {
      assert.equal(derive(completedRun({ runStatus: status })).status, 'ready', status);
    }
  });

  test('idle: no run at all, and only then', () => {
    assert.equal(derive({}).status, 'idle');
    assert.notEqual(derive(completedRun()).status, 'idle');
  });
});

describe('section', () => {
  test('snoozed > settled > pinned > active', () => {
    const all = { snoozedUntil: ago(-60), settledOverride: 'settled', pinnedAt: ago(10) };
    assert.equal(derive(all).section, 'snoozed');
    assert.equal(derive({ ...all, snoozedUntil: null }).section, 'settled');
    assert.equal(derive({ pinnedAt: ago(10) }).section, 'pinned');
    assert.equal(derive({}).section, 'active');
  });

  test('a snooze that is over no longer counts', () => {
    assert.equal(derive({ snoozedUntil: ago(1) }).section, 'active');
    assert.equal(derive({ snoozedUntil: ago(1), pinnedAt: ago(10) }).section, 'pinned');
  });

  test('only settledOverride "settled" settles a thread', () => {
    assert.equal(derive({ settledOverride: 'active', settledAt: ago(10) }).section, 'active');
    assert.equal(derive({ settledOverride: null, settledAt: ago(10) }).section, 'active');
  });
});

describe('unread', () => {
  test('ready, visited before, and the run completed after the last visit', () => {
    assert.equal(derive({ ...completedRun(), lastVisitedAt: ago(200) }).unread, true);
  });

  test('not unread: never visited, visited after the run, or not ready', () => {
    assert.equal(derive({ ...completedRun(), lastVisitedAt: null }).unread, false);
    assert.equal(derive({ ...completedRun(), lastVisitedAt: ago(5) }).unread, false);
    assert.equal(derive({ ...completedRun({ runStatus: 'failed' }), lastVisitedAt: ago(200) }).unread, false);
    assert.equal(derive({ ...completedRun(), lastVisitedAt: ago(200), pendingInputCount: 1 }).unread, false);
  });
});

describe('lastActivityAt', () => {
  test('the newest of the last real user message and the run times', () => {
    assert.equal(derive({ ...completedRun(), lastUserAt: ago(30), updatedAt: ago(1) }).lastActivityAt, ago(30));
    assert.equal(derive({ ...completedRun(), lastUserAt: ago(300), updatedAt: ago(1) }).lastActivityAt, ago(110));
  });

  test('falls back to updatedAt when there is no message and no run', () => {
    assert.equal(derive({ updatedAt: ago(77) }).lastActivityAt, ago(77));
  });
});

describe('stuck', () => {
  test('running for over an hour with no turn item in the last 30 minutes', () => {
    assert.deepEqual(derive({ ...runningRun(180), lastItemAt: ago(120) }).stuck, { reason: 'running with no progress for 2h' });
    assert.deepEqual(derive({ ...runningRun(90), lastItemAt: null }).stuck, { reason: 'running with no progress for 1h' });
  });

  test('not stuck: a long run with a recent item, or a run younger than an hour', () => {
    assert.equal(derive({ ...runningRun(180), lastItemAt: ago(5) }).stuck, null);
    assert.equal(derive({ ...runningRun(50), lastItemAt: ago(45) }).stuck, null);
  });

  test('a queued run older than an hour', () => {
    assert.deepEqual(derive({ runStatus: 'queued', runRequestedAt: ago(180), oldestQueuedAt: ago(180) }).stuck, { reason: 'queued for 3h' });
    assert.deepEqual(derive({ ...completedRun(), oldestQueuedAt: ago(26 * 60) }).stuck, { reason: 'queued for 1d' });
  });

  test('not stuck: a young queued run, or one waiting behind a run that is making progress', () => {
    assert.equal(derive({ runStatus: 'queued', runRequestedAt: ago(20), oldestQueuedAt: ago(20) }).stuck, null);
    assert.equal(derive({ ...runningRun(100), lastItemAt: ago(2), oldestQueuedAt: ago(90) }).stuck, null);
  });

  test('failed and limited', () => {
    assert.deepEqual(derive(completedRun({ runStatus: 'failed' })).stuck, { reason: 'last run failed' });
    assert.deepEqual(derive(completedRun({ runStatus: 'failed', runFailureClass: 'usage_limit' })).stuck, { reason: 'stopped by the usage limit' });
  });

  test('interrupted, but not cancelled or completed', () => {
    assert.deepEqual(derive(completedRun({ runStatus: 'interrupted' })).stuck, { reason: 'interrupted' });
    assert.equal(derive(completedRun({ runStatus: 'cancelled' })).stuck, null);
    assert.equal(derive(completedRun()).stuck, null);
  });

  test('the last message is yours, newer than the run request, and nothing is running', () => {
    const base = { ...completedRun(), lastAssistantAt: ago(115), lastUserAt: ago(112) };
    assert.deepEqual(derive(base).stuck, { reason: 'your last message got no answer' });
  });

  test('not "no answer": the message started the run, was answered, or a run is live', () => {
    assert.equal(derive({ ...completedRun(), lastUserAt: ago(120), lastAssistantAt: null }).stuck, null);
    assert.equal(derive({ ...completedRun(), lastUserAt: ago(112), lastAssistantAt: ago(111) }).stuck, null);
    assert.equal(derive({ ...runningRun(20), lastUserAt: ago(10), lastAssistantAt: ago(15) }).stuck, null);
    assert.equal(derive({ lastUserAt: ago(10) }).stuck, null);
  });

  test('a settled thread is never stuck', () => {
    for (const row of [completedRun({ runStatus: 'failed' }), completedRun({ runStatus: 'interrupted' }), { ...runningRun(180), lastItemAt: ago(120) }]) {
      assert.equal(derive({ ...row, settledOverride: 'settled' }).stuck, null);
    }
  });
});

describe('needsMe', () => {
  test('approval and input carry the pending question', () => {
    assert.deepEqual(derive({ ...runningRun(5), pendingInputCount: 1, pendingQuestion: 'Which layout?' }).needsMe, { reason: 'asked you a question', question: 'Which layout?' });
    assert.deepEqual(derive({ ...runningRun(5), pendingApprovalCount: 1, pendingQuestion: 'Run the migration' }).needsMe, { reason: 'asked you a question', question: 'Run the migration' });
    assert.equal(derive({ ...runningRun(5), pendingInputCount: 1, pendingQuestion: null }).needsMe.reason, 'asked you a question');
  });

  test('ready and the last assistant message ends on a question', () => {
    const base = { ...completedRun(), lastUserAt: ago(120), lastAssistantAt: ago(111) };
    assert.deepEqual(derive({ ...base, lastAssistantTail: 'I compared both.\n\nWhich one should I keep?' }).needsMe, { reason: 'ended on a question', question: 'Which one should I keep?' });
    assert.deepEqual(derive({ ...base, lastAssistantTail: 'Done.\n\n**Want me to open a PR?**\n\n' }).needsMe, { reason: 'ended on a question', question: 'Want me to open a PR?' });
    assert.equal(derive({ ...base, lastAssistantTail: null, lastAssistantText: 'Shall I continue?' }).needsMe.question, 'Shall I continue?');
  });

  test('not needed: no question, a question that is not the last line, or you already replied', () => {
    const base = { ...completedRun(), lastUserAt: ago(120), lastAssistantAt: ago(111) };
    assert.equal(derive({ ...base, lastAssistantTail: 'All done.' }).needsMe, null);
    assert.equal(derive({ ...base, lastAssistantTail: 'Should I ship it?\n\nI will wait for the checks first.' }).needsMe, null);
    assert.equal(derive({ ...base, lastAssistantTail: 'Should I ship it?', lastUserAt: ago(105) }).needsMe, null);
  });

  test('not needed: the thread is working, failed or settled', () => {
    const tail = { lastAssistantTail: 'Should I ship it?', lastAssistantAt: ago(111), lastUserAt: ago(120) };
    assert.equal(derive({ ...runningRun(5), ...tail }).needsMe, null);
    assert.equal(derive({ ...completedRun({ runStatus: 'failed' }), ...tail }).needsMe, null);
    assert.equal(derive({ ...completedRun(), ...tail, settledOverride: 'settled' }).needsMe, null);
    assert.equal(derive({ ...completedRun(), pendingInputCount: 1, pendingQuestion: 'Which?', settledOverride: 'settled' }).needsMe, null);
  });

  test('the question is masked and cut to 280 characters', () => {
    const secret = ['gh', 'p_', 'abcdefghij0123456789ABCDEFGHIJ012345'].join('');
    const masked = derive({ ...runningRun(5), pendingInputCount: 1, pendingQuestion: `Use ${secret} here?` }).needsMe.question;
    assert.equal(masked, 'Use •••• here?');
    const long = derive({ ...runningRun(5), pendingInputCount: 1, pendingQuestion: 'word '.repeat(200) }).needsMe.question;
    assert.equal(long.length, 280);
  });
});

describe('lane', () => {
  const openPr = { pullRequests: [pr()] };
  const question = { lastAssistantTail: 'Ship it?', lastAssistantAt: ago(111), lastUserAt: ago(120) };

  test('done beats needs-me, stuck, working and review', () => {
    assert.equal(derive({ ...completedRun({ runStatus: 'failed' }), ...openPr, pendingInputCount: 1, settledOverride: 'settled' }).lane, 'done');
  });

  test('needs-me beats stuck', () => {
    assert.equal(derive({ ...completedRun({ runStatus: 'interrupted' }), ...question }).lane, 'needs-me');
    assert.equal(derive({ ...completedRun(), oldestQueuedAt: ago(500), pendingInputCount: 1 }).lane, 'needs-me');
  });

  test('stuck beats working and review', () => {
    assert.equal(derive({ ...runningRun(180), lastItemAt: ago(120), ...openPr }).lane, 'stuck');
    assert.equal(derive({ ...completedRun({ runStatus: 'failed' }), ...openPr }).lane, 'stuck');
  });

  test('working (and waiting) beats review', () => {
    assert.equal(derive({ ...runningRun(5), ...openPr }).lane, 'working');
    assert.equal(derive({ ...completedRun(), subagentLive: 1, ...openPr }).lane, 'working');
  });

  test('review needs at least one open pull request', () => {
    assert.equal(derive({ ...completedRun(), ...openPr }).lane, 'review');
    assert.equal(derive({ ...completedRun(), pullRequests: [pr({ state: 'merged' })] }).lane, 'idle');
    assert.equal(derive({ ...completedRun(), pullRequests: [pr({ source: 'stack-dismissed' })] }).lane, 'idle');
  });

  test('idle is everything else', () => {
    assert.equal(derive(completedRun()).lane, 'idle');
    assert.equal(derive({}).lane, 'idle');
  });
});

describe('pull requests', () => {
  test('T3 spellings are mapped to the contract enums', () => {
    const cases = [
      [{ state: 'open', isDraft: 1, checksState: 'passing', reviewDecision: 'review-required', mergeability: 'mergeable' },
        { state: 'open', isDraft: true, checks: 'passing', review: 'review_required', mergeable: 'mergeable' }],
      [{ state: 'merged', isDraft: 0, checksState: 'failing', reviewDecision: 'approved', mergeability: 'unknown' },
        { state: 'merged', isDraft: false, checks: 'failing', review: 'approved', mergeable: null }],
      [{ state: 'closed', isDraft: 0, checksState: 'pending', reviewDecision: 'changes-requested', mergeability: 'conflicting' },
        { state: 'closed', isDraft: false, checks: 'pending', review: 'changes_requested', mergeable: 'conflicting' }],
      [{ state: 'open', isDraft: 0, checksState: null, reviewDecision: null, mergeability: null },
        { state: 'open', isDraft: false, checks: null, review: null, mergeable: null }],
    ];
    for (const [snapshot, want] of cases) {
      const got = normalisePr(pr(snapshot));
      for (const [key, value] of Object.entries(want)) assert.equal(got[key], value, `${key} of ${JSON.stringify(snapshot)}`);
    }
  });

  test('GitHub spellings are mapped too', () => {
    const got = normalisePr(pr({ state: 'OPEN', isDraft: true, checksState: 'FAILURE', reviewDecision: 'CHANGES_REQUESTED', mergeability: 'CONFLICTING' }));
    assert.deepEqual([got.state, got.isDraft, got.checks, got.review, got.mergeable], ['open', true, 'failing', 'changes_requested', 'conflicting']);
    assert.equal(normalisePr(pr({ checksState: 'SUCCESS', mergeability: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED' })).review, 'review_required');
  });

  test('a thread row becomes contract PRs with live:false', () => {
    const [first] = derive({ pullRequests: [pr({ number: 7, title: 'Seven', headBranch: 'sam/seven' })] }).prs;
    assert.deepEqual(first, {
      repo: 'acme/shop', number: 7, url: 'https://github.com/acme/shop/pull/7', title: 'Seven', state: 'open', isDraft: false,
      checks: 'passing', review: null, mergeable: 'mergeable', headBranch: 'sam/seven', live: false, syncedAt: ago(600),
    });
  });

  test('stack-dismissed links are ignored', () => {
    const thread = derive({ pullRequests: [pr({ number: 1 }), pr({ number: 2, source: 'stack-dismissed', checksState: 'failing' })] });
    assert.deepEqual(thread.prs.map((entry) => entry.number), [1]);
    assert.equal(thread.prRollup.open, 1);
    assert.notEqual(thread.prRollup.tone, 'failing');
  });

  test('prRollup is null without pull requests', () => {
    assert.equal(prRollup([]), null);
    assert.equal(prRollup(undefined), null);
    assert.equal(derive({ pullRequests: [pr({ source: 'stack-dismissed' })] }).prRollup, null);
  });

  const open = (overrides) => normalisePr(pr(overrides));

  test('tone: failing when checks fail or the branch conflicts', () => {
    assert.equal(prRollup([open({ checksState: 'failing', reviewDecision: 'approved' })]).tone, 'failing');
    assert.equal(prRollup([open({ mergeability: 'conflicting', reviewDecision: 'approved' })]).tone, 'failing');
    assert.equal(prRollup([open({ reviewDecision: 'approved' }), open({ number: 2, isDraft: 1, checksState: 'failing' })]).tone, 'failing');
  });

  test('tone: changes > review > approved > draft', () => {
    const changes = open({ reviewDecision: 'changes-requested' });
    const review = open({ number: 2, reviewDecision: 'review-required' });
    const undecided = open({ number: 3, reviewDecision: null });
    const approved = open({ number: 4, reviewDecision: 'approved' });
    const draft = open({ number: 5, isDraft: 1 });
    assert.equal(prRollup([draft, approved, review, changes]).tone, 'changes');
    assert.equal(prRollup([draft, approved, review]).tone, 'review');
    assert.equal(prRollup([draft, undecided]).tone, 'review');
    assert.equal(prRollup([draft, approved]).tone, 'approved');
    assert.equal(prRollup([draft, open({ number: 6, isDraft: 1 })]).tone, 'draft');
  });

  test('tone: closed and merged pull requests do not make an open one look worse', () => {
    const rollup = prRollup([open({ reviewDecision: 'approved' }), open({ number: 2, state: 'merged', checksState: 'failing' }), open({ number: 3, state: 'closed', mergeability: 'conflicting' })]);
    assert.deepEqual(rollup, { open: 1, merged: 1, closed: 1, tone: 'approved' });
  });

  test('none open: merged when all merged, else closed', () => {
    assert.deepEqual(prRollup([open({ state: 'merged' }), open({ number: 2, state: 'merged' })]), { open: 0, merged: 2, closed: 0, tone: 'merged' });
    assert.deepEqual(prRollup([open({ state: 'merged' }), open({ number: 2, state: 'closed' })]), { open: 0, merged: 1, closed: 1, tone: 'closed' });
  });
});

describe('ticket ids', () => {
  const regex = buildTicketRegex(['OPS', 'B', 'OPS2', 'SHOP']);

  test('longest key first, so OPS2-5 is not read as OPS-2', () => {
    assert.deepEqual(extractTicketIds({ title: 'Fix OPS2-5 and OPS-9' }, regex), [{ id: 'OPS2-5', source: 'title' }, { id: 'OPS-9', source: 'title' }]);
  });

  test('upper case is required in titles and messages', () => {
    assert.deepEqual(extractTicketIds({ title: 'see shop-12 and Shop-13', messages: [{ role: 'user', text: 'b-5 maybe' }] }, regex), []);
    assert.deepEqual(extractTicketIds({ title: 'see SHOP-12' }, regex), [{ id: 'SHOP-12', source: 'title' }]);
  });

  test('lower case is allowed in branch names', () => {
    const prs = [{ headBranch: 'sam/b-812-admin-page', title: 'Admin page' }];
    assert.deepEqual(extractTicketIds({ prs }, regex), [{ id: 'B-812', source: 'pr' }]);
  });

  test('look-alikes are not tickets', () => {
    const text = 'GPT-4 and UTF-8, SHA-256, PRE-12, SHOP-0, SHOP-1234567, XSHOP-3, SHOP-3x, 1B-5, COVID-19';
    assert.deepEqual(extractTicketIds({ title: text, messages: [text] }, regex), []);
  });

  test('sources in priority order: PR branch, PR title, thread title, then mentions', () => {
    const found = extractTicketIds({
      title: 'SHOP-3 follow-up for SHOP-1',
      prs: [{ headBranch: 'sam/shop-1-cart', title: 'SHOP-2: cart' }, { headBranch: 'sam/ops-4', title: 'SHOP-1 again' }],
      messages: [{ role: 'assistant', text: 'Related: SHOP-9 and SHOP-1.' }],
    }, regex);
    assert.deepEqual(found, [
      { id: 'SHOP-1', source: 'pr' },
      { id: 'OPS-4', source: 'pr' },
      { id: 'SHOP-2', source: 'pr' },
      { id: 'SHOP-3', source: 'title' },
      { id: 'SHOP-9', source: 'mention' },
    ]);
  });

  test('mentions: linear.app links first, then the most mentioned, at most 5', () => {
    const messages = [
      { role: 'assistant', text: 'SHOP-10 SHOP-11 SHOP-11 SHOP-12 SHOP-13 SHOP-14 SHOP-15' },
      { role: 'assistant', text: 'Linked https://linear.app/acme/issue/SHOP-20/some-slug' },
      { role: 'user', text: 'Please look at https://linear.app/acme/issue/b-21/other-slug' },
    ];
    const found = extractTicketIds({ messages }, regex);
    assert.deepEqual(found.map((entry) => entry.id), ['B-21', 'SHOP-20', 'SHOP-11', 'SHOP-10', 'SHOP-12']);
    assert.ok(found.every((entry) => entry.source === 'mention'));
  });

  test('a linear.app link to an unknown team is not a ticket', () => {
    assert.deepEqual(extractTicketIds({ messages: ['https://linear.app/acme/issue/ZZZ-5/slug'] }, regex), []);
  });

  test('no team keys: nothing matches', () => {
    const none = buildTicketRegex([]);
    assert.deepEqual(extractTicketIds({ title: 'SHOP-1', prs: [{ headBranch: 'b-2', title: 'B-3' }], messages: ['B-4'] }, none), []);
    assert.deepEqual(extractTicketIds({ title: 'SHOP-1' }), []);
  });

  test('the regexes are safe to reuse (no state leaks between calls)', () => {
    assert.equal(extractTicketIds({ title: 'SHOP-1' }, regex).length, 1);
    assert.equal(extractTicketIds({ title: 'SHOP-1' }, regex).length, 1);
    assert.ok(regex.strict.global && regex.branch.ignoreCase && !regex.strict.ignoreCase);
  });
});

describe('timeLabel', () => {
  test('now, minutes, hours and days, floored', () => {
    const cases = [[0, 'now'], [0.99, 'now'], [1, '1m'], [7.9, '7m'], [59.9, '59m'], [60, '1h'], [3 * 60 + 59, '3h'], [23 * 60 + 59, '23h'], [24 * 60, '1d'], [5 * 24 * 60 + 100, '5d']];
    for (const [minutes, label] of cases) assert.equal(timeLabel(ago(minutes), NOW), label, `${minutes} minutes`);
  });

  test('a time in the future is "now"; a missing or broken time is empty', () => {
    assert.equal(timeLabel(ago(-30), NOW), 'now');
    assert.equal(timeLabel(null, NOW), '');
    assert.equal(timeLabel('not a date', NOW), '');
  });

  test('accepts a Date or an ISO string as now', () => {
    assert.equal(timeLabel(ago(120), new Date(NOW)), '2h');
    assert.equal(timeLabel(ago(120), new Date(NOW).toISOString()), '2h');
  });
});

describe('maskSecrets', () => {
  // Secrets are assembled here so that no token-shaped literal sits in the repository.
  const join = (...parts) => parts.join('');
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const mixed = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0';
  const hex64 = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';

  const secrets = [
    ['OpenAI-style key', join('sk', '-', 'proj-', mixed.slice(0, 30))],
    ['Stripe secret key', join('sk', '_live_', mixed.slice(0, 24))],
    ['Stripe publishable key', join('pk', '_live_', mixed.slice(0, 24))],
    ['GitHub classic token', join('gh', 'p_', mixed.slice(0, 36))],
    ['GitHub OAuth token', join('gh', 'o_', mixed.slice(0, 36))],
    ['GitHub fine-grained token', join('github', '_pat_', mixed.slice(0, 22), '_', mixed)],
    ['Slack bot token', join('xox', 'b-', '1234567890', '-', '0987654321', '-', letters.slice(0, 24))],
    ['Slack user token', join('xox', 'p-', '1234567890', '-', letters.slice(0, 16))],
    ['AWS access key id', join('AK', 'IA', 'ABCDEFGHIJKLMNOP')],
    ['Linear API key', join('lin', '_api_', mixed.slice(0, 40))],
    ['JWT', join('ey', 'JhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', '.', 'dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk')],
    ['hex key of 64', hex64],
    ['hex key of 32', hex64.slice(0, 32)],
    ['base64 blob', 'aGVsbG8gd29ybGQgdGhpcyBpcyBhIHRlc3Q/aGVsbG8rd29ybGQ9PQ=='],
    ['random 40 characters', mixed],
  ];

  test('known token shapes and long random runs are masked', () => {
    for (const [name, secret] of secrets) {
      const masked = maskSecrets(`before ${secret} after`);
      assert.equal(masked, 'before •••• after', name);
    }
  });

  test('a secret is masked wherever it sits: quotes, JSON, URLs, line ends', () => {
    const secret = secrets[3][1];
    for (const text of [`"${secret}"`, `{"value":"${secret}"}`, `export X=${secret}\nnext line`, `(${secret})`, `https://example.com/cb?code=${secret}&x=1`]) {
      assert.ok(!maskSecrets(text).includes(secret), text.replace(secret, '<secret>'));
    }
  });

  test('Bearer and Basic credentials', () => {
    assert.equal(maskSecrets('Authorization: Bearer abcDEF123456ghiJKL'), 'Authorization: Bearer ••••');
    assert.equal(maskSecrets('curl -H "authorization: Bearer q1w2e3r4t5"'), 'curl -H "authorization: Bearer ••••"');
    assert.equal(maskSecrets('Authorization: Basic dXNlcjpwYXNzd29yZDEyMw=='), 'Authorization: Basic ••••');
  });

  test('PEM blocks, closed or cut off', () => {
    const begin = join('-----BEGIN ', 'RSA PRIVATE KEY-----');
    const end = join('-----END ', 'RSA PRIVATE KEY-----');
    assert.equal(maskSecrets(`key:\n${begin}\nMIIEow\nIBAAKC\n${end}\ndone`), 'key:\n••••\ndone');
    assert.equal(maskSecrets(`key:\n${begin}\nMIIEowIBAAKC`), 'key:\n••••');
  });

  test('keyword assignments: password, passwd, secret, token, api key', () => {
    const cases = [
      ['password: hunter2', 'password: ••••'],
      ['Password = "correct horse"', 'Password = "••••"'],
      ['passwd=opensesame', 'passwd=••••'],
      ['**Password:** hunter2', '**Password:** ••••'],
      ['password: 12345678', 'password: ••••'],
      ['client_secret: Zx9Qw8Er7', 'client_secret: ••••'],
      ["API_KEY='A1b2C3d4'", "API_KEY='••••'"],
      ['api-key: A1b2C3d4', 'api-key: ••••'],
      ['{"apiKey": "A1b2C3d4", "name": "shop"}', '{"apiKey": "••••", "name": "shop"}'],
      ['GITHUB_TOKEN=A1b2C3d4E5', 'GITHUB_TOKEN=••••'],
      ['access_token: A1b2C3d4E5', 'access_token: ••••'],
      ['https://example.com/reset?token=A1b2C3d4&next=home', 'https://example.com/reset?token=••••&next=home'],
      ['пароль: Секрет42', 'пароль: ••••'],
    ];
    for (const [text, want] of cases) assert.equal(maskSecrets(text), want, text);
  });

  test('a password inside a connection URL', () => {
    assert.equal(maskSecrets('postgres://admin:s3cretpw@db.internal:5432/app'), 'postgres://admin:••••@db.internal:5432/app');
  });

  test('webhook URLs', () => {
    const hook = join('https://hooks.slack', '.com/services/', 'T0000/B0000/abcdefghijklmnop');
    assert.equal(maskSecrets(`post to ${hook} now`), 'post to https://hooks.slack.com/services/•••• now');
  });

  test('a UUID or a git SHA right after a secret keyword is masked', () => {
    assert.equal(maskSecrets('the token 123e4567-e89b-12d3-a456-426614174000 expires soon'), 'the token •••• expires soon');
    assert.equal(maskSecrets('api key: da39a3ee5e6b4b0d3255bfef95601890afd80709'), 'api key: ••••');
  });

  const ordinary = [
    ['prose', 'The token expired yesterday, so the password reset page needs a new secret question.'],
    ['prose with a colon', 'Note: the menu is hidden on phones. Password rules: see the handbook.'],
    ['Cyrillic prose', 'Сделай расписание полива теплицы и покажи его на главной странице.'],
    ['UUID', 'thread 123e4567-e89b-12d3-a456-426614174000 is open'],
    ['git SHA', 'fixed in da39a3ee5e6b4b0d3255bfef95601890afd80709 on main'],
    ['short SHA', 'commit a1b2c3d pushed'],
    ['sha256 digest', `image "sha256:${hex64}" pulled`],
    ['URL with a long path', 'see https://github.com/acme/bakery-site/blob/da39a3ee5e6b4b0d3255bfef95601890afd80709/src/components/OpeningHours2.tsx#L10-L42'],
    ['URL with a plain query', 'open https://example.com/search?q=sourdough+starter+schedule&page=2&sort=newest-first-please'],
    ['Linear URL', 'https://linear.app/acme/issue/SHOP-50/checkout-copy-for-the-new-cart-page-2026'],
    ['deep link', 't3code://threads/0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b/123e4567-e89b-12d3-a456-426614174000'],
    ['file path', '/Users/sam/projects/bakery-site-v2/src/components/opening-hours/OpeningHoursTable2.tsx'],
    ['scratch path', '/private/tmp/agent-501/-Users-sam--t3-scratch-2026-01-15-tidy-the-bakery-page-1a2b3c4d/0f1e2d3c-4b5a-4978-8a6b-5c4d3e2f1a0b/scratchpad'],
    ['branch name', 'sam/shop-812-rename-the-opening-hours-settings-page-v2'],
    ['long identifier', 'orchestration_v2_projection_turn_items_failed_error_idx'],
    ['camelCase identifier', 'resolveSidebarThreadStatusForProjectionV2AndBeyond'],
    ['code', 'const token = getToken();\nconst apiKey = process.env.SHOP_API_KEY;\nif (!token) throw new Error("no token");'],
    ['code with settings', "tokenizer = 'trigram remove_diacritics 1'; max_tokens: 4096; tokens: 42100000"],
    ['permission names', 'grant `api_key:create` and `api_key:delete_team` to admins'],
    ['env reference', 'run with TOKEN=$SHOP_TOKEN and secret: ${{ secrets.DEPLOY_KEY }}'],
    ['empty values', 'password: "" token: null secret = undefined api_key: <your key>'],
    ['ISO time', 'synced at 2026-11-25T03:10:00.000Z (PRAGMA data_version = 12)'],
    ['numbers', 'order 20261125000000001234567890123456789012 has 41 items'],
    ['ticket ids', 'SHOP-42, SHOP-43 and GARDEN-7 are linked'],
  ];

  test('ordinary text survives untouched', () => {
    for (const [name, text] of ordinary) assert.equal(maskSecrets(text), text, name);
  });

  test('masking twice changes nothing more', () => {
    for (const [, secret] of secrets) {
      const once = maskSecrets(`password: hunter2 and ${secret}`);
      assert.equal(maskSecrets(once), once);
    }
  });

  test('anything that is not a string becomes an empty string', () => {
    assert.equal(maskSecrets(null), '');
    assert.equal(maskSecrets(undefined), '');
    assert.equal(maskSecrets(42), '');
  });
});

describe('deriveThread shape', () => {
  const CONTRACT_KEYS = [
    'id', 'projectId', 'title', 'createdAt', 'updatedAt', 'lastActivityAt', 'status', 'section', 'lane', 'unread', 'stuck', 'needsMe',
    'pinned', 'settledAt', 'snoozedUntil', 'branch', 'worktreePath', 'model', 'parentThreadId', 'rootThreadId', 'isFork',
    'itemCount', 'runCount', 'lastRun', 'subagents', 'lastUserText', 'lastUserAt', 'lastAssistantText', 'lastAssistantAt',
    'prs', 'prRollup', 'tickets', 'openUrl',
  ];

  test('has exactly the fields of the contract', () => {
    assert.deepEqual(Object.keys(derive(completedRun())).sort(), [...CONTRACT_KEYS].sort());
  });

  test('plain values are carried over', () => {
    const thread = derive({
      ...completedRun(), pinnedAt: ago(10), settledAt: ago(9), branch: 'feature/cart', worktreePath: '/tmp/wt', itemCount: 12, runCount: 3,
      subagentTotal: 4, subagentLive: 0, relationship: 'fork', parentThreadId: 'thread-0', rootThreadId: 'thread-root',
    });
    assert.equal(thread.pinned, true);
    assert.equal(thread.settledAt, ago(9));
    assert.equal(thread.branch, 'feature/cart');
    assert.equal(thread.worktreePath, '/tmp/wt');
    assert.equal(thread.itemCount, 12);
    assert.equal(thread.runCount, 3);
    assert.deepEqual(thread.subagents, { running: 0, total: 4 });
    assert.deepEqual([thread.isFork, thread.parentThreadId, thread.rootThreadId], [true, 'thread-0', 'thread-root']);
    assert.deepEqual(thread.lastRun, { status: 'completed', requestedAt: ago(120), completedAt: ago(110) });
    assert.deepEqual(thread.tickets, []);
  });

  test('a root thread is its own root and has no lastRun before its first run', () => {
    const thread = derive({});
    assert.deepEqual([thread.isFork, thread.parentThreadId, thread.rootThreadId, thread.lastRun], [false, null, 'thread-1', null]);
  });

  test('openUrl is the t3code deep link with the id encoded', () => {
    assert.equal(derive({ id: 'thread:subagent:a b' }).openUrl, 't3code://threads/env-1/thread%3Asubagent%3Aa%20b');
  });

  test('message previews are masked and cut to 280 characters', () => {
    const secret = ['gh', 'p_', 'abcdefghij0123456789ABCDEFGHIJ012345'].join('');
    const thread = derive({ ...completedRun(), lastUserText: `key ${secret} ${'word '.repeat(200)}`, lastAssistantText: `${'x'.repeat(270)} ${secret}`, lastUserAt: ago(120), lastAssistantAt: ago(111) });
    assert.ok(thread.lastUserText.startsWith('key •••• word'));
    assert.equal(thread.lastUserText.length, 280);
    assert.ok(thread.lastAssistantText.length <= 280);
    assert.ok(!JSON.stringify(thread).includes(secret.slice(0, 12)));
  });

  test('a missing preview is null, not an empty string', () => {
    const thread = derive({});
    assert.deepEqual([thread.lastUserText, thread.lastAssistantText], [null, null]);
  });
});
