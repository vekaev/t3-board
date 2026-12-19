// The Claude Code reader against made-up transcripts in a temp folder. Never the real ~/.claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  CLAUDE_PREFIX, claudeProjectFor, detailFromLines, isShown, openClaudeSessions, parseLines, promptText, readHead, readTail,
  resumeCommand, rowFromSummary, scanPrLinks, shellQuote, statusOf, threadFromRow, titleOf,
} from '../server/claudecode.mjs';
import { maskSecrets } from '../server/derive.mjs';
import { FAKE_SECRET } from './fixture.mjs';
import { buildClaudeAppFixture, buildClaudeFixture, CLAUDE_FOLDERS, claudeIds, shownClaudeIds } from './claudefixture.mjs';

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const hashes = (files) => Object.fromEntries(Object.entries(files).map(([id, file]) => [id, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
const lines = (...objects) => parseLines(Buffer.from(objects.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n')));

async function openFixture(t, { withApp = false, ...options } = {}) {
  const dir = tempDir(t);
  const fixture = buildClaudeFixture(dir);
  if (withApp) options.appDir = buildClaudeAppFixture(dir);
  const reader = openClaudeSessions({ home: fixture.home, mask: maskSecrets, ...options });
  t.after(() => reader.close());
  await reader.refresh();
  const now = Date.now();
  const threads = new Map(reader.rows().map((row) => [row.id, threadFromRow(row, { now })]));
  return { fixture, reader, threads, of: (key) => threads.get(CLAUDE_PREFIX + claudeIds[key]) };
}

test('a real prompt is a line a person typed, not a tool result, a command or a scheduled message', () => {
  const user = (content, extra = {}) => ({ type: 'user', message: { content }, ...extra });
  assert.equal(promptText(user('Bake bread')), 'Bake bread');
  assert.equal(promptText(user([{ type: 'text', text: 'Bake' }, { type: 'image' }])), 'Bake');
  assert.equal(promptText(user([{ type: 'tool_result', tool_use_id: 'x' }])), null);
  assert.equal(promptText(user('ok', { toolUseResult: {} })), null);
  assert.equal(promptText(user('ok', { isMeta: true })), null);
  assert.equal(promptText(user('ok', { isSidechain: true })), null);
  assert.equal(promptText(user('ok', { isCompactSummary: true })), null);
  assert.equal(promptText(user('ok', { promptSource: 'system' })), null);
  assert.equal(promptText(user('ok', { turnOrigin: 'scheduled' })), null);
  assert.equal(promptText(user('ok', { origin: { kind: 'task-notification' } })), null);
  assert.equal(promptText(user('ok', { origin: { kind: 'human' }, turnOrigin: 'human', promptSource: 'typed' })), 'ok');
  for (const start of ['<command-name>x', '<local-command-stdout>', '[Request interrupted by user]', '<system-reminder>', 'Caveat: x', '<bash-input>']) {
    assert.equal(promptText(user(start)), null, start);
  }
});

test('a broken line is skipped and the rest is read; a cut first or last piece is dropped', () => {
  const parsed = parseLines(Buffer.from('{"type":"a"}\n{broken\n{"type":"b"}\n'));
  assert.deepEqual(parsed.map((entry) => entry.line.type), ['a', 'b']);
  assert.deepEqual(parsed.map((entry) => entry.at), [0, 21]);
  assert.deepEqual(parseLines(Buffer.from('pe":"x"}\n{"type":"c"}\n{"type":"d'), { partialStart: true, partialEnd: true }).map((entry) => entry.line.type), ['c']);
});

test('status: a pending question, a finished turn, an interrupt, a fresh file, else idle', () => {
  const now = Date.parse('2030-01-01T12:00:00.000Z');
  const stale = now - 5 * 60_000;
  const ask = readTail(lines({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {} }] } }));
  assert.equal(statusOf(ask, { mtimeMs: stale, now }), 'input');
  const answered = readTail(lines(
    { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: {} }] } },
    { type: 'user', toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 'q' }] } },
  ));
  assert.equal(statusOf(answered, { mtimeMs: now - 1000, now }), 'working');
  assert.equal(statusOf(answered, { mtimeMs: stale, now }), 'idle', 'a quiet file with nothing pending to answer is idle');
  const done = readTail(lines({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] } }, { type: 'system', subtype: 'stop_hook_summary' }));
  assert.equal(statusOf(done, { mtimeMs: now, now }), 'ready', 'a finished turn is finished even while the file is fresh');
  const stopped = readTail(lines({ type: 'user', message: { content: 'Go' } }, { type: 'user', message: { content: '[Request interrupted by user]' } }));
  assert.equal(statusOf(stopped, { mtimeMs: now, now }), 'idle');
  const bypassed = readTail(lines(
    { type: 'user', permissionMode: 'bypassPermissions', message: { content: 'Run the tests' } },
    { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash' }] } },
  ));
  assert.equal(statusOf(bypassed, { mtimeMs: stale, now }), 'working', 'no prompt can be open: a silent tool is still running');
  assert.equal(statusOf(bypassed, { mtimeMs: now - 31 * 60_000, now }), 'idle', 'after 30 quiet minutes it is idle');
  assert.equal(statusOf(bypassed, { mtimeMs: now - 31 * 60_000, now, subagentsRunning: 1 }), 'working', 'a running subagent keeps it working');
});

