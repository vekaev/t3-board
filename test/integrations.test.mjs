import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createIntegrations, runCli, extractPreviews } from '../server/integrations.mjs';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

// ---------- a fake Linear and GitHub behind a fake `run` ----------

function tempHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 't3-board-integrations-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function clock(start = Date.parse('2026-03-01T10:00:00.000Z')) {
  let at = start;
  const now = () => at;
  now.advance = (ms) => {
    at += ms;
  };
  return now;
}

function issue(id, extra = {}) {
  return {
    identifier: id,
    title: `Sample ticket ${id}`,
    url: `https://linear.example/issue/${id}`,
    updatedAt: '2026-02-01T00:00:00.000Z',
    state: { name: 'In Progress', type: 'started' },
    assignee: { name: 'Sam Sample', displayName: 'sam' },
    ...extra,
  };
}

function issues(...ids) {
  return Object.fromEntries(ids.map((id) => [id, issue(id)]));
}

function pull(number, extra = {}) {
  const { checks = 'SUCCESS', ...rest } = extra;
  return {
    number,
    title: `Sample change ${number}`,
    state: 'OPEN',
    isDraft: false,
    headRefName: `feature/sample-${number}`,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    commits: { nodes: [{ commit: { statusCheckRollup: checks ? { state: checks } : null } }] },
    ...rest,
  };
}

function ok(json) {
  return { code: 0, stdout: JSON.stringify(json), stderr: '' };
}

