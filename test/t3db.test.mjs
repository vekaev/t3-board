import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openT3, toLastWords } from '../server/t3db.mjs';
import { deriveThread } from '../server/derive.mjs';
import { buildFixture, ids, hiddenIds, expected, projects, ENVIRONMENT_ID, FAKE_SECRET, SEARCH_WORDS } from './fixture.mjs';

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const tempDirs = [];

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 't3-board-t3db-'));
  tempDirs.push(dir);
  return dir;
}

function fileHash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

// A private copy of the fixture that a test may damage.
function fixtureCopy(source) {
  const dir = tempDir();
  cpSync(source, dir, { recursive: true });
  return { dir, dbPath: join(dir, 'userdata', 'statev2.sqlite') };
}

function alter(dbPath, sql) {
  const db = new DatabaseSync(dbPath);
  db.exec(sql);
  db.close();
}

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('reading the fixture', () => {
  let fixture;
  let hashBefore;
  let t3;
  let rows;
  let threads;

  before(() => {
    fixture = buildFixture(tempDir(), { now: NOW });
    hashBefore = fileHash(fixture.dbPath);
    t3 = openT3({ t3Home: fixture.t3Home });
    rows = t3.threadRows();
    threads = new Map(rows.map((row) => [row.id, deriveThread(row, { now: NOW, environmentId: t3.environmentId })]));
  });

  after(() => t3.close());

  test('the fixture builds in well under 300 ms', () => {
    const started = performance.now();
    buildFixture(tempDir(), { now: NOW });
    assert.ok(performance.now() - started < 300);
  });

  test('environment id, database path and change counter', () => {
    assert.equal(t3.environmentId, ENVIRONMENT_ID);
    assert.equal(t3.dbPath, fixture.dbPath);
    assert.equal(typeof t3.dataVersion(), 'number');
    assert.ok(t3.dataVersion() > 0);
    assert.deepEqual(t3.warnings, []);
  });

  test('projects: deleted ones are left out', () => {
    assert.deepEqual(t3.projects(), [
      { id: projects.bakery, title: 'bakery-site', workspaceRoot: '/tmp/fixture/bakery-site', pinned: true },
      { id: projects.garden, title: 'garden-planner', workspaceRoot: '/tmp/fixture/garden-planner', pinned: false },
    ]);
  });

  test('threadRows lists every listed thread once, forks included', () => {
    assert.deepEqual(rows.map((row) => row.id).sort(), Object.values(ids).sort());
  });

  test('subagent, side-chat, archived and deleted threads are hidden', () => {
    const listed = new Set(rows.map((row) => row.id));
    for (const [name, id] of Object.entries(hiddenIds)) assert.equal(listed.has(id), false, name);
  });

  test('every fixture thread gets the status, section, lane, stuck and needs-me it was built for', () => {
    for (const [name, want] of Object.entries(expected)) {
      const thread = threads.get(ids[name]);
      const got = {
        status: thread.status, section: thread.section, lane: thread.lane,
        stuck: thread.stuck?.reason ?? null, needsMe: thread.needsMe?.reason ?? null, unread: thread.unread,
      };
      assert.deepEqual(got, want, name);
    }
  });

  test('the fixture covers every status, section and lane', () => {
    const seen = (key) => new Set([...threads.values()].map((thread) => thread[key]));
    assert.deepEqual([...seen('status')].sort(), ['approval', 'failed', 'idle', 'input', 'limited', 'ready', 'waiting', 'working']);
    assert.deepEqual([...seen('section')].sort(), ['active', 'pinned', 'settled', 'snoozed']);
    assert.deepEqual([...seen('lane')].sort(), ['done', 'idle', 'needs-me', 'review', 'stuck', 'working']);
  });

  test('the pending question text reaches needsMe', () => {
    assert.equal(threads.get(ids.input).needsMe.question, 'Which layout should the cake page use?');
    assert.equal(threads.get(ids.approval).needsMe.question, 'Run the order table migration');
    assert.equal(threads.get(ids.readyQuestion).needsMe.question, 'Should I go with the two-column version?');
  });

  test('last messages: the real user message, not an agent notice in the user role', () => {
    const thread = threads.get(ids.ready);
    assert.equal(thread.lastUserText, 'Use the staging key •••• to update the opening hours table.');
    assert.equal(thread.lastAssistantText, 'Done. The opening hours table is updated and the sourdough schedule moved to Friday.');
    assert.ok(Date.parse(thread.lastAssistantAt) > Date.parse(thread.lastUserAt));
    assert.deepEqual([threads.get(ids.idle).lastUserText, threads.get(ids.idle).lastAssistantText], [null, null]);
  });

  test('no derived thread carries the fake secret', () => {
    assert.ok(rows.some((row) => row.lastUserText?.includes(FAKE_SECRET)), 'the raw row still has it');
    assert.equal(JSON.stringify([...threads.values()]).includes(FAKE_SECRET), false);
  });

  test('last activity is the newest message or run time, not updated_at', () => {
    const thread = threads.get(ids.ready);
    assert.equal(thread.lastActivityAt, new Date(NOW - 180 * 60_000).toISOString());
    assert.notEqual(thread.lastActivityAt, thread.updatedAt);
    assert.equal(threads.get(ids.idle).lastActivityAt, threads.get(ids.idle).updatedAt);
  });

  test('run facts: presented run, run count, held queue', () => {
    assert.deepEqual(threads.get(ids.failed).lastRun.status, 'failed');
    assert.equal(threads.get(ids.failed).runCount, 2);
    assert.equal(threads.get(ids.queuedHeld).lastRun.status, 'completed');
    assert.equal(threads.get(ids.queuedHeld).runCount, 2);
    assert.equal(threads.get(ids.queuedOld).lastRun.status, 'queued');
    assert.equal(threads.get(ids.idle).lastRun, null);
  });

  test('item and subagent counts', () => {
    assert.equal(threads.get(ids.long).itemCount, 96);
    assert.equal(threads.get(ids.idle).itemCount, 0);
    assert.deepEqual(threads.get(ids.waiting).subagents, { running: 1, total: 2 });
    assert.deepEqual(threads.get(ids.ready).subagents, { running: 0, total: 0 });
  });

  test('fork family: parent and root ids', () => {
    const root = threads.get(ids.forkRoot);
    const child = threads.get(ids.forkChild);
    const grandchild = threads.get(ids.forkGrandchild);
    assert.deepEqual([root.isFork, root.parentThreadId, root.rootThreadId], [false, null, ids.forkRoot]);
    assert.deepEqual([child.isFork, child.parentThreadId, child.rootThreadId], [true, ids.forkRoot, ids.forkRoot]);
    assert.deepEqual([grandchild.isFork, grandchild.parentThreadId, grandchild.rootThreadId], [true, ids.forkChild, ids.forkRoot]);
  });

  test('pull requests: every state, with the dismissed link dropped', () => {
    const thread = threads.get(ids.manyPrs);
    assert.deepEqual(thread.prs.map((pr) => [pr.number, pr.state, pr.isDraft, pr.checks, pr.review, pr.mergeable]), [
      [11, 'open', false, 'failing', 'review_required', 'conflicting'],
      [12, 'open', true, 'passing', null, 'mergeable'],
      [13, 'open', false, 'passing', 'approved', 'mergeable'],
      [14, 'merged', false, 'passing', 'approved', null],
      [15, 'closed', false, null, 'changes_requested', 'mergeable'],
    ]);
    assert.deepEqual(thread.prs[0], {
      repo: 'acme/bakery-site', number: 11, url: 'https://github.com/acme/bakery-site/pull/11', title: 'Tidy the cart page',
      state: 'open', isDraft: false, checks: 'failing', review: 'review_required', mergeable: 'conflicting',
      headBranch: 'sam/shop-42-tidy-cart', live: false, syncedAt: '2026-11-01T10:05:00.000Z',
    });
    assert.deepEqual(thread.prRollup, { open: 3, merged: 1, closed: 1, tone: 'failing' });
    assert.deepEqual(threads.get(ids.mergedPrs).prRollup, { open: 0, merged: 2, closed: 0, tone: 'merged' });
    assert.deepEqual(threads.get(ids.draftPr).prRollup, { open: 1, merged: 0, closed: 0, tone: 'draft' });
    assert.deepEqual(threads.get(ids.unread).prRollup, { open: 1, merged: 0, closed: 0, tone: 'approved' });
    assert.equal(threads.get(ids.ready).prRollup, null);
  });

  test('openUrl points at the thread in this environment', () => {
    assert.equal(threads.get(ids.ready).openUrl, `t3code://threads/${ENVIRONMENT_ID}/${ids.ready}`);
  });

  describe('threadDetail', () => {
    test('the last words: my real last message and the agent\'s whole last answer, secrets masked', () => {
      const words = t3.threadDetail(ids.ready).lastWords;
      assert.equal(words.user.text, 'Use the staging key •••• to update the opening hours table.');
      assert.equal(words.agent.text, 'Done. The opening hours table is updated and the sourdough schedule moved to Friday.');
      assert.deepEqual([words.user.cut, words.agent.cut], [false, false]);
      assert.ok(Date.parse(words.agent.at) > Date.parse(words.user.at));
      assert.deepEqual(t3.threadDetail(ids.idle).lastWords, { user: null, agent: null });
    });

    test('unknown, deleted and odd ids give null', () => {
      assert.equal(t3.threadDetail('no-such-thread'), null);
      assert.equal(t3.threadDetail(hiddenIds.deleted), null);
      assert.equal(t3.threadDetail(undefined), null);
      assert.equal(t3.threadDetail("x' OR 1=1 --"), null);
    });

    test('pending questions with their options; resolved ones are left out', () => {
      const { pendingQuestions } = t3.threadDetail(ids.input);
      assert.deepEqual(pendingQuestions.map((entry) => [entry.header, entry.question]), [
        ['Layout', 'Which layout should the cake page use?'],
        ['Prices', 'Show prices on the cards?'],
      ]);
      assert.deepEqual(pendingQuestions[0].options, [
        { label: 'Grid', description: 'Three cakes per row' },
        { label: 'List', description: 'One cake per row' },
      ]);
      assert.equal(pendingQuestions[0].askedAt, new Date(NOW - 12 * 60_000).toISOString());
    });

    test('an approval request shows as one question without options; auth refresh shows nothing', () => {
      assert.deepEqual(t3.threadDetail(ids.approval).pendingQuestions.map((entry) => [entry.question, entry.options]), [['Run the order table migration', []]]);
      assert.deepEqual(t3.threadDetail(ids.authRefresh).pendingQuestions, []);
      assert.deepEqual(t3.threadDetail(ids.ready).pendingQuestions, []);
    });

    test('timeline: the last 60 items, oldest first, tool items folded into one row', () => {
      const { timeline } = t3.threadDetail(ids.long);
      const ordinals = timeline.map((entry) => entry.ordinal);
      assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b));
      const itemsShown = timeline.reduce((sum, entry) => sum + (entry.tools ? Object.values(entry.tools).reduce((a, b) => a + b, 0) : 1), 0);
      assert.equal(itemsShown, 60);
      assert.equal(timeline.at(-1).text, 'The catalogue is rewritten. Every loaf has a new description.');
      assert.equal(timeline.at(-1).kind, 'assistant');
      const tools = timeline.filter((entry) => entry.kind === 'tools');
      assert.ok(tools.length > 0);
      assert.deepEqual(tools.at(-1).tools, { Bash: 2, Edit: 1, Read: 1 });
      assert.equal(tools.at(-1).text, 'Bash ×2, Edit, Read');
      for (let index = 1; index < timeline.length; index += 1) {
        assert.ok(!(timeline[index].kind === 'tools' && timeline[index - 1].kind === 'tools'), 'two tool rows in a row');
      }
      assert.ok(timeline.every((entry) => (entry.kind === 'tools') === (entry.tools !== undefined)));
      assert.ok(timeline.some((entry) => entry.kind === 'notice' && entry.text === 'Background check 15 finished'));
    });

    test('timeline pages back with `before` until the first message', () => {
      const first = t3.threadDetail(ids.long).timeline;
      const second = t3.threadDetail(ids.long, { before: first[0].ordinal }).timeline;
      assert.ok(second.length > 0);
      assert.ok(second.every((entry) => entry.ordinal < first[0].ordinal));
      assert.deepEqual([second[0].kind, second[0].text], ['user', 'Rewrite the bread catalogue and keep the sourdough page first.']);
      assert.deepEqual(t3.threadDetail(ids.long, { before: second[0].ordinal }).timeline, []);
      assert.deepEqual(t3.threadDetail(ids.long, { before: 'nonsense' }).timeline, first);
    });

    test('timeline text is cut to 1200 characters and huge payloads never leave SQLite', () => {
      const first = t3.threadDetail(ids.long);
      const all = [...t3.threadDetail(ids.long, { before: first.timeline[0].ordinal }).timeline, ...first.timeline];
      const longest = all.reduce((best, entry) => (entry.text.length > best.text.length ? entry : best));
      assert.equal(longest.text.length, 1200);
      assert.ok(longest.text.startsWith('Plan: rewrite every loaf entry.'));
      assert.ok(JSON.stringify(all).length < 20_000);
      assert.equal(JSON.stringify(all).includes('Private reasoning'), false);
    });

    test('timeline kinds: user, assistant, tools, notice, error and question', () => {
      const kinds = (id) => t3.threadDetail(id).timeline.map((entry) => entry.kind);
      assert.deepEqual(kinds(ids.working), ['user', 'assistant', 'tools']);
      assert.deepEqual(kinds(ids.failed), ['user', 'error']);
      assert.deepEqual(kinds(ids.input), ['user', 'question', 'question']);
      assert.equal(t3.threadDetail(ids.failed).timeline[1].text, 'The provider stream closed early.');
      assert.equal(t3.threadDetail(ids.input).timeline[2].text, 'Which layout should the cake page use?');
    });

    test('timeline text is masked', () => {
      const detail = t3.threadDetail(ids.ready);
      assert.equal(detail.timeline[0].text, 'Use the staging key •••• to update the opening hours table.');
      assert.equal(JSON.stringify(detail).includes(FAKE_SECRET), false);
    });

    test('runs, tokens and the last error', () => {
      assert.deepEqual(t3.threadDetail(ids.failed).runs, { count: 2, failed: 1, workSeconds: 420, lastError: 'The provider stream closed early.' });
      assert.deepEqual(t3.threadDetail(ids.ready).runs, { count: 1, failed: 0, workSeconds: 540, lastError: null });
      assert.deepEqual(t3.threadDetail(ids.ready).tokens, { input: 200_000, output: 4_500 });
      assert.deepEqual(t3.threadDetail(ids.idle).runs, { count: 0, failed: 0, workSeconds: 0, lastError: null });
      assert.deepEqual(t3.threadDetail(ids.idle).tokens, { input: 0, output: 0 });
    });

    test('subagents: workflow progress, newest first', () => {
      assert.deepEqual(t3.threadDetail(ids.waiting).subagents, [
        { title: 'Supplier comparison', status: 'running', progress: 'Checking prices', done: 2, total: 3 },
        { title: 'Read the old quote', status: 'completed', progress: null, done: 1, total: 1 },
      ]);
      assert.deepEqual(t3.threadDetail(ids.ready).subagents, []);
    });
  });

  describe('search', () => {
    test('Latin: hits carry thread, title, role, time and a snippet', () => {
      const hits = t3.search(SEARCH_WORDS.latin);
      assert.deepEqual(hits.map((hit) => [hit.threadId, hit.role]).sort(), [[ids.long, 'user'], [ids.ready, 'assistant']].sort());
      const hit = hits.find((entry) => entry.threadId === ids.ready);
      assert.equal(hit.title, 'Update the opening hours table');
      assert.equal(hit.at, new Date(NOW - 185 * 60_000).toISOString());
      assert.ok(hit.snippet.includes('sourdough'));
    });

    test('Cyrillic, in any letter case', () => {
      for (const query of [SEARCH_WORDS.cyrillic, SEARCH_WORDS.cyrillic.toUpperCase()]) {
        const hits = t3.search(query);
        assert.deepEqual(hits.map((hit) => hit.threadId), [ids.forkRoot, ids.forkRoot], query);
        assert.ok(hits.every((hit) => hit.snippet.includes('теплицы')));
      }
    });

    test('several words must all match; substrings match', () => {
      assert.deepEqual(t3.search('sourdough friday').map((hit) => hit.threadId), [ids.ready]);
      assert.deepEqual(t3.search('ourdoug catalogue').map((hit) => hit.threadId), [ids.long]);
      assert.deepEqual(t3.search('sourdough zebra'), []);
    });

    test('tokens under 3 characters are ignored', () => {
      assert.deepEqual(t3.search('so'), []);
      assert.deepEqual(t3.search('a to of'), []);
      assert.deepEqual(t3.search('to sourdough at').map((hit) => hit.threadId).sort(), [ids.long, ids.ready].sort());
    });

    test('messages of subagent and deleted threads are not found', () => {
      assert.deepEqual(t3.search(SEARCH_WORDS.inSubagentOnly), []);
      assert.deepEqual(t3.search(SEARCH_WORDS.inDeletedOnly), []);
    });

    test('odd input never throws and never warns', () => {
      const odd = ['', '   ', '"', '""', '"""', '#', '###', '*', '***', 'a*', 'sour*', '(sourdough', 'NEAR(a b)', 'x AND OR NOT y', "it's", '-sourdough', '^sourdough',
        'col:umn', '\u0000\u0001', '💥💥💥', 'ё'.repeat(500), 'теп', null, undefined, 42, {}, 'a'.repeat(5000)];
      for (const query of odd) assert.ok(Array.isArray(t3.search(query)), String(query).slice(0, 20));
      assert.deepEqual(t3.warnings, []);
    });

    test('quotes and symbols are searched as plain text', () => {
      assert.deepEqual(t3.search('"sourdough"').map((hit) => hit.threadId).sort(), [ids.long, ids.ready].sort());
      assert.deepEqual(t3.search('SHOP-51').map((hit) => hit.threadId), [ids.manyPrs]);
      assert.deepEqual(t3.search('linear.app/acme/issue/SHOP-50').map((hit) => hit.threadId), [ids.manyPrs]);
    });

    test('snippets are at most 160 characters, centred on the match, and masked', () => {
      for (const query of [SEARCH_WORDS.deepLatin, SEARCH_WORDS.deepLatin.toUpperCase(), SEARCH_WORDS.deepCyrillic, SEARCH_WORDS.deepCyrillic.toUpperCase()]) {
        const [deep] = t3.search(query);
        assert.ok(deep.snippet.toLowerCase().includes(query.toLowerCase()), query);
        assert.ok(deep.snippet.length <= 160, String(deep.snippet.length));
        assert.ok(deep.snippet.startsWith('…') && deep.snippet.endsWith('…'), query);
        assert.equal(/\s{2,}|\n/.test(deep.snippet), false);
      }
      const [short] = t3.search('rewritten. Every loaf');
      assert.equal(short.snippet, 'The catalogue is rewritten. Every loaf has a new description.');
      const [secretHit] = t3.search('staging key');
      assert.equal(secretHit.snippet, 'Use the staging key •••• to update the opening hours table.');
      assert.deepEqual(t3.search(FAKE_SECRET.slice(0, 12)).map((hit) => hit.snippet.includes(FAKE_SECRET)), [false]);
    });

    test('limit caps the number of hits', () => {
      assert.equal(t3.search('the', { limit: 2 }).length, 2);
      assert.ok(t3.search('the').length <= 40);
    });
  });

  describe('messageTexts', () => {
    test('real user and assistant messages of listed threads only', () => {
      const messages = [...t3.messageTexts()];
      const listed = new Set(Object.values(ids));
      assert.ok(messages.length > 40);
      assert.ok(messages.every((message) => listed.has(message.threadId)));
      assert.ok(messages.every((message) => message.role === 'user' || message.role === 'assistant'));
      assert.ok(messages.every((message) => typeof message.text === 'string' && message.text.length > 0));
      const texts = messages.map((message) => message.text);
      assert.ok(texts.some((text) => text.includes('linear.app/acme/issue/SHOP-50')));
      assert.equal(texts.some((text) => text.includes('Background task finished')), false);
      assert.equal(texts.some((text) => text.includes(SEARCH_WORDS.inSubagentOnly)), false);
      assert.equal(texts.some((text) => text.includes(SEARCH_WORDS.inDeletedOnly)), false);
    });

    test('with threadIds only those threads are read, with the same rules', () => {
      const key = (message) => `${message.threadId}|${message.role}|${message.text}`;
      const wanted = [ids.manyPrs, ids.ready];
      const all = [...t3.messageTexts()].filter((message) => wanted.includes(message.threadId)).map(key).sort();
      const some = [...t3.messageTexts({ threadIds: wanted })];
      assert.ok(some.length >= 4);
      assert.deepEqual(some.map(key).sort(), all);
      assert.equal(some.some((message) => message.text.includes('Background task finished')), false);
      assert.deepEqual([...t3.messageTexts({ threadIds: [] })], []);
      assert.deepEqual([...t3.messageTexts({ threadIds: [hiddenIds.subagentRunning, hiddenIds.deleted, hiddenIds.sideChat, 'no-such-thread'] })], []);
      assert.deepEqual(t3.warnings, []);
    });

    test('can be read twice and stopped early', () => {
      const [first] = t3.messageTexts();
      assert.equal(typeof first.threadId, 'string');
      assert.equal([...t3.messageTexts()].length, [...t3.messageTexts()].length);
    });
  });

  // Keep this last in the block: it checks what all the reads above left behind.
  test('after all reads the database file is byte-for-byte unchanged and no side files exist', () => {
    assert.equal(fileHash(fixture.dbPath), hashBefore);
    assert.deepEqual(readdirSync(join(fixture.t3Home, 'userdata')).sort(), ['environment-id', 'statev2.sqlite']);
    assert.deepEqual(t3.warnings, []);
  });
});