test('status: a tool call waiting in a mode that asks may need you; a plan waits for approval; both give up after 7 days', () => {
  const now = Date.parse('2030-01-01T12:00:00.000Z');
  const stale = now - 5 * 60_000;
  const week = 7 * 86_400_000;
  const call = (name, mode) => readTail(lines(
    { type: 'user', ...(mode ? { permissionMode: mode } : {}), timestamp: new Date(stale - 1000).toISOString(), message: { content: 'Go' } },
    { type: 'assistant', timestamp: new Date(stale).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name, input: {} }] } },
  ));
  assert.equal(statusOf(call('Bash', 'default'), { mtimeMs: stale, now }), 'approval');
  assert.equal(statusOf(call('Bash', null), { mtimeMs: stale, now }), 'approval', 'an unknown mode may ask');
  assert.equal(statusOf(call('Bash', 'default'), { mtimeMs: now - 1000, now }), 'working', 'a fresh file is working');
  assert.equal(statusOf(call('Bash', null), { mtimeMs: stale, now, headMode: 'bypassPermissions' }), 'working', 'the mode from the start of the file');
  assert.equal(statusOf(call('Agent', 'default'), { mtimeMs: stale, now }), 'idle', 'a subagent call never says "may need you"');
  assert.equal(statusOf(call('ExitPlanMode', 'bypassPermissions'), { mtimeMs: stale, now }), 'approval', 'a plan always waits for the person');
  assert.equal(statusOf(call('ExitPlanMode', 'plan'), { mtimeMs: now - 1000, now }), 'approval');
  for (const name of ['Bash', 'ExitPlanMode']) assert.equal(statusOf(call(name, 'default'), { mtimeMs: now - week - 60_000, now }), 'idle', name);

  const row = (tail, mtimeMs) => threadFromRow(rowFromSummary({ sessionId: 's1', head: readHead([]), tail, mtimeMs }, { now }), { now });
  const bash = row(call('Bash', 'default'), stale);
  assert.deepEqual([bash.status, bash.lane, bash.needsMe], ['approval', 'needs-me', { reason: 'asked you a question', question: 'Bash has been waiting: it may need your approval' }]);
  const plan = row(call('ExitPlanMode', 'plan'), stale);
  assert.deepEqual([plan.status, plan.needsMe.question], ['approval', 'A plan is waiting for your approval']);
});