function answerLinear(world, document) {
  const data = {};
  const batches = document.matchAll(/(\w+): issues\(filter: \{team: \{key: \{eq: "(\w+)"\}\}, number: \{in: \[([\d, ]*)\]\}\}/g);
  for (const [, alias, key, numbers] of batches) {
    const nodes = numbers.split(',').map((number) => world.issues[`${key}-${number.trim()}`]);
    data[alias] = { nodes: nodes.filter(Boolean) };
  }
  for (const [, alias, id] of document.matchAll(/(\w+): issue\(id: "([\w-]+)"\)/g)) {
    const node = world.issues[world.moved[id] ?? id];
    if (!node) {
      // Like the real API: the first unknown id nulls the whole answer, exit code 3.
      const error = { message: 'Entity not found: Issue', ...(world.namePath ? { path: [alias] } : {}) };
      return { code: 3, stdout: JSON.stringify({ errors: [error], data: null }), stderr: '' };
    }
    data[alias] = node;
  }
  return ok({ data });
}

function answerGithub(world, args) {
  const data = {};
  const errors = [];
  for (const line of args[3].slice('query='.length).split('\n')) {
    const repository = /^(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/.exec(line);
    if (!repository) continue;
    const [, alias, owner, name] = repository;
    data[alias] = {};
    for (const [, pullAlias, number] of line.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/g)) {
      const node = world.prs[`${owner}/${name}#${number}`] ?? null;
      data[alias][pullAlias] = node;
      if (!node) errors.push({ type: 'NOT_FOUND', path: [alias, pullAlias], message: 'Could not resolve to a PullRequest.' });
    }
  }
  if (errors.length === 0) return ok({ data });
  return { code: 1, stdout: JSON.stringify({ data, errors }), stderr: 'gh: Could not resolve to a PullRequest.' };
}

function fakeWorld({ teams = ['AB', 'CD'], issues: known = {}, moved = {}, prs = {}, namePath = true } = {}) {
  const world = { calls: [], teams, issues: known, moved, prs, namePath, intercept: null };
  world.run = async (cmd, args, options = {}) => {
    world.calls.push({ cmd, args, input: options.input, timeoutMs: options.timeoutMs });
    const override = world.intercept?.(cmd, args, options);
    if (override instanceof Error) throw override;
    if (override) return override;
    if (cmd === 'linear' && args[0] === 'team') return ok(world.teams.map((key) => ({ key, name: `Team ${key}` })));
    if (cmd === 'linear' && args[0] === 'api') return answerLinear(world, options.input);
    if (cmd === 'gh') return answerGithub(world, args);
    throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
  };
  return world;
}

function setup(t, options = {}) {
  const now = options.now ?? clock();
  const world = options.world ?? fakeWorld(options);
  const home = options.home ?? tempHome(t);
  const board = createIntegrations({ home, run: world.run, now });
  t.after(() => board.close());
  return { board, world, now, home };
}

const teamCalls = (world) => world.calls.filter((call) => call.cmd === 'linear' && call.args[0] === 'team');
const apiCalls = (world) => world.calls.filter((call) => call.cmd === 'linear' && call.args[0] === 'api');
const batchCalls = (world) => apiCalls(world).filter((call) => call.input.includes('issues(filter:'));
const lookupCalls = (world) => apiCalls(world).filter((call) => call.input.includes('issue(id:'));
const ghCalls = (world) => world.calls.filter((call) => call.cmd === 'gh');
const lookedUp = (call) => [...call.input.matchAll(/issue\(id: "([\w-]+)"\)/g)].map((match) => match[1]);
const askedPulls = (call) => [...call.args[3].matchAll(/pullRequest\(number: (\d+)\)/g)].map((match) => Number(match[1]));
const numbersFor = (call, key) => {
  const lists = [...call.input.matchAll(new RegExp(`eq: "${key}"\\}\\}, number: \\{in: \\[([\\d, ]*)\\]`, 'g'))];
  return lists.map((match) => match[1].split(', ').map(Number));
};
const range = (count, from = 1) => Array.from({ length: count }, (_, index) => from + index);
const cacheFile = (home, name) => JSON.parse(readFileSync(join(home, 'cache', `${name}.json`), 'utf8'));
const failing = (stderr, code = 1) => ({ code, stdout: '', stderr });
const linearApiOnly = (answer) => (cmd, args) => (cmd === 'linear' && args[0] === 'api' ? answer : null);

// ---------- Linear ----------

test('team keys come from `linear team list` and are cached for 24 hours', async (t) => {
  const { board, world, now } = setup(t, { teams: ['AB', 'CD2', 'E'] });
  assert.deepEqual(board.teamKeys(), []);

  await board.refresh();
  assert.deepEqual(board.teamKeys(), ['AB', 'CD2', 'E']);
  assert.deepEqual(teamCalls(world)[0].args, ['team', 'list', '--json', '--no-input']);
  assert.equal(teamCalls(world)[0].timeoutMs, 20_000);

  now.advance(23 * HOUR);
  await board.refresh({ force: true });
  assert.equal(teamCalls(world).length, 1);

  now.advance(2 * HOUR);
  await board.refresh();
  assert.equal(teamCalls(world).length, 2);
});

test('tickets are asked in one call with one alias per team', async (t) => {
  const { board, world } = setup(t, { issues: issues('AB-1', 'AB-2', 'CD-5') });
  board.track({ ticketIds: ['AB-2', 'CD-5', 'AB-1'] });
  await board.refresh();

  assert.equal(apiCalls(world).length, 1);
  const [call] = apiCalls(world);
  assert.deepEqual(call.args, ['api', '--no-input']);
  assert.equal(call.timeoutMs, 20_000);
  assert.match(call.input, /^query \{/);
  assert.ok(call.input.includes('ab_0: issues(filter: {team: {key: {eq: "AB"}}, number: {in: [1, 2]}}, first: 150, includeArchived: true)'));
  assert.ok(call.input.includes('cd_0: issues(filter: {team: {key: {eq: "CD"}}, number: {in: [5]}}, first: 150, includeArchived: true)'));

  const found = board.tickets(['AB-1', 'AB-2', 'CD-5']);
  assert.equal(found.size, 3);
  assert.deepEqual(found.get('CD-5'), {
    id: 'CD-5',
    title: 'Sample ticket CD-5',
    url: 'https://linear.example/issue/CD-5',
    stateName: 'In Progress',
    stateType: 'started',
    assignee: 'Sam Sample',
    updatedAt: '2026-02-01T00:00:00.000Z',
  });
});

test('a team with more than 150 numbers is split into aliases of at most 150', async (t) => {
  const ids = range(310).map((number) => `AB-${number}`);
  const { board, world } = setup(t, { issues: issues(...ids) });
  board.track({ ticketIds: ids });
  await board.refresh();

  assert.equal(apiCalls(world).length, 1);
  const lists = numbersFor(apiCalls(world)[0], 'AB');
  assert.deepEqual(lists.map((list) => list.length), [150, 150, 10]);
  assert.deepEqual(lists.flat(), range(310));
  assert.deepEqual(apiCalls(world)[0].input.match(/\bab_\d+(?=: issues)/g), ['ab_0', 'ab_1', 'ab_2']);
  assert.equal(board.tickets(ids).size, 310);
});

test('many teams are spread over several documents so one query stays small', async (t) => {
  const teams = range(9).map((number) => `T${number}`);
  const ids = teams.map((key) => `${key}-1`);
  const { board, world } = setup(t, { teams, issues: issues(...ids) });
  board.track({ ticketIds: ids });
  await board.refresh();

  assert.deepEqual(apiCalls(world).map((call) => call.input.match(/: issues\(/g).length), [8, 1]);
  assert.equal(board.tickets(ids).size, 9);
});

test('a moved ticket is found by its old id and stored under both ids', async (t) => {
  const { board, world, now, home } = setup(t, { issues: issues('AB-1', 'CD-70'), moved: { 'AB-7': 'CD-70' } });
  board.track({ ticketIds: ['AB-1', 'AB-7'] });
  await board.refresh();

  assert.equal(batchCalls(world).length, 1);
  assert.deepEqual(lookupCalls(world).map(lookedUp), [['AB-7']]);
  const found = board.tickets(['AB-7', 'CD-70']);
  assert.equal(found.get('AB-7').id, 'CD-70');
  assert.deepEqual(found.get('AB-7'), found.get('CD-70'));
  assert.deepEqual(Object.keys(cacheFile(home, 'linear').tickets).sort(), ['AB-1', 'AB-7', 'CD-70']);

  // The next cycle asks for the ticket where it lives now, so no second lookup is needed.
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.equal(lookupCalls(world).length, 1);
  const [, second] = batchCalls(world);
  assert.deepEqual(numbersFor(second, 'AB'), [[1]]);
  assert.deepEqual(numbersFor(second, 'CD'), [[70]]);
});

test('missing ids are retried in halves when Linear does not say which one is unknown', async (t) => {
  const { board, world } = setup(t, { issues: issues('CD-30'), moved: { 'AB-3': 'CD-30' }, namePath: false });
  board.track({ ticketIds: ['AB-1', 'AB-2', 'AB-3', 'AB-4'] });
  await board.refresh();

  assert.deepEqual(lookupCalls(world).map(lookedUp), [
    ['AB-1', 'AB-2', 'AB-3', 'AB-4'],
    ['AB-1', 'AB-2'],
    ['AB-1'],
    ['AB-2'],
    ['AB-3', 'AB-4'],
    ['AB-3'],
    ['AB-4'],
  ]);
  const found = board.tickets(['AB-1', 'AB-2', 'AB-3', 'AB-4']);
  assert.deepEqual([...found.keys()], ['AB-3']);
  assert.equal(found.get('AB-3').id, 'CD-30');
  assert.equal(board.status().linear.ok, true);
});

test('when Linear names the unknown id, only that id is dropped from the retry', async (t) => {
  const { board, world, home } = setup(t, { issues: issues('CD-30'), moved: { 'AB-3': 'CD-30' } });
  board.track({ ticketIds: ['AB-1', 'AB-2', 'AB-3', 'AB-4'] });
  await board.refresh();

  assert.deepEqual(lookupCalls(world).map(lookedUp), [
    ['AB-1', 'AB-2', 'AB-3', 'AB-4'],
    ['AB-2', 'AB-3', 'AB-4'],
    ['AB-3', 'AB-4'],
    ['AB-3'],
  ]);
  assert.deepEqual([...board.tickets(['AB-1', 'AB-2', 'AB-3', 'AB-4']).keys()], ['AB-3']);
  assert.deepEqual(Object.keys(cacheFile(home, 'linear').unknown).sort(), ['AB-1', 'AB-2', 'AB-4']);
});

test('an id Linear does not know is not asked again for 24 hours', async (t) => {
  const { board, world, now, home } = setup(t, { issues: issues('AB-1') });
  board.track({ ticketIds: ['AB-1', 'AB-99'] });
  await board.refresh();
  assert.deepEqual(lookupCalls(world).map(lookedUp), [['AB-99']]);
  assert.equal(board.tickets(['AB-99']).size, 0);

  now.advance(5 * MINUTE);
  await board.refresh();
  assert.equal(lookupCalls(world).length, 1);
  assert.deepEqual(numbersFor(batchCalls(world)[1], 'AB'), [[1]]);

  // The memory survives a restart.
  const restarted = setup(t, { world, now, home });
  restarted.board.track({ ticketIds: ['AB-1', 'AB-99'] });
  now.advance(5 * MINUTE);
  await restarted.board.refresh();
  assert.equal(lookupCalls(world).length, 1);

  now.advance(24 * HOUR);
  await restarted.board.refresh();
  assert.deepEqual(lookupCalls(world).map(lookedUp), [['AB-99'], ['AB-99']]);
});

test('a failed lookup call does not mark ids as unknown', async (t) => {
  const { board, world, now, home } = setup(t, { issues: issues('AB-1', 'CD-70'), moved: { 'AB-7': 'CD-70' } });
  world.intercept = (cmd, args, options) => (options.input?.includes('issue(id:') ? failing('Linear could not be reached', 5) : null);
  board.track({ ticketIds: ['AB-1', 'AB-7'] });
  await board.refresh();

  assert.deepEqual(board.status().linear, { ok: false, refreshedAt: null, error: 'linear failed: Linear could not be reached' });
  assert.deepEqual(cacheFile(home, 'linear').unknown, {});
  assert.equal(board.tickets(['AB-1']).size, 1);

  world.intercept = null;
  now.advance(2 * MINUTE);
  await board.refresh();
  assert.equal(board.tickets(['AB-7']).get('AB-7').id, 'CD-70');
  assert.equal(board.status().linear.ok, true);
});

test('ids and pull requests that are not well formed never reach a query', async (t) => {
  const { board, world } = setup(t, { issues: issues('AB-2') });
  board.track({
    ticketIds: ['ab-2', 'AB-3"}) { title } x: issue(id: "AB-4', 'nope', 'AB-0', null],
    prs: [
      { repo: 'acme/app"}) { id } }', number: 1, state: 'open' },
      { repo: 'acme/app', number: '2; drop', state: 'open' },
      { repo: 'acme/app', number: 3, state: 'open', host: 'git.example.com' },
    ],
  });
  await board.refresh();

  assert.deepEqual(numbersFor(apiCalls(world)[0], 'AB'), [[2]]);
  assert.equal(lookupCalls(world).length, 0);
  assert.equal(ghCalls(world).length, 0);
  assert.equal(board.tickets(['ab-2']).get('ab-2').id, 'AB-2');
});

// ---------- GitHub ----------

test('pull requests are asked in chunks of at most 40, grouped by repository', async (t) => {
  const prs = {};
  const tracked = [];
  for (const [repo, count] of [['acme/app', 50], ['acme/api', 30], ['sample/tools', 15]]) {
    for (const number of range(count)) {
      prs[`${repo}#${number}`] = pull(number);
      tracked.push({ repo, number, state: 'open' });
    }
  }
  const { board, world } = setup(t, { prs });
  board.track({ prs: tracked });
  await board.refresh();

  const calls = ghCalls(world);
  assert.deepEqual(calls.map((call) => askedPulls(call).length), [40, 40, 15]);
  for (const call of calls) {
    assert.deepEqual(call.args.slice(0, 3), ['api', 'graphql', '-f']);
    assert.match(call.args[3], /^query=query \{/);
    assert.equal(call.args.length, 4);
    assert.equal(call.timeoutMs, 20_000);
    const repos = [...call.args[3].matchAll(/repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)].map((match) => `${match[1]}/${match[2]}`);
    assert.equal(new Set(repos).size, repos.length, 'one alias per repository in a call');
  }
  assert.equal(tracked.filter((pr) => board.livePr(pr.repo, pr.number)).length, 95);
});

test('GitHub answers are mapped to the contract enums', async (t) => {
  const prs = {
    'acme/app#1': pull(1, { isDraft: true }),
    'acme/app#2': pull(2, { reviewDecision: 'APPROVED', mergeable: 'CONFLICTING', checks: 'FAILURE' }),
    'acme/app#3': pull(3, { reviewDecision: 'CHANGES_REQUESTED', mergeable: 'UNKNOWN', checks: 'ERROR' }),
    'acme/app#4': pull(4, { reviewDecision: 'REVIEW_REQUIRED', checks: 'PENDING' }),
    'acme/app#5': pull(5, { checks: 'EXPECTED' }),
    'acme/app#6': pull(6, { state: 'MERGED', reviewDecision: 'APPROVED', mergeable: 'UNKNOWN', checks: null }),
    'acme/app#7': pull(7, { state: 'CLOSED', commits: { nodes: [] } }),
  };
  const { board, now } = setup(t, { prs });
  board.track({ prs: range(7).map((number) => ({ repo: 'acme/app', number, state: 'open' })) });
  await board.refresh();

  const fetchedAt = new Date(now()).toISOString();
  assert.deepEqual(board.livePr('acme/app', 1), {
    state: 'open',
    isDraft: true,
    review: null,
    mergeable: 'mergeable',
    checks: 'passing',
    title: 'Sample change 1',
    headBranch: 'feature/sample-1',
    previews: [],
    fetchedAt,
  });
  const brief = (number) => {
    const { state, isDraft, review, mergeable, checks } = board.livePr('acme/app', number);
    return [state, isDraft, review, mergeable, checks];
  };
  assert.deepEqual(brief(2), ['open', false, 'approved', 'conflicting', 'failing']);
  assert.deepEqual(brief(3), ['open', false, 'changes_requested', null, 'failing']);
  assert.deepEqual(brief(4), ['open', false, 'review_required', 'mergeable', 'pending']);
  assert.deepEqual(brief(5), ['open', false, null, 'mergeable', 'pending']);
  assert.deepEqual(brief(6), ['merged', false, 'approved', null, null]);
  assert.deepEqual(brief(7), ['closed', false, null, 'mergeable', null]);
  assert.equal(board.livePr('Acme/App', 2).state, 'open', 'the repository name is not case sensitive');
  assert.equal(board.livePr('acme/app', 99), undefined);

  // While GitHub recomputes mergeability it says UNKNOWN: the last known answer stays.
  prs['acme/app#4'].mergeable = 'UNKNOWN';
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.equal(board.livePr('acme/app', 4).mergeable, 'mergeable');
  assert.equal(board.livePr('acme/app', 4).fetchedAt, new Date(now()).toISOString());
});

test('merged and closed pull requests are final and never fetched again', async (t) => {
  const prs = {
    'acme/app#1': pull(1),
    'acme/app#2': pull(2, { state: 'MERGED' }),
    'acme/app#3': pull(3, { state: 'MERGED' }),
    'acme/app#4': pull(4, { state: 'CLOSED' }),
  };
  const { board, world, now } = setup(t, { prs });
  board.track({
    prs: [
      { repo: 'acme/app', number: 1, state: 'open' },
      { repo: 'acme/app', number: 2, state: 'merged' }, // never seen live: looked at once
      { repo: 'acme/app', number: 3, state: 'open' }, // T3 still says open, GitHub says merged
      { repo: 'acme/app', number: 4, state: 'closed' },
      { repo: 'acme/app', number: 5, state: 'open' }, // GitHub does not know it
      { repo: 'acme/app', number: 6, state: 'merged' }, // GitHub does not know it
    ],
  });
  await board.refresh();
  assert.deepEqual(askedPulls(ghCalls(world)[0]), [1, 2, 3, 4, 5, 6]);
  assert.equal(board.status().github.ok, true);
  assert.equal(board.livePr('acme/app', 3).state, 'merged');
  assert.equal(board.livePr('acme/app', 5), undefined);

  now.advance(5 * MINUTE);
  await board.refresh();
  assert.deepEqual(askedPulls(ghCalls(world)[1]), [1]);

  // An open link GitHub did not know is tried again a day later; a finished one is not.
  now.advance(24 * HOUR);
  await board.refresh();
  assert.deepEqual(askedPulls(ghCalls(world)[2]), [1, 5]);

  prs['acme/app#1'].state = 'MERGED';
  prs['acme/app#5'] = pull(5, { state: 'CLOSED' });
  now.advance(24 * HOUR);
  await board.refresh();
  assert.deepEqual(askedPulls(ghCalls(world)[3]), [1, 5]);

  now.advance(48 * HOUR);
  await board.refresh({ force: true });
  assert.equal(ghCalls(world).length, 4, 'nothing is open any more, so nothing is asked');
});

test('a GitHub failure keeps the cached pull requests', async (t) => {
  const { board, world, now } = setup(t, { prs: { 'acme/app#1': pull(1) } });
  board.track({ prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });
  await board.refresh();
  const before = board.livePr('acme/app', 1);

  world.intercept = (cmd) => (cmd === 'gh' ? failing('gh: HTTP 502') : null);
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.equal(board.status().github.ok, false);
  assert.equal(board.status().github.error, 'gh failed: HTTP 502');
  assert.deepEqual(board.livePr('acme/app', 1), before);
  assert.equal(board.status().linear.ok, true, 'Linear is not affected');
});

// ---------- scheduling ----------

test('a second refresh while one runs returns the running promise', async (t) => {
  const { board, world } = setup(t, { issues: issues('AB-1') });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  world.intercept = (cmd, args) => (args[0] === 'team' ? gate.then(() => ok([{ key: 'AB' }])) : null);
  board.track({ ticketIds: ['AB-1'] });

  const first = board.refresh();
  const second = board.refresh();
  assert.equal(first, second);
  release();
  await first;
  assert.equal(teamCalls(world).length, 1);
  assert.equal(apiCalls(world).length, 1);
});

test('a forced refresh that arrives during a plain one runs right after it', async (t) => {
  const { board, world } = setup(t, { issues: issues('AB-1') });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  world.intercept = (cmd, args) => (args[0] === 'team' ? gate.then(() => ok([{ key: 'AB' }])) : null);
  board.track({ ticketIds: ['AB-1'] });

  const plain = board.refresh();
  const forced = board.refresh({ force: true });
  assert.equal(plain, forced);
  release();
  await forced;
  assert.equal(apiCalls(world).length, 2);
});

test('each service is refreshed at most every 5 minutes unless forced', async (t) => {
  const { board, world, now } = setup(t, { issues: issues('AB-1', 'AB-2'), prs: { 'acme/app#1': pull(1) } });
  board.track({ ticketIds: ['AB-1'], prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });
  await board.refresh();
  assert.equal(apiCalls(world).length, 1);
  assert.equal(ghCalls(world).length, 1);

  await board.refresh();
  now.advance(5 * MINUTE - 1);
  await board.refresh();
  assert.equal(apiCalls(world).length, 1);
  assert.equal(ghCalls(world).length, 1);

  now.advance(1);
  await board.refresh();
  assert.equal(apiCalls(world).length, 2);
  assert.equal(ghCalls(world).length, 2);

  await board.refresh({ force: true });
  assert.equal(apiCalls(world).length, 3);
  assert.equal(ghCalls(world).length, 3);

  // A new id does not wait for the next 5 minute slot, only for a short gap.
  board.track({ ticketIds: ['AB-1', 'AB-2'] });
  await board.refresh();
  assert.equal(apiCalls(world).length, 3);
  now.advance(5 * SECOND);
  await board.refresh();
  assert.equal(apiCalls(world).length, 4);
  assert.equal(ghCalls(world).length, 3);
  assert.equal(board.tickets(['AB-2']).size, 1);
});

test('after a failure the next tries wait 2, then 5, then 15 minutes, and the old cache stays', async (t) => {
  const { board, world, now } = setup(t, { issues: issues('AB-1') });
  board.track({ ticketIds: ['AB-1'] });
  await board.refresh();
  const refreshedAt = board.status().linear.refreshedAt;
  assert.equal(refreshedAt, new Date(now()).toISOString());

  world.intercept = linearApiOnly(failing('boom'));
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.equal(apiCalls(world).length, 2);
  assert.deepEqual(board.status().linear, { ok: false, refreshedAt, error: 'linear failed: boom' });
  assert.equal(board.tickets(['AB-1']).size, 1);

  for (const wait of [2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 15 * MINUTE]) {
    const before = apiCalls(world).length;
    now.advance(wait - 1);
    await board.refresh();
    assert.equal(apiCalls(world).length, before, `no call before ${wait / MINUTE} minutes have passed`);
    now.advance(1);
    if (wait === 15 * MINUTE && before === 5) world.intercept = null;
    await board.refresh();
    assert.equal(apiCalls(world).length, before + 1, `one call after ${wait / MINUTE} minutes`);
  }
  assert.deepEqual(board.status().linear, { ok: true, refreshedAt: new Date(now()).toISOString(), error: null });

  now.advance(5 * MINUTE - 1);
  await board.refresh();
  assert.equal(apiCalls(world).length, 6, 'back to the normal 5 minute pace');
});

test('a forced refresh ignores the backoff', async (t) => {
  const { board, world } = setup(t, { issues: issues('AB-1') });
  world.intercept = linearApiOnly(failing('boom'));
  board.track({ ticketIds: ['AB-1'] });
  await board.refresh();
  await board.refresh();
  assert.equal(apiCalls(world).length, 1);
  await board.refresh({ force: true });
  assert.equal(apiCalls(world).length, 2);
});

test('failures give a short human error and never throw', async (t) => {
  const missing = (cmd) => Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
  const cases = [
    [(cmd) => missing(cmd), 'linear CLI not found', 'gh CLI not found'],
    [() => failing('error: no usable API key', 4), 'linear is not logged in', 'gh is not logged in'],
    [(cmd) => (cmd === 'gh' ? failing('To get started with GitHub CLI, please run:  gh auth login', 4) : null), null, 'gh is not logged in'],
    [(cmd) => (cmd === 'gh' ? failing('gh: Bad credentials (HTTP 401)') : null), null, 'gh is not logged in'],
    [() => Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), 'linear timed out after 20 s', 'gh timed out after 20 s'],
    [() => ({ code: 0, stdout: 'not json', stderr: '' }), 'linear failed: the team list could not be read', 'gh failed: exit code 0'],
  ];
  for (const [intercept, linearError, githubError] of cases) {
    const { board, world } = setup(t, { prs: { 'acme/app#1': pull(1) } });
    world.intercept = intercept;
    board.track({ ticketIds: ['AB-1'], prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });
    await board.refresh();
    const status = board.status();
    if (linearError) assert.deepEqual(status.linear, { ok: false, refreshedAt: null, error: linearError });
    assert.deepEqual(status.github, { ok: false, refreshedAt: null, error: githubError });
    assert.deepEqual(board.teamKeys(), linearError ? [] : ['AB', 'CD']);
  }
});

test('only the first line of stderr is kept, cut to 200 characters, with tokens blanked', async (t) => {
  const { board, world, home } = setup(t);
  const stderr = `error: refused lin_api_${'x'.repeat(30)} and ghp_${'z'.repeat(30)} ${'y'.repeat(400)}\nsecond line gho_${'q'.repeat(30)}`;
  world.intercept = () => failing(stderr);
  board.track({ prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });
  await board.refresh();

  for (const { error } of Object.values(board.status())) {
    assert.ok(error.length <= 'linear failed: '.length + 200);
    assert.doesNotMatch(error, /lin_api_|ghp_|gho_|second line/);
  }
  assert.match(board.status().linear.error, /^linear failed: refused ••••/);
  const stored = readdirSync(join(home, 'cache')).map((name) => readFileSync(join(home, 'cache', name), 'utf8')).join('\n');
  assert.doesNotMatch(stored, /lin_api_|ghp_|gho_/);
});

test('reading an id that is not cached starts a refresh in the background', async (t) => {
  const { board, world } = setup(t, { issues: issues('AB-1') });
  const changed = new Promise((resolve) => board.onChange(resolve));
  assert.equal(board.tickets(['AB-1']).size, 0);
  assert.equal(world.calls.length, 0, 'the read itself calls nothing');

  assert.equal(await changed, 'linear');
  assert.equal(board.tickets(['AB-1']).get('AB-1').id, 'AB-1');
  assert.deepEqual(numbersFor(apiCalls(world)[0], 'AB'), [[1]]);
});

// ---------- cache, change events, off switch ----------

test('the caches are written atomically and loaded on start', async (t) => {
  const first = setup(t, { issues: issues('AB-1'), prs: { 'acme/app#1': pull(1) } });
  first.board.track({ ticketIds: ['AB-1'], prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });
  await first.board.refresh();
  assert.deepEqual(readdirSync(join(first.home, 'cache')).sort(), ['github.json', 'linear.json']);

  const silent = fakeWorld();
  const second = setup(t, { world: silent, now: first.now, home: first.home });
  assert.deepEqual(second.board.teamKeys(), ['AB', 'CD']);
  assert.deepEqual(second.board.tickets(['AB-1']), first.board.tickets(['AB-1']));
  assert.deepEqual(second.board.livePr('acme/app', 1), first.board.livePr('acme/app', 1));
  assert.deepEqual(second.board.status(), first.board.status());
  await second.board.refresh();
  assert.equal(silent.calls.length, 0, 'a restart inside the 5 minutes asks nothing');
});

test('a broken cache file is ignored', async (t) => {
  const home = tempHome(t);
  mkdirSync(join(home, 'cache'), { recursive: true });
  writeFileSync(join(home, 'cache', 'linear.json'), '{ not json');
  writeFileSync(join(home, 'cache', 'github.json'), '[1, 2, 3]');
  const { board } = setup(t, { home, issues: issues('AB-1') });
  assert.deepEqual(board.teamKeys(), []);

  board.track({ ticketIds: ['AB-1'] });
  await board.refresh();
  assert.equal(board.tickets(['AB-1']).size, 1);
  assert.deepEqual(Object.keys(cacheFile(home, 'linear').tickets), ['AB-1']);
});

test('onChange fires only when cached data or a status really changed', async (t) => {
  const { board, world, now } = setup(t, { issues: issues('AB-1'), prs: { 'acme/app#1': pull(1) } });
  const events = [];
  const stop = board.onChange((what) => events.push(what));
  board.track({ ticketIds: ['AB-1'], prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });
  await board.refresh();
  assert.deepEqual(events, ['linear', 'github']);

  now.advance(5 * MINUTE);
  await board.refresh();
  assert.deepEqual(events, ['linear', 'github'], 'the same answers are not a change');

  world.issues['AB-1'].state = { name: 'Done', type: 'completed' };
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.deepEqual(events, ['linear', 'github', 'linear']);
  assert.equal(board.tickets(['AB-1']).get('AB-1').stateType, 'completed');

  world.prs['acme/app#1'].isDraft = true;
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.deepEqual(events, ['linear', 'github', 'linear', 'github']);

  world.intercept = (cmd) => (cmd === 'gh' ? failing('gh: HTTP 502') : null);
  now.advance(5 * MINUTE);
  await board.refresh();
  assert.deepEqual(events, ['linear', 'github', 'linear', 'github', 'github'], 'a new failure is shown at once');

  stop();
  world.intercept = null;
  await board.refresh({ force: true });
  assert.equal(events.length, 5);
});

test('disabled mode calls nothing and reports "off"', async (t) => {
  const home = tempHome(t);
  const world = fakeWorld({ issues: issues('AB-1') });
  const board = createIntegrations({ home, disabled: true, run: world.run });
  const events = [];
  board.onChange((what) => events.push(what));
  board.track({ ticketIds: ['AB-1'], prs: [{ repo: 'acme/app', number: 1, state: 'open' }] });

  assert.deepEqual(board.teamKeys(), []);
  assert.deepEqual(board.tickets(['AB-1']), new Map());
  assert.equal(board.livePr('acme/app', 1), undefined);
  assert.equal(await board.refresh({ force: true }), undefined);
  assert.deepEqual(board.status(), {
    linear: { ok: false, refreshedAt: null, error: 'off' },
    github: { ok: false, refreshedAt: null, error: 'off' },
  });
  assert.equal(world.calls.length, 0);
  assert.deepEqual(events, []);
  assert.equal(existsSync(join(home, 'cache')), false);
});

// ---------- read-only guard ----------

test('every call is one of the three read-only commands, with no `or` filter and no --paginate', async (t) => {
  const ids = [...range(310).map((number) => `AB-${number}`), 'CD-1', 'CD-2', 'AB-900', 'AB-901', 'ZZ-5'];
  const prs = Object.fromEntries(range(60).map((number) => [`acme/app#${number}`, pull(number)]));
  const { board, world, now } = setup(t, {
    issues: issues(...range(310).map((number) => `AB-${number}`), 'CD-1', 'CD-70'),
    moved: { 'AB-900': 'CD-70' },
    prs,
    namePath: false,
  });
  board.track({ ticketIds: ids, prs: range(62).map((number) => ({ repo: 'acme/app', number, state: 'open' })) });
  await board.refresh();
  now.advance(5 * MINUTE);
  await board.refresh({ force: true });

  assert.ok(batchCalls(world).length >= 2 && lookupCalls(world).length >= 2 && ghCalls(world).length >= 3);
  const mutationField = /\b\w*(Create|Update|Delete|Archive|Unarchive|Remove|Add|Merge|Close)\w*\s*\(/;
  for (const call of world.calls) {
    assert.ok(!call.args.some((arg) => String(arg).includes('--paginate')), 'never --paginate');
    const document = call.cmd === 'gh' ? call.args[3].slice('query='.length) : call.input;
    if (call.cmd === 'linear' && call.args[0] === 'team') {
      assert.deepEqual(call.args, ['team', 'list', '--json', '--no-input']);
      continue;
    }
    if (call.cmd === 'linear') assert.deepEqual(call.args, ['api', '--no-input']);
    else assert.deepEqual([call.cmd, ...call.args.slice(0, 3)], ['gh', 'api', 'graphql', '-f']);
    assert.match(document, /^query \{/);
    assert.doesNotMatch(document, /\bor\s*:/i, 'never an `or` filter');
    assert.doesNotMatch(document, /\b(mutation|subscription)\b/i);
    assert.doesNotMatch(document, mutationField);
    assert.doesNotMatch(document, /\$|after\s*:/, 'no variables, no cursors');
  }
});

// ---------- the default runner ----------

test('runCli passes stdin, reports the exit code and extends PATH', async () => {
  const echo = await runCli(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'query { sample }' });
  assert.deepEqual(echo, { code: 0, stdout: 'query { sample }', stderr: '' });

  const failed = await runCli(process.execPath, ['-e', 'console.error("nope"); process.exit(3)']);
  assert.deepEqual(failed, { code: 3, stdout: '', stderr: 'nope\n' });

  const path = await runCli(process.execPath, ['-e', 'process.stdout.write(process.env.PATH)']);
  assert.ok(path.stdout.split(':').includes('/opt/homebrew/bin'));
  assert.ok(path.stdout.split(':').includes('/usr/local/bin'));
});

test('runCli rejects for a missing program and for a timeout', async () => {
  await assert.rejects(runCli('t3-board-no-such-program', ['--version']), { code: 'ENOENT' });

  const started = Date.now();
  await assert.rejects(runCli(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 150 }), { code: 'ETIMEDOUT' });
  assert.ok(Date.now() - started < 5000);
});

// ---------- preview links from CI bot comments ----------

const bot = (body, login = 'github-actions') => ({ author: { login, __typename: 'Bot' }, body });
const person = (body) => ({ author: { login: 'someone', __typename: 'User' }, body });

test('preview links are taken from bot comments, newest first, and nothing else', () => {
  const comments = [
    bot('<!-- preview-deploy -->\nPreview: https://old-branch.example-preview.io\n'),
    person('Looks good, see https://evil-preview.example.com/steal'),
    bot('Review thread: [notification](https://acme.slack.com/archives/C1/p1) and https://github.com/acme/app/actions/runs/1', 'github-actions'),
    bot('<!-- preview-deploy -->\n| App | https://my-branch.example-preview.io |\n| API | https://my-branch.api.example-preview.io/ |\nLogs: https://github.com/acme/app/actions/runs/2\nDashboard https://vercel.com/acme/app/abc'),
    bot('ENG-12 linked: https://linear.app/acme/issue/ENG-12', 'linear'),
  ];
  assert.deepEqual(extractPreviews(comments), [
    { url: 'https://my-branch.example-preview.io', host: 'my-branch.example-preview.io', kind: 'app' },
    { url: 'https://my-branch.api.example-preview.io', host: 'my-branch.api.example-preview.io', kind: 'api' },
  ], 'the newest bot comment with previews wins; the older deployment and a person\'s link are left out');

  assert.deepEqual(extractPreviews([bot('Deployed to https://app-git-feature-acme.vercel.app. Inspect: https://vercel.com/acme/app/xyz')]).map((item) => item.url),
    ['https://app-git-feature-acme.vercel.app'], 'a known preview host needs no "preview" word; the trailing dot is cut');
  assert.deepEqual(extractPreviews([bot('Your preview is ready: https://staging-42.acme-internal.dev/login and a screenshot https://cdn.acme-internal.dev/shot.png')]).map((item) => item.url),
    ['https://staging-42.acme-internal.dev/login'], 'a comment about a preview may name any host, but not an image');
  assert.deepEqual(extractPreviews([bot('Coverage report: https://reports.acme-internal.dev/run/9')]), [], 'not about a preview, not a preview host');
  assert.deepEqual(extractPreviews([bot('preview http://plain.example-preview.io and javascript:alert(1) and https://user:pw@x.example-preview.io')]), [], 'https only, no credentials');
  assert.equal(extractPreviews([bot(Array.from({ length: 9 }, (_, i) => `https://p${i}.example-preview.io`).join(' '))]).length, 4, 'at most four');
  assert.deepEqual(
    extractPreviews([bot('<!-- preview -->\nAPI https://b.svc.acmeapi.com\nLogs https://acme.us.signoz.cloud/logs\nApp https://b.example-preview.io\nBilling https://b.api.example-preview.io')]).map((item) => [item.kind, item.host]),
    [['app', 'b.example-preview.io'], ['api', 'b.svc.acmeapi.com'], ['api', 'b.api.example-preview.io']],
    'the page comes first, services after it; a log viewer is not a preview',
  );
  assert.deepEqual(extractPreviews(null), []);
  assert.deepEqual(extractPreviews([{ author: null, body: 'preview https://x.example-preview.io' }, { author: { __typename: 'Bot' }, body: 7 }]), []);
});

test('only open pull requests are asked for comments, and their previews are kept', async (t) => {
  const prs = {
    'acme/app#1': pull(1, { comments: { nodes: [bot('<!-- preview -->\nhttps://one.example-preview.io')] } }),
    'acme/app#2': pull(2, { state: 'MERGED', comments: { nodes: [bot('<!-- preview -->\nhttps://two.example-preview.io')] } }),
  };
  const { board, world } = setup(t, { prs });
  board.track({ prs: [{ repo: 'acme/app', number: 1, state: 'open' }, { repo: 'acme/app', number: 2, state: 'merged' }] });
  await board.refresh();
  const document = ghCalls(world)[0].args[3];
  assert.match(document, /p1: pullRequest\(number: 1\) \{ \.\.\.G \}/);
  assert.match(document, /p2: pullRequest\(number: 2\) \{ \.\.\.F \}/);
  assert.match(document, /fragment G on PullRequest \{ \.\.\.F comments\(last: 30\)/);
  assert.deepEqual(board.livePr('acme/app', 1).previews.map((item) => item.url), ['https://one.example-preview.io']);
  assert.deepEqual(board.livePr('acme/app', 2).previews, [], 'a merged pull request shows no preview');

  const { board: plain, world: plainWorld } = setup(t, { prs });
  plain.track({ prs: [{ repo: 'acme/app', number: 2, state: 'merged' }] });
  await plain.refresh();
  assert.doesNotMatch(ghCalls(plainWorld)[0].args[3], /fragment G/, 'no comments fragment when nothing is open');
});