describe('read-only', () => {
  test('the connection the reader opens rejects every write', () => {
    const fixture = buildFixture(tempDir(), { now: NOW });
    const connections = new Set();
    const realPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function prepare(sql) {
      connections.add(this);
      return realPrepare.call(this, sql);
    };
    let t3;
    try {
      t3 = openT3({ t3Home: fixture.t3Home });
      t3.dataVersion();
      assert.equal(t3.threadRows().length, Object.keys(ids).length);
    } finally {
      DatabaseSync.prototype.prepare = realPrepare;
    }
    assert.equal(connections.size, 1);
    const [connection] = connections;
    const writes = [
      `INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at) VALUES ('x', 'x', '/x', '[]', 'now', 'now')`,
      `UPDATE orchestration_v2_projection_threads SET title = 'changed'`,
      `DELETE FROM orchestration_v2_projection_messages`,
      `CREATE TABLE scribble (id INTEGER)`,
      `DROP TABLE orchestration_v2_projection_runs`,
      `PRAGMA user_version = 7`,
    ];
    for (const sql of writes) assert.throws(() => connection.exec(sql), /readonly|read-only|query_only/i, sql);
    assert.equal(t3.threadRows().length, Object.keys(ids).length);
    t3.close();
  });

  test('a WAL-mode database (what T3 Code uses) is read without changing its bytes, also next to a live writer', () => {
    const fixture = buildFixture(tempDir(), { now: NOW });
    alter(fixture.dbPath, 'PRAGMA journal_mode = WAL');
    const hashBefore = fileHash(fixture.dbPath);
    const t3 = openT3({ t3Home: fixture.t3Home });
    assert.equal(t3.threadRows().length, Object.keys(ids).length);
    assert.ok(t3.search(SEARCH_WORDS.latin).length > 0);
    assert.equal(fileHash(fixture.dbPath), hashBefore);

    const writer = new DatabaseSync(fixture.dbPath);
    const version = t3.dataVersion();
    writer.exec(`UPDATE orchestration_v2_projection_threads SET title = 'Renamed by the writer' WHERE thread_id = '${ids.idle}'`);
    assert.ok(t3.dataVersion() > version);
    assert.equal(t3.threadRows().find((row) => row.id === ids.idle).title, 'Renamed by the writer');
    assert.deepEqual(t3.warnings, []);
    t3.close();
    writer.close();
  });

  test('the reader source opens the database read-only and holds no writing SQL', () => {
    const source = readFileSync(fileURLToPath(new URL('../server/t3db.mjs', import.meta.url)), 'utf8');
    const opens = source.match(/new DatabaseSync\([^)]*\)/g) ?? [];
    assert.equal(opens.length, 1);
    assert.match(opens[0], /readOnly: true/);
    assert.equal(/\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|VACUUM)\s/.test(source), false);
    assert.equal(/writeFile|appendFile|unlink|rmSync|renameSync|child_process/.test(source), false);
  });
});