test('a question nobody answered for more than 7 days (the terminal was closed) is idle and settles', () => {
  const now = Date.parse('2030-03-01T12:00:00.000Z');
  const asked = Date.parse('2030-01-01T12:00:00.000Z');
  const tail = readTail(lines(
    { type: 'user', timestamp: new Date(asked - 60_000).toISOString(), message: { content: 'Plan the beds' } },
    { type: 'assistant', timestamp: new Date(asked).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: 'Raised?' }] } }] } },
  ));
  const thread = threadFromRow(rowFromSummary({ sessionId: 's1', head: readHead([]), tail, mtimeMs: asked }, { now }), { now });
  assert.deepEqual([thread.status, thread.section, thread.lane, thread.needsMe], ['idle', 'settled', 'done', null]);
  const fresh = threadFromRow(rowFromSummary({ sessionId: 's1', head: readHead([]), tail, mtimeMs: asked }, { now: asked + 86_400_000 }), { now: asked + 86_400_000 });
  assert.deepEqual([fresh.status, fresh.lane], ['input', 'needs-me'], 'a day later it still asks');
});

test('a T3 Code session later resumed in a terminal stays hidden (T3 Code lists it)', () => {
  const head = readHead(lines({ type: 'user', entrypoint: 't3-code', message: { content: 'Start' } }, { type: 'user', entrypoint: 'cli', message: { content: 'Resumed' } }));
  const tail = readTail(lines({ type: 'user', entrypoint: 'cli', message: { content: 'Resumed' } }));
  assert.equal(head.entrypoint, 't3-code', 'the head keeps the first entrypoint');
  assert.equal(isShown({ head, tail }), false);
  const sideHead = readHead(lines({ type: 'user', entrypoint: 'claude-desktop', turnOrigin: 'host_synthetic', message: { content: 'brief' } }));
  assert.equal(isShown({ head: sideHead, tail: readTail([]) }), false, 'no prompt a person typed');
  assert.equal(isShown({ head: sideHead, tail: readTail([]) }, { listed: true }), true, 'listed by the Claude app: shown');
  assert.equal(isShown({ head: readHead(lines({ type: 'user', entrypoint: 'cli', message: { content: 'a' } })), tail }), true);
});

test('pull requests: every pr-link in the file, not only the last 64 KB; growth is read from where the last scan stopped', async (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, 'projects', '-work-prs');
  fs.mkdirSync(folder, { recursive: true });
  const id = 'aaaaaaaa-0000-4000-8000-0000000000a1';
  const file = path.join(folder, `${id}.jsonl`);
  const at = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
  const pr = (number, minutes) => JSON.stringify({ type: 'pr-link', sessionId: id, prNumber: number, prRepository: 'example-org/garden', prUrl: `https://github.com/example-org/garden/pull/${number}`, timestamp: at(minutes) });
  const filler = (count) => Array.from({ length: count }, (_, index) => JSON.stringify({ type: 'assistant', cwd: '/work/prs', entrypoint: 'cli', timestamp: at(50), message: { id: `m${index}`, stop_reason: 'end_turn', content: [{ type: 'text', text: `Step ${index} ${'x'.repeat(2000)}` }] } }));
  const out = [
    JSON.stringify({ type: 'user', cwd: '/work/prs', entrypoint: 'cli', timestamp: at(60), message: { content: 'Plant the garden' } }),
    pr(1, 59),
    // A huge line (over 1 MB) is passed over without losing the lines after it.
    JSON.stringify({ type: 'attachment', cwd: '/work/prs', blob: 'y'.repeat(1_500_000) }),
    pr(2, 55),
    ...filler(200),
  ];
  fs.writeFileSync(file, `${out.join('\n')}\n`);
  assert.ok(fs.statSync(file).size > 3 * 64 * 1024);
  const reader = openClaudeSessions({ home: dir, mask: maskSecrets });
  t.after(() => reader.close());
  await reader.refresh();
  const numbers = () => reader.rows().find((row) => row.id === CLAUDE_PREFIX + id).pullRequests.map((item) => item.number);
  assert.deepEqual(numbers(), [1, 2]);
  const version = reader.version();
  fs.appendFileSync(file, `${filler(40).join('\n')}\n${pr(3, 1)}\n`);
  await reader.refresh();
  assert.deepEqual(numbers(), [1, 2, 3]);
  assert.equal(reader.version(), version + 1);

  const scan = await scanPrLinks(file, 0, fs.statSync(file).size);
  assert.deepEqual([...scan.prs.values()].map((item) => item.number), [1, 2, 3]);
  assert.equal(scan.end, fs.statSync(file).size);
});