describe('schema drift', () => {
  let source;

  before(() => {
    source = buildFixture(tempDir(), { now: NOW }).t3Home;
  });

  test('a dropped table: threads still list, the gap is reported, and the warning goes when the table is back', () => {
    const copy = fixtureCopy(source);
    alter(copy.dbPath, 'DROP TABLE orchestration_v2_projection_subagents');
    const t3 = openT3({ t3Home: copy.dir });
    const warnings = t3.warnings;
    const rows = t3.threadRows();
    assert.equal(rows.length, Object.keys(ids).length);
    assert.equal(rows.find((row) => row.id === ids.waiting).subagentLive, 0);
    assert.equal(deriveThread(rows.find((row) => row.id === ids.waiting), { now: NOW, environmentId: 'e' }).status, 'ready');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /subagent counts/);
    assert.match(warnings[0], /no such table/);
    t3.threadRows();
    assert.equal(t3.warnings.length, 1, 'the same warning is not repeated');
    assert.deepEqual(t3.threadDetail(ids.waiting).subagents, []);
    assert.equal(t3.warnings.length, 2);

    alter(copy.dbPath, 'CREATE TABLE orchestration_v2_projection_subagents (subagent_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT, payload_json TEXT NOT NULL)');
    assert.equal(t3.threadRows().length, Object.keys(ids).length);
    t3.threadDetail(ids.waiting);
    assert.deepEqual(t3.warnings, []);
    assert.equal(t3.warnings, warnings, 'warnings stays the same array');
    t3.close();
  });

  test('a dropped column: the affected part is empty, everything else still answers', () => {
    const copy = fixtureCopy(source);
    alter(copy.dbPath, 'ALTER TABLE orchestration_v2_projection_runs DROP COLUMN completed_at');
    const t3 = openT3({ t3Home: copy.dir });
    const rows = t3.threadRows();
    assert.equal(rows.length, Object.keys(ids).length);
    const thread = deriveThread(rows.find((row) => row.id === ids.ready), { now: NOW, environmentId: 'e' });
    assert.equal(thread.status, 'idle');
    assert.equal(thread.lastRun, null);
    assert.equal(thread.lastAssistantText, 'Done. The opening hours table is updated and the sourdough schedule moved to Friday.');
    assert.ok(t3.warnings.some((warning) => /runs/.test(warning) && /completed_at/.test(warning)));
    const detail = t3.threadDetail(ids.ready);
    assert.deepEqual(detail.runs, { count: 0, failed: 0, workSeconds: 0, lastError: null });
    assert.equal(detail.timeline.length, 2);
    assert.equal(t3.search(SEARCH_WORDS.latin).length, 2);
    t3.close();
  });

  test('a dropped index: the same answers, a little slower, and no warning', () => {
    const copy = fixtureCopy(source);
    alter(copy.dbPath, 'DROP INDEX orchestration_v2_projection_turn_items_failed_error_idx; DROP INDEX orchestration_v2_projection_messages_latest_user_idx;');
    const t3 = openT3({ t3Home: copy.dir });
    const rows = t3.threadRows();
    const status = (id) => deriveThread(rows.find((row) => row.id === id), { now: NOW, environmentId: 'e' }).status;
    assert.deepEqual([status(ids.limited), status(ids.failed)], ['limited', 'failed']);
    assert.equal(t3.threadDetail(ids.failed).runs.lastError, 'The provider stream closed early.');
    assert.deepEqual(t3.warnings, []);
    t3.close();
  });

  test('the thread table gone: every method answers with empty data and a warning', () => {
    const copy = fixtureCopy(source);
    alter(copy.dbPath, 'DROP TABLE orchestration_v2_projection_threads; DROP TABLE projection_projects;');
    const t3 = openT3({ t3Home: copy.dir });
    assert.deepEqual(t3.threadRows(), []);
    assert.deepEqual(t3.projects(), []);
    assert.equal(t3.threadDetail(ids.ready), null);
    assert.deepEqual(t3.search(SEARCH_WORDS.latin), []);
    assert.deepEqual([...t3.messageTexts()], []);
    assert.ok(t3.dataVersion() > 0);
    assert.ok(t3.warnings.length >= 4);
    assert.ok(t3.warnings.every((warning) => typeof warning === 'string' && /T3 Code data could not be read/.test(warning)));
    assert.equal(new Set(t3.warnings).size, t3.warnings.length);
    t3.close();
  });

  test('a thread whose payload is not JSON is skipped; the rest still list', () => {
    const copy = fixtureCopy(source);
    alter(copy.dbPath, `UPDATE orchestration_v2_projection_threads SET payload_json = 'not json' WHERE thread_id = '${ids.ready}'`);
    const t3 = openT3({ t3Home: copy.dir });
    const rows = t3.threadRows();
    assert.equal(rows.length, Object.keys(ids).length - 1);
    assert.equal(rows.some((row) => row.id === ids.ready), false);
    assert.equal(t3.search(SEARCH_WORDS.latin).length, 1);
    assert.deepEqual(t3.warnings, []);
    t3.close();
  });
});