test('the head knows the start, the first prompt, a schedule and a fork; the tail the last entrypoint', () => {
  const head = readHead(lines(
    { type: 'atis-latch' },
    { type: 'user', timestamp: '2030-01-01T00:00:00.000Z', entrypoint: 'cli', forkedFrom: { sessionId: 'abc', messageUuid: 'u' }, message: { content: 'First' } },
  ));
  assert.deepEqual([head.createdAt, head.firstPrompt, head.prompts, head.scheduled, head.forkedFrom, head.entrypoint], ['2030-01-01T00:00:00.000Z', 'First', 1, false, 'abc', 'cli']);
  const scheduled = readHead(lines({ type: 'user', turnOrigin: 'scheduled', promptSource: 'system', message: { content: 'Run' } }));
  assert.equal(scheduled.scheduled, true);
  const tail = readTail(lines({ type: 'user', entrypoint: 't3-code', message: { content: 'a' } }, { type: 'assistant', entrypoint: 'sdk-ts', message: { stop_reason: 'end_turn', content: [] } }));
  assert.equal(tail.entrypoint, 'sdk-ts', 'the last value wins');
});

test('resume command: the folder single-quoted, a quote inside it escaped', () => {
  assert.equal(shellQuote("/work/o'brien notes"), "'/work/o'\\''brien notes'");
  assert.equal(resumeCommand('/work/a', 'id-1'), "cd '/work/a' && claude --resume id-1");
  assert.equal(resumeCommand(null, 'id-1'), 'claude --resume id-1');
  // A folder with a control character is left out rather than pasted into Terminal.
  assert.equal(resumeCommand('/work/a\x15rm -rf ~\x0f', 'id-1'), 'claude --resume id-1');
  assert.equal(resumeCommand('/work/a\x1b[201~', 'id-1'), 'claude --resume id-1');
});

test('a project: the deepest T3 project folder that holds the session folder, else one of its own', () => {
  const t3 = [{ id: 'p1', workspaceRoot: '/work' }, { id: 'p2', workspaceRoot: '/work/bakery/' }, { id: 'p3', workspaceRoot: '/work/bakery-two' }];
  assert.deepEqual(claudeProjectFor('/work/bakery/web', t3, 'env'), { projectId: 'p2', project: null });
  assert.deepEqual(claudeProjectFor('/work/bakery', t3, 'env'), { projectId: 'p2', project: null });
  assert.deepEqual(claudeProjectFor('/elsewhere/garden', t3, 'env'), {
    projectId: 'claude-project:/elsewhere/garden',
    project: { id: 'claude-project:/elsewhere/garden', title: 'garden', workspaceRoot: '/elsewhere/garden', pinned: false, machineId: 'env', source: 'claude' },
  });
});

test('the reader lists sessions a person ran, not T3 Code runs, scheduled runs or temp folders', async (t) => {
  const { reader, threads } = await openFixture(t);
  assert.deepEqual([...threads.keys()].sort(), shownClaudeIds.map((id) => CLAUDE_PREFIX + id).sort());
  assert.deepEqual(reader.warnings(), []);
});

test('a finished cli session: title, folder, branch, PR, last words, resume command', async (t) => {
  const { of } = await openFixture(t);
  const cli = of('cli');
  assert.equal(cli.title, 'Rye loaf timer');
  assert.equal(cli.source, 'claude');
  assert.equal(cli.openUrl, `claude://resume?session=${claudeIds.cli}`);
  assert.deepEqual(cli.claude, { sessionId: claudeIds.cli, cwd: CLAUDE_FOLDERS.bakery, entrypoint: 'cli', resume: `cd '${CLAUDE_FOLDERS.bakery}' && claude --resume ${claudeIds.cli}`, inApp: false, settle: null });
  assert.deepEqual([cli.status, cli.lane, cli.section, cli.needsMe, cli.stuck], ['ready', 'review', 'active', null, null]);
  assert.equal(cli.branch, 'feat/rye-timer');
  assert.equal(cli.worktreePath, CLAUDE_FOLDERS.bakery);
  assert.equal(cli.model, 'claude-fixture-1');
  assert.deepEqual(cli.prs.map((pr) => [pr.repo, pr.number, pr.url, pr.state]), [['example-org/bakery-site', 42, 'https://github.com/example-org/bakery-site/pull/42', 'open']]);
  assert.equal(cli.lastUserText, 'Open a pull request for it.');
  assert.equal(cli.lastAssistantText, 'Opened the pull request.');
  assert.ok(cli.lastActivityAt > cli.createdAt);
});

test('a pending AskUserQuestion is "needs me" with the question; the custom title is the last one', async (t) => {
  const { of } = await openFixture(t);
  const asks = of('asks');
  assert.equal(asks.title, 'Greenhouse bed layout');
  assert.deepEqual([asks.status, asks.lane], ['input', 'needs-me']);
  assert.deepEqual(asks.needsMe, { reason: 'asked you a question', question: 'Raised beds or ground beds?' });
  assert.equal(asks.claude.entrypoint, 'claude-desktop');
});

test('working, interrupted, quiet, old and forked sessions', async (t) => {
  const { of } = await openFixture(t);
  assert.deepEqual([of('busy').status, of('busy').lane], ['working', 'working']);
  assert.deepEqual(of('busy').subagents, { running: 1, total: 2 });
  assert.deepEqual([of('interrupted').status, of('interrupted').lane, of('interrupted').stuck], ['idle', 'idle', null]);
  assert.deepEqual([of('quiet').status, of('quiet').lane, of('quiet').stuck, of('quiet').needsMe], ['idle', 'idle', null, null], 'no alarm for a quiet session');
  assert.deepEqual([of('old').section, of('old').lane], ['settled', 'done'], 'idle for more than 30 days looks settled');
  const fork = of('fork');
  assert.deepEqual([fork.isFork, fork.parentThreadId, fork.rootThreadId], [true, CLAUDE_PREFIX + claudeIds.cli, CLAUDE_PREFIX + claudeIds.cli]);
  assert.equal(fork.title, 'Rye timer, sixty minutes');
  assert.deepEqual(fork.needsMe, { reason: 'ended on a question', question: 'Which oven should it use?' });
  assert.equal(of('interrupted').claude.resume, `cd '/work/o'\\''brien notes' && claude --resume ${claudeIds.interrupted}`);
});

test('a title falls back to the first prompt, masked and cut', () => {
  const head = readHead(lines({ type: 'user', message: { content: `Please use ${FAKE_SECRET} and then ${'a very long words '.repeat(10)}` } }));
  const title = titleOf({ head, tail: readTail([]) }, maskSecrets);
  assert.ok(!title.includes(FAKE_SECRET));
  assert.match(title, /^Please use •••• and then a very long words/);
  assert.ok(title.length <= 80);
  assert.equal(titleOf({ head: readHead([]), tail: readTail([]) }, maskSecrets), 'Claude Code session');
});

test('detail: the conversation folded like T3 (tools in one row), the pending question, last words, tokens, subagents', async (t) => {
  const { reader } = await openFixture(t);
  const cli = await reader.detail(CLAUDE_PREFIX + claudeIds.cli);
  assert.deepEqual(cli.timeline.map((entry) => [entry.kind, entry.text]), [
    ['user', 'Use the staging key •••• to update the rye loaf timer.'],
    ['tools', 'Bash ×2, Edit'],
    ['assistant', 'The timer now rings after forty minutes.'],
    ['user', 'Open a pull request for it.'],
    ['assistant', 'Opened the pull request.'],
  ]);
  assert.deepEqual(cli.timeline[1].tools, { Bash: 2, Edit: 1 });
  assert.ok(cli.timeline.every((entry, index, all) => index === 0 || entry.ordinal > all[index - 1].ordinal));
  assert.deepEqual([cli.runs, cli.tokens, cli.partial, cli.pendingQuestions], [null, { input: 1200, output: 340 }, false, []]);
  assert.deepEqual([cli.lastWords.user.text, cli.lastWords.agent.text], ['Open a pull request for it.', 'Opened the pull request.']);

  const asks = await reader.detail(CLAUDE_PREFIX + claudeIds.asks);
  assert.deepEqual(asks.pendingQuestions, [{
    header: 'Beds', question: 'Raised beds or ground beds?', askedAt: asks.pendingQuestions[0].askedAt,
    options: [{ label: 'Raised', description: 'Easier on the back' }, { label: 'Ground', description: 'Cheaper' }],
  }]);
  assert.equal(asks.timeline.at(-1).kind, 'question');

  const busy = await reader.detail(CLAUDE_PREFIX + claudeIds.busy);
  assert.deepEqual(busy.subagents, [
    { title: 'Find the tray list', status: 'completed', progress: null, done: 1, total: 1 },
    { title: 'Count tray B', status: 'running', progress: null, done: 0, total: 1 },
  ]);
  assert.equal(await reader.detail('claude:nope'), null);
});