describe('missing or replaced database', () => {
  test('no database file: empty answers and a clear warning, then it recovers once the file exists', () => {
    const dir = tempDir();
    const t3 = openT3({ t3Home: dir });
    assert.deepEqual(t3.threadRows(), []);
    assert.deepEqual(t3.projects(), []);
    assert.equal(t3.threadDetail(ids.ready), null);
    assert.deepEqual(t3.search('sourdough'), []);
    assert.deepEqual([...t3.messageTexts()], []);
    assert.equal(t3.dataVersion(), 0);
    assert.equal(t3.environmentId, '');
    assert.equal(t3.warnings.length, 1);
    assert.match(t3.warnings[0], /database not found/);
    assert.ok(t3.warnings[0].includes(join(dir, 'userdata', 'statev2.sqlite')));

    buildFixture(dir, { now: NOW });
    assert.equal(t3.threadRows().length, Object.keys(ids).length);
    assert.equal(t3.environmentId, ENVIRONMENT_ID);
    assert.ok(t3.dataVersion() > 0);
    assert.deepEqual(t3.warnings, []);
    t3.close();
  });

  test('a file that is not a database: a warning, no throw', () => {
    const copy = fixtureCopy(buildFixture(tempDir(), { now: NOW }).t3Home);
    rmSync(copy.dbPath);
    cpSync(join(copy.dir, 'userdata', 'environment-id'), copy.dbPath);
    const t3 = openT3({ t3Home: copy.dir });
    assert.deepEqual(t3.threadRows(), []);
    assert.equal(t3.dataVersion(), 0);
    assert.ok(t3.warnings.length > 0);
    t3.close();
  });

  test('data_version rises when another connection commits', () => {
    const copy = fixtureCopy(buildFixture(tempDir(), { now: NOW }).t3Home);
    const t3 = openT3({ t3Home: copy.dir });
    const version = t3.dataVersion();
    assert.equal(t3.dataVersion(), version);
    alter(copy.dbPath, `UPDATE orchestration_v2_projection_threads SET title = 'Renamed elsewhere' WHERE thread_id = '${ids.idle}'`);
    assert.ok(t3.dataVersion() > version);
    assert.equal(t3.threadRows().find((row) => row.id === ids.idle).title, 'Renamed elsewhere');
    t3.close();
  });

  test('the database file swapped for a new one is picked up on the next change check', () => {
    const dir = tempDir();
    buildFixture(dir, { now: NOW });
    const t3 = openT3({ t3Home: dir });
    assert.equal(t3.threadRows().length, Object.keys(ids).length);
    const { dbPath } = buildFixture(dir, { now: NOW });
    alter(dbPath, `DELETE FROM orchestration_v2_projection_threads WHERE thread_id = '${ids.idle}'`);
    t3.dataVersion();
    assert.equal(t3.threadRows().length, Object.keys(ids).length - 1);
    t3.close();
  });

  test('after close every method still answers, with empty data', () => {
    const fixture = buildFixture(tempDir(), { now: NOW });
    const t3 = openT3({ t3Home: fixture.t3Home });
    assert.equal(t3.threadRows().length, Object.keys(ids).length);
    t3.close();
    t3.close();
    assert.deepEqual(t3.threadRows(), []);
    assert.equal(t3.threadDetail(ids.ready), null);
    assert.deepEqual(t3.search('sourdough'), []);
    assert.equal(t3.dataVersion(), 0);
  });

  test('T3_HOME is used when no home is passed', () => {
    const fixture = buildFixture(tempDir(), { now: NOW });
    const previous = process.env.T3_HOME;
    process.env.T3_HOME = fixture.t3Home;
    try {
      const t3 = openT3();
      assert.equal(t3.dbPath, fixture.dbPath);
      assert.equal(t3.threadRows().length, Object.keys(ids).length);
      t3.close();
    } finally {
      if (previous === undefined) delete process.env.T3_HOME;
      else process.env.T3_HOME = previous;
    }
  });
});

test('a very long last answer is cut and says so; odd rows are skipped', () => {
  const words = toLastWords([
    { who: 'agent', at: '2030-01-01T00:00:00.000Z', text: 'x'.repeat(20001) },
    { who: 'user', at: null, text: '   ' },
    { who: 'robot', text: 'hi' },
  ]);
  assert.deepEqual([words.agent.text.length, words.agent.cut, words.user], [20000, true, null]);
  assert.deepEqual(toLastWords(null), { user: null, agent: null });
});