test('detail reads at most the end of a long file and says so; ?before pages back', async (t) => {
  const dir = tempDir(t);
  const folder = path.join(dir, 'projects', '-work-long');
  fs.mkdirSync(folder, { recursive: true });
  const id = 'aaaaaaaa-0000-4000-8000-000000000001';
  const filler = 'x'.repeat(5000);
  const out = [];
  for (let index = 0; index < 1200; index += 1) {
    out.push(JSON.stringify({ type: 'user', cwd: '/work/long', entrypoint: 'cli', timestamp: new Date(Date.now() - (1300 - index) * 1000).toISOString(), message: { content: `Prompt ${index} ${filler}` } }));
  }
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), `${out.join('\n')}\n`);
  const reader = openClaudeSessions({ home: dir, mask: maskSecrets });
  t.after(() => reader.close());
  await reader.refresh();
  const detail = await reader.detail(CLAUDE_PREFIX + id);
  assert.equal(detail.partial, true);
  assert.equal(detail.timeline.length, 60);
  assert.match(detail.timeline.at(-1).text, /^Prompt 1199 /);
  assert.ok(detail.timeline.every((entry) => entry.text.length <= 1200));
  const older = await reader.detail(CLAUDE_PREFIX + id, { before: detail.timeline[0].ordinal });
  assert.match(older.timeline.at(-1).text, new RegExp(`^Prompt ${1199 - 60} `));
});

test('a secret in a transcript is masked in rows, titles and the detail', async (t) => {
  const { reader, threads } = await openFixture(t);
  const all = JSON.stringify([...threads.values()]) + JSON.stringify(await Promise.all([...threads.keys()].map((id) => reader.detail(id))));
  assert.ok(!all.includes(FAKE_SECRET));
  assert.ok(!all.includes(FAKE_SECRET.slice(0, 18)));
  assert.ok(!all.includes(FAKE_SECRET.slice(-12)));
});

test('refresh: a changed file is read again and the version moves; an unchanged pass leaves it', async (t) => {
  const { fixture, reader } = await openFixture(t);
  const changes = [];
  reader.onChange(() => changes.push(reader.version()));
  const version = reader.version();
  await reader.refresh();
  assert.equal(reader.version(), version, 'nothing changed');
  fs.appendFileSync(fixture.files[claudeIds.interrupted], `${JSON.stringify({ type: 'custom-title', sessionId: claudeIds.interrupted, customTitle: 'Recipe cards by season' })}\n`);
  await reader.refresh();
  assert.equal(reader.version(), version + 1);
  assert.deepEqual(changes, [version + 1]);
  assert.equal(reader.rows().find((row) => row.id === CLAUDE_PREFIX + claudeIds.interrupted).title, 'Recipe cards by season');
  // A file the board does not show (a T3 Code run, a scheduled run) changing moves nothing.
  fs.appendFileSync(fixture.files[claudeIds.t3], `${JSON.stringify({ type: 'custom-title', sessionId: claudeIds.t3, customTitle: 'Still T3' })}\n`);
  fs.appendFileSync(fixture.files[claudeIds.scheduled], `${JSON.stringify({ type: 'custom-title', sessionId: claudeIds.scheduled, customTitle: 'Nightly again' })}\n`);
  await reader.refresh();
  assert.equal(reader.version(), version + 1, 'hidden files changed: no new version');
  fs.rmSync(fixture.files[claudeIds.t3]);
  await reader.refresh();
  assert.equal(reader.version(), version + 1, 'a hidden file gone: no new version');
});

test('no Claude Code folder: no sessions and no warning; the files are never changed', async (t) => {
  const dir = tempDir(t);
  const none = openClaudeSessions({ home: path.join(dir, 'missing') });
  t.after(() => none.close());
  await none.refresh();
  assert.deepEqual([none.rows(), none.warnings()], [[], []]);

  const fixture = buildClaudeFixture(path.join(dir, 'home'));
  const before = hashes(fixture.files);
  const reader = openClaudeSessions({ home: fixture.home, mask: maskSecrets });
  t.after(() => reader.close());
  await reader.refresh();
  for (const row of reader.rows()) await reader.detail(row.id);
  assert.deepEqual(hashes(fixture.files), before);
});

test('pure detail: an interrupt and an API error show as notices', () => {
  const detail = detailFromLines(lines(
    { type: 'user', message: { content: 'Go' } },
    { type: 'system', subtype: 'api_error' },
    { type: 'user', message: { content: '[Request interrupted by user]' } },
  ));
  assert.deepEqual(detail.timeline.map((entry) => [entry.kind, entry.text]), [['user', 'Go'], ['error', 'API error'], ['notice', 'Interrupted']]);
});

test('the Claude app\'s list: its title wins, archived there settles, a scheduled run is hidden, a broken record is skipped', async (t) => {
  const { of, reader } = await openFixture(t, { withApp: true });
  assert.equal(of('asks').title, 'Greenhouse beds (app title)');
  assert.equal(of('asks').claude.inApp, true);
  assert.equal(of('asks').section, 'active', 'not archived: still open');
  assert.equal(of('interrupted').section, 'settled', 'archived in the Claude app: settled at once');
  assert.equal(of('cli'), undefined, 'run by a scheduled task in the Claude app: hidden');
  assert.equal(of('fork').parentThreadId, null, 'its parent is hidden, so the fork stands alone');
  assert.equal(of('old').claude.inApp, false, 'a session the app does not list is still shown');
  assert.equal(of('busy').openUrl, `claude://resume?session=${claudeIds.busy}`);
  const asks = CLAUDE_PREFIX + claudeIds.asks;
  assert.deepEqual([of('busy').parentThreadId, of('busy').rootThreadId, of('busy').isFork], [asks, asks, false], 'a side session the app started nests under it');
  assert.deepEqual([of('quiet').parentThreadId, of('quiet').isFork], [asks, true], 'forked in the app: a fork of it');
  assert.deepEqual(reader.warnings(), []);
});

test('without the Claude app folder, or with a missing one, nothing changes', async (t) => {
  const { of } = await openFixture(t, { appDir: path.join(os.tmpdir(), 'no-such-claude-app-folder') });
  assert.equal(of('asks').title, 'Greenhouse bed layout');
  assert.ok(of('cli'));
});

test('the Claude app\'s list: a hidden scheduled run never moves the version; a late id and a late transcript are still read', async (t) => {
  const dir = tempDir(t);
  const fixture = buildClaudeFixture(dir);
  const appDir = buildClaudeAppFixture(dir);
  const folder = path.join(appDir, 'a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002');
  let clock = Date.now();
  const reader = openClaudeSessions({ home: fixture.home, appDir, mask: maskSecrets, now: () => clock });
  t.after(() => reader.close());
  await reader.refresh();
  const titleOf = (key) => reader.rows().find((row) => row.id === CLAUDE_PREFIX + claudeIds[key])?.title;
  const before = reader.version();

  // A scheduled run: its transcript is marked, the app adds and retitles its record. Nothing shown changes.
  const scheduledRecord = path.join(folder, 'local_e0000000-0000-4000-8000-000000000050.json');
  fs.writeFileSync(scheduledRecord, JSON.stringify({ sessionId: 'local_e0000000-0000-4000-8000-000000000050', cliSessionId: claudeIds.scheduled, title: 'Run 1', scheduledTaskId: 'nightly' }));
  clock += 31_000;
  await reader.refresh();
  fs.writeFileSync(scheduledRecord, JSON.stringify({ sessionId: 'local_e0000000-0000-4000-8000-000000000050', cliSessionId: claudeIds.scheduled, title: 'Run 2', scheduledTaskId: 'nightly' }));
  fs.utimesSync(scheduledRecord, new Date(clock + 1000), new Date(clock + 1000));
  clock += 31_000;
  await reader.refresh();
  assert.equal(reader.version(), before, 'hidden scheduled runs move nothing');

  // Its id far from the start: the whole record is read. A retitle in the app shows within 30 s.
  const interruptedRecord = path.join(folder, 'local_e0000000-0000-4000-8000-000000000002.json');
  fs.writeFileSync(interruptedRecord, JSON.stringify({ padding: 'x'.repeat(8000), sessionId: 'local_e0000000-0000-4000-8000-000000000002', cliSessionId: claudeIds.interrupted, title: 'Quote notes, renamed', isArchived: true }));
  fs.utimesSync(interruptedRecord, new Date(clock + 2000), new Date(clock + 2000));
  clock += 31_000;
  await reader.refresh();
  assert.equal(titleOf('interrupted'), 'Quote notes, renamed');
  assert.ok(reader.version() > before, 'a title change on a shown session moves the version');

  // A transcript that appears after its record (the record was only glanced at): its app title is used.
  const late = 'c1a0de00-0000-4000-8000-999999999999';
  const lateDir = path.join(fixture.home, 'projects', '-work-late');
  fs.mkdirSync(lateDir, { recursive: true });
  fs.writeFileSync(path.join(lateDir, `${late}.jsonl`), `${JSON.stringify({ type: 'user', entrypoint: 'claude-desktop', cwd: '/work/late', timestamp: new Date(clock).toISOString(), message: { content: 'Plant the late beds.' } })}\n`);
  clock += 1000;
  await reader.refresh();
  assert.equal(reader.rows().find((row) => row.id === CLAUDE_PREFIX + late)?.title, 'No transcript');
});

test('archiving a chat already settled by its age moves the version, and the row carries when it was archived', async (t) => {
  const dir = tempDir(t);
  const fixture = buildClaudeFixture(dir);
  const appDir = buildClaudeAppFixture(dir);
  const folder = path.join(appDir, 'a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002');
  let clock = Date.now();
  const reader = openClaudeSessions({ home: fixture.home, appDir, mask: maskSecrets, now: () => clock });
  t.after(() => reader.close());
  const oldRecord = path.join(folder, 'local_e0000000-0000-4000-8000-000000000070.json');
  const write = (fields, mtime) => {
    fs.writeFileSync(oldRecord, JSON.stringify({ sessionId: 'local_e0000000-0000-4000-8000-000000000070', cliSessionId: claudeIds.old, title: 'Old chat', ...fields }));
    fs.utimesSync(oldRecord, new Date(mtime), new Date(mtime));
  };
  write({ isArchived: false }, clock);
  await reader.refresh();
  const row = () => reader.rows().find((item) => item.id === CLAUDE_PREFIX + claudeIds.old);
  assert.deepEqual([row().settledOverride, row().archived, row().archivedAt], ['settled', false, null], 'quiet forty days: settled by itself');
  const before = reader.version();
  const changes = [];
  reader.onChange(() => changes.push(reader.version()));

  const archivedAtMs = clock - 5000;
  write({ isArchived: true, archiveSetAtMs: archivedAtMs }, clock + 1000);
  clock += 31_000;
  await reader.refresh();
  assert.deepEqual([row().settledOverride, row().archived, row().archivedAt], ['settled', true, new Date(archivedAtMs).toISOString()]);
  assert.equal(reader.version(), before + 1, 'the Unsettle mark reads `archived`, so archiving moves the version (and a sender pushes)');
  assert.equal(changes.length, 1);

  // Unarchived: the app keeps the toggle time, but only an archived row carries it.
  write({ isArchived: false, archiveSetAtMs: clock }, clock + 1000);
  clock += 31_000;
  await reader.refresh();
  assert.deepEqual([row().archived, row().archivedAt], [false, null]);
  assert.equal(reader.version(), before + 2);
});
