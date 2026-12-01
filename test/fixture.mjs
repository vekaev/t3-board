// A small copy of T3 Code's database for tests: real DDL, invented data.
// buildFixture(dir) writes dir/userdata/statev2.sqlite and dir/userdata/environment-id, so `dir` works as T3_HOME.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const ENVIRONMENT_ID = 'fixture-env-0001';

// Built from pieces so that no token-shaped literal sits in the repository.
export const FAKE_SECRET = ['gh', 'p_', 'FAKE0fake1FAKE2fake3FAKE4fake5FAKE6f'].join('');

export const SEARCH_WORDS = {
  latin: 'sourdough',
  cyrillic: 'теплицы',
  deepLatin: 'pretzel',
  deepCyrillic: 'Крендель',
  inSubagentOnly: 'marzipan',
  inDeletedOnly: 'pumpernickel',
};

export const TEAM_KEYS = ['SHOP', 'GARDEN'];

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const projects = { bakery: 'project-bakery', garden: 'project-garden', deleted: 'project-deleted' };

export const ids = {
  idle: uuid(1),
  working: uuid(2),
  workingStale: uuid(3),
  workingFresh: uuid(4),
  queued: uuid(5),
  queuedOld: uuid(6),
  queuedHeld: uuid(7),
  queuedBehindLive: uuid(8),
  waiting: uuid(9),
  waitingBackground: uuid(10),
  failed: uuid(11),
  limited: uuid(12),
  input: uuid(13),
  approval: uuid(14),
  authRefresh: uuid(15),
  readyQuestion: uuid(16),
  unanswered: uuid(17),
  ready: uuid(18),
  unread: uuid(19),
  interrupted: uuid(20),
  cancelled: uuid(21),
  pinned: uuid(22),
  snoozed: uuid(23),
  snoozeOver: uuid(24),
  settled: uuid(25),
  reopened: uuid(26),
  forkRoot: uuid(27),
  forkChild: uuid(28),
  forkGrandchild: uuid(29),
  manyPrs: uuid(30),
  mergedPrs: uuid(31),
  draftPr: uuid(32),
  long: uuid(33),
};

export const hiddenIds = {
  subagentRunning: 'thread:subagent:fixture-child-1',
  subagentDone: 'thread:subagent:fixture-child-2',
  sideChat: uuid(90),
  archived: uuid(91),
  deleted: uuid(92),
};

// What derive.mjs must say about each listed thread (stuck / needsMe hold the reason, or null).
export const expected = {
  idle: { status: 'idle', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  working: { status: 'working', section: 'active', lane: 'working', stuck: null, needsMe: null, unread: false },
  workingStale: { status: 'working', section: 'active', lane: 'stuck', stuck: 'running with no progress for 2h', needsMe: null, unread: false },
  workingFresh: { status: 'working', section: 'active', lane: 'working', stuck: null, needsMe: null, unread: false },
  queued: { status: 'working', section: 'active', lane: 'working', stuck: null, needsMe: null, unread: false },
  queuedOld: { status: 'working', section: 'active', lane: 'stuck', stuck: 'queued for 3h', needsMe: null, unread: false },
  queuedHeld: { status: 'ready', section: 'active', lane: 'stuck', stuck: 'queued for 2h', needsMe: null, unread: false },
  queuedBehindLive: { status: 'working', section: 'active', lane: 'working', stuck: null, needsMe: null, unread: false },
  waiting: { status: 'waiting', section: 'active', lane: 'working', stuck: null, needsMe: null, unread: false },
  waitingBackground: { status: 'waiting', section: 'active', lane: 'working', stuck: null, needsMe: null, unread: false },
  failed: { status: 'failed', section: 'active', lane: 'stuck', stuck: 'last run failed', needsMe: null, unread: false },
  limited: { status: 'limited', section: 'active', lane: 'stuck', stuck: 'stopped by the usage limit', needsMe: null, unread: false },
  input: { status: 'input', section: 'active', lane: 'needs-me', stuck: null, needsMe: 'asked you a question', unread: false },
  approval: { status: 'approval', section: 'active', lane: 'needs-me', stuck: null, needsMe: 'asked you a question', unread: false },
  authRefresh: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  readyQuestion: { status: 'ready', section: 'active', lane: 'needs-me', stuck: null, needsMe: 'ended on a question', unread: false },
  unanswered: { status: 'ready', section: 'active', lane: 'stuck', stuck: 'your last message got no answer', needsMe: null, unread: false },
  ready: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  unread: { status: 'ready', section: 'active', lane: 'review', stuck: null, needsMe: null, unread: true },
  interrupted: { status: 'ready', section: 'active', lane: 'stuck', stuck: 'interrupted', needsMe: null, unread: false },
  cancelled: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  pinned: { status: 'ready', section: 'pinned', lane: 'idle', stuck: null, needsMe: null, unread: false },
  snoozed: { status: 'ready', section: 'snoozed', lane: 'idle', stuck: null, needsMe: null, unread: false },
  snoozeOver: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  settled: { status: 'input', section: 'settled', lane: 'done', stuck: null, needsMe: null, unread: false },
  reopened: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  forkRoot: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  forkChild: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  forkGrandchild: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  manyPrs: { status: 'ready', section: 'active', lane: 'review', stuck: null, needsMe: null, unread: false },
  mergedPrs: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
  draftPr: { status: 'ready', section: 'active', lane: 'review', stuck: null, needsMe: null, unread: false },
  long: { status: 'ready', section: 'active', lane: 'idle', stuck: null, needsMe: null, unread: false },
};

// Copied from sqlite_master of T3 Code 0.1.10-nightly.20261112 (tables the reader uses, their indexes and triggers).
// The search insert trigger is the real one minus its "Ultrathink:" / attachment-placeholder clause.
const SCHEMA = `
CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    , default_model_selection_json TEXT, default_thread_env_mode TEXT, favicon_path TEXT, auto_pull INTEGER NOT NULL DEFAULT 0, project_icon_json TEXT, pinned_at TEXT, archived_at TEXT);
CREATE INDEX idx_projection_projects_updated_at ON projection_projects(updated_at);

CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      runtime_mode TEXT NOT NULL,
      interaction_mode TEXT NOT NULL,
      active_provider_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);
CREATE INDEX orchestration_v2_projection_threads_project_updated_idx ON orchestration_v2_projection_threads(project_id, updated_at);

CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    , provider_instance_id TEXT);
CREATE UNIQUE INDEX orchestration_v2_projection_runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
CREATE INDEX orchestration_v2_projection_runs_thread_status_idx ON orchestration_v2_projection_runs(thread_id, status);
CREATE INDEX orchestration_v2_projection_runs_recovery_idx
    ON orchestration_v2_projection_runs(status, thread_id)
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting');

CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      provider_turn_id TEXT,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );
CREATE INDEX orchestration_v2_projection_requests_recovery_idx
    ON orchestration_v2_projection_runtime_requests(thread_id)
    WHERE status = 'pending';
CREATE INDEX orchestration_v2_projection_runtime_requests_thread_status_idx ON orchestration_v2_projection_runtime_requests(thread_id, status);

CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , search_text TEXT);
CREATE INDEX orchestration_v2_projection_messages_latest_user_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user';
CREATE INDEX orchestration_v2_projection_messages_thread_created_idx ON orchestration_v2_projection_messages(thread_id, created_at, message_id);

CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
      text,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    );
CREATE TRIGGER orchestration_v2_message_search_insert
      AFTER INSERT ON orchestration_v2_projection_messages
      WHEN new.streaming = 0
        AND (
          new.role = 'assistant'
          OR (
            new.role = 'user'
            AND COALESCE(json_extract(new.payload_json, '$.createdBy'), 'user') = 'user'
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_threads AS subagent_threads
          WHERE subagent_threads.thread_id = new.thread_id
            AND json_extract(subagent_threads.payload_json, '$.lineage.relationshipToParent') = 'subagent'
        )
      BEGIN
        INSERT INTO orchestration_v2_message_search (rowid, text)
        SELECT new.rowid, replace(replace(COALESCE(new.search_text, json_extract(new.payload_json, '$.text')), '’', ''''), '‘', '''')
        WHERE json_extract(new.payload_json, '$.text') IS NOT NULL;
      END;

CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      node_id TEXT,
      provider_thread_id TEXT,
      provider_turn_id TEXT,
      parent_item_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
CREATE INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id);
CREATE INDEX orchestration_v2_projection_turn_items_node_ordinal_idx ON orchestration_v2_projection_turn_items(node_id, ordinal);
CREATE INDEX orchestration_v2_projection_turn_items_run_ordinal_idx ON orchestration_v2_projection_turn_items(run_id, ordinal);
CREATE INDEX orchestration_v2_projection_turn_items_thread_run_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id);
CREATE INDEX orchestration_v2_projection_turn_items_failed_error_idx
    ON orchestration_v2_projection_turn_items(
      thread_id, run_id, node_id, updated_at DESC, ordinal DESC, turn_item_id DESC
    )
    WHERE type = 'error' AND status = 'failed';
CREATE INDEX orchestration_v2_projection_turn_items_shell_pending_idx
    ON orchestration_v2_projection_turn_items(thread_id, run_id)
    WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
      AND status NOT IN ('completed', 'interrupted', 'failed', 'cancelled');
CREATE INDEX orchestration_v2_projection_turn_items_conversation_idx
    ON orchestration_v2_projection_turn_items(thread_id, ordinal, type, run_id)
    WHERE type NOT IN (
      'command_execution', 'reasoning', 'file_change', 'file_search', 'web_search', 'dynamic_tool'
    );

CREATE TABLE orchestration_v2_projection_turn_item_counts (
      thread_id TEXT NOT NULL,
      run_key TEXT NOT NULL,
      item_count INTEGER NOT NULL,
      PRIMARY KEY (thread_id, run_key)
    ) WITHOUT ROWID;
CREATE TRIGGER orchestration_v2_turn_item_counts_insert
    AFTER INSERT ON orchestration_v2_projection_turn_items
    BEGIN
      INSERT INTO orchestration_v2_projection_turn_item_counts (thread_id, run_key, item_count)
      VALUES (new.thread_id, COALESCE(new.run_id, ''), 1)
      ON CONFLICT (thread_id, run_key) DO UPDATE SET item_count = item_count + 1;
    END;

CREATE TABLE orchestration_v2_projection_subagents (
      subagent_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      parent_node_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      provider_thread_id TEXT,
      child_thread_id TEXT,
      origin TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    , driver TEXT, provider_instance_id TEXT, completion_delivery_state TEXT);
CREATE INDEX orchestration_v2_projection_subagents_settled_idx
    ON orchestration_v2_projection_subagents(thread_id, status, completion_delivery_state, run_id);
CREATE INDEX orchestration_v2_projection_subagents_thread_idx ON orchestration_v2_projection_subagents(thread_id, started_at, subagent_id);

CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      provider_thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      run_attempt_id TEXT,
      ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
CREATE INDEX orchestration_v2_projection_provider_turns_thread_idx ON orchestration_v2_projection_provider_turns(thread_id);
`;

const MINUTE = 60_000;
const HOUR = 60;
const DAY = 24 * 60;

export function buildFixture(dir, { now = Date.now() } = {}) {
  const userdata = join(dir, 'userdata');
  const dbPath = join(userdata, 'statev2.sqlite');
  mkdirSync(userdata, { recursive: true });
  rmSync(dbPath, { force: true });
  writeFileSync(join(userdata, 'environment-id'), `${ENVIRONMENT_ID}\n`);

  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  db.exec('BEGIN');
  fill(createWriter(db, now));
  db.exec('COMMIT');
  db.close();

  return { t3Home: dir, dbPath, environmentId: ENVIRONMENT_ID, now, ids, hiddenIds, projects, expected };
}

// Small insert helpers. `ago` values are minutes before `now`.
function createWriter(db, now) {
  const at = (ago) => (ago === null || ago === undefined ? null : new Date(now - ago * MINUTE).toISOString());
  const statements = {
    project: db.prepare(`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at, pinned_at) VALUES (?, ?, ?, '[]', ?, ?, ?, ?)`),
    thread: db.prepare(`INSERT INTO orchestration_v2_projection_threads (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, deleted_at, payload_json) VALUES (?, ?, ?, 'claudeAgent', 'full-access', 'default', ?, ?, ?, ?)`),
    run: db.prepare(`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json) VALUES (?, ?, ?, 'claudeAgent', ?, ?, ?, ?)`),
    request: db.prepare(`INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)`),
    message: db.prepare(`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES (?, ?, ?, ?, 0, ?, ?, ?)`),
    item: db.prepare(`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    subagent: db.prepare(`INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, run_id, parent_node_id, provider, child_thread_id, origin, status, started_at, completed_at, updated_at, payload_json) VALUES (?, ?, ?, ?, 'claudeAgent', ?, 'provider_native', ?, ?, ?, ?, ?)`),
    providerTurn: db.prepare(`INSERT INTO orchestration_v2_projection_provider_turns (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json) VALUES (?, ?, ?, ?, ?, 'completed', ?)`),
  };
  let serial = 0;
  const runId = (threadId, ordinal) => `${threadId}:run:${ordinal}`;

  return {
    at,
    runId,
    project(id, title, { deleted = false, pinned = false } = {}) {
      statements.project.run(id, title, `/tmp/fixture/${title}`, at(30 * DAY), at(DAY), deleted ? at(DAY) : null, pinned ? at(2 * DAY) : null);
    },
    thread(id, title, { project = projects.bakery, created = 5 * DAY, updated = 60, deleted = false, ...payload } = {}) {
      const body = { id, projectId: project, title, branch: 'main', worktreePath: null, modelSelection: { instanceId: 'claudeAgent', model: 'claude-fixture-1' }, archivedAt: null, ...payload };
      statements.thread.run(id, project, title, at(created), at(updated), deleted ? at(updated) : null, JSON.stringify(body));
    },
    run(threadId, ordinal, status, { requested, started = requested, completed = null, held = false } = {}) {
      const payload = { startedAt: status === 'queued' ? null : at(started), ...(held ? { queueHeld: true } : {}) };
      statements.run.run(runId(threadId, ordinal), threadId, ordinal, status, at(requested), at(completed), JSON.stringify(payload));
    },
    message(threadId, role, text, { ago, runOrdinal = null, createdBy = role === 'user' ? 'user' : 'agent' } = {}) {
      serial += 1;
      statements.message.run(`message-${serial}`, threadId, runOrdinal === null ? null : runId(threadId, runOrdinal), role, at(ago), at(ago), JSON.stringify({ text, createdBy }));
    },
    item(threadId, runOrdinal, seq, type, status, { ago, nodeId, ...payload } = {}) {
      const ordinal = runOrdinal * 1_000_000 + seq;
      const body = { type, status, startedAt: at(ago), ...payload };
      statements.item.run(`${threadId}:item:${ordinal}`, threadId, runId(threadId, runOrdinal), nodeId ?? `${threadId}:node:${ordinal}`, ordinal, type, status, at(ago), JSON.stringify(body));
      return ordinal;
    },
    request(id, threadId, nodeId, kind, status, ago) {
      statements.request.run(id, threadId, nodeId, kind, status, at(ago), JSON.stringify({ status, responseCapability: { type: 'message' } }));
    },
    subagent(id, threadId, childThreadId, status, { started, payload }) {
      statements.subagent.run(id, threadId, runId(threadId, 1), `${threadId}:node:subagent`, childThreadId, status, at(started), status === 'running' ? null : at(started - 1), at(started - 1), JSON.stringify(payload));
    },
    tokens(threadId, ordinal, inputTokens, outputTokens) {
      statements.providerTurn.run(`${threadId}:turn:${ordinal}`, threadId, `${threadId}:provider`, `${threadId}:node:turn:${ordinal}`, ordinal, JSON.stringify({ turnTokenUsage: { inputTokens, outputTokens } }));
    },
  };
}

function pullRequest(number, snapshot, { source = 'created' } = {}) {
  return {
    host: 'github.com',
    repository: 'acme/bakery-site',
    number,
    url: `https://github.com/acme/bakery-site/pull/${number}`,
    source,
    snapshot: {
      state: 'open', isDraft: 0, checksState: null, reviewDecision: null, mergeability: 'mergeable',
      title: `Change ${number}`, headBranch: `sam/change-${number}`, baseBranch: 'main',
      updatedAt: '2026-11-01T10:00:00.000Z', syncedAt: '2026-11-01T10:05:00.000Z',
      ...snapshot,
    },
  };
}

// One finished exchange: a user message, a completed run and a closing assistant message.
function finishedTurn(w, threadId, { requested, userText = 'Please tidy this page.', assistantText = 'Done. The page is tidy now.', status = 'completed' }) {
  w.run(threadId, 1, status, { requested, completed: requested - 5 });
  w.message(threadId, 'user', userText, { ago: requested, runOrdinal: 1 });
  w.item(threadId, 1, 1, 'user_message', 'completed', { ago: requested, text: userText, createdBy: 'user' });
  w.message(threadId, 'assistant', assistantText, { ago: requested - 4, runOrdinal: 1 });
  w.item(threadId, 1, 2, 'assistant_message', 'completed', { ago: requested - 4, text: assistantText });
}

function fill(w) {
  w.project(projects.bakery, 'bakery-site', { pinned: true });
  w.project(projects.garden, 'garden-planner');
  w.project(projects.deleted, 'old-experiment', { deleted: true });

  fillRunStates(w);
  fillQuestions(w);
  fillSections(w);
  fillForks(w);
  fillPullRequests(w);
  fillLongThread(w);
  fillHidden(w);
}

function fillRunStates(w) {
  w.thread(ids.idle, 'Sketch the seed catalogue', { project: projects.garden });

  w.thread(ids.working, 'Add a watering reminder', { project: projects.garden, lastVisitedAt: w.at(5) });
  w.run(ids.working, 1, 'completed', { requested: 2 * DAY, completed: 2 * DAY - 5 });
  w.run(ids.working, 2, 'running', { requested: 10 });
  w.message(ids.working, 'user', 'Add a watering reminder to the planner.', { ago: 10, runOrdinal: 2 });
  w.item(ids.working, 2, 1, 'user_message', 'completed', { ago: 10, text: 'Add a watering reminder to the planner.', createdBy: 'user' });
  w.message(ids.working, 'assistant', 'Adding the reminder now.', { ago: 9, runOrdinal: 2 });
  w.item(ids.working, 2, 2, 'assistant_message', 'completed', { ago: 9, text: 'Adding the reminder now.' });
  w.item(ids.working, 2, 3, 'file_change', 'completed', { ago: 1, fileName: 'planner/reminders.js' });

  w.thread(ids.workingStale, 'Import last year\'s harvest log', { project: projects.garden });
  w.run(ids.workingStale, 1, 'running', { requested: 3 * HOUR });
  w.message(ids.workingStale, 'user', 'Import the harvest log from the spreadsheet.', { ago: 3 * HOUR, runOrdinal: 1 });
  w.item(ids.workingStale, 1, 1, 'user_message', 'completed', { ago: 3 * HOUR, text: 'Import the harvest log from the spreadsheet.', createdBy: 'user' });
  w.item(ids.workingStale, 1, 2, 'reasoning', 'completed', { ago: 2 * HOUR, text: 'Thinking about the columns.' });

  w.thread(ids.workingFresh, 'Rebuild the bread gallery', {});
  w.run(ids.workingFresh, 1, 'running', { requested: 200 });
  w.message(ids.workingFresh, 'user', 'Rebuild the bread gallery with bigger photos.', { ago: 200, runOrdinal: 1 });
  w.item(ids.workingFresh, 1, 1, 'user_message', 'completed', { ago: 200, text: 'Rebuild the bread gallery with bigger photos.', createdBy: 'user' });
  w.item(ids.workingFresh, 1, 2, 'command_execution', 'completed', { ago: 5, input: 'npm run build', output: 'ok' });

  w.thread(ids.queued, 'Rename the pastry section', {});
  w.run(ids.queued, 1, 'completed', { requested: 2 * DAY, completed: 2 * DAY - 3 });
  w.run(ids.queued, 2, 'queued', { requested: 10 });

  w.thread(ids.queuedOld, 'Translate the allergy notes', {});
  w.run(ids.queuedOld, 1, 'queued', { requested: 3 * HOUR });

  w.thread(ids.queuedHeld, 'Shorten the delivery text', {});
  w.run(ids.queuedHeld, 1, 'completed', { requested: 300, completed: 290 });
  w.message(ids.queuedHeld, 'user', 'Shorten the delivery text.', { ago: 300, runOrdinal: 1 });
  w.message(ids.queuedHeld, 'assistant', 'Shortened to two lines.', { ago: 291, runOrdinal: 1 });
  w.run(ids.queuedHeld, 2, 'queued', { requested: 2 * HOUR, held: true });
  w.message(ids.queuedHeld, 'user', 'Also drop the last sentence.', { ago: 2 * HOUR, runOrdinal: 2 });

  w.thread(ids.queuedBehindLive, 'Refresh the compost guide', { project: projects.garden });
  w.run(ids.queuedBehindLive, 1, 'running', { requested: 100 });
  w.item(ids.queuedBehindLive, 1, 1, 'assistant_message', 'completed', { ago: 2, text: 'Still rewriting the guide.' });
  w.run(ids.queuedBehindLive, 2, 'queued', { requested: 90, held: true });

  w.thread(ids.waiting, 'Compare three oven suppliers', {});
  finishedTurn(w, ids.waiting, { requested: 35, assistantText: 'Three helpers are comparing the suppliers.' });
  w.subagent('subagent-running', ids.waiting, hiddenIds.subagentRunning, 'running', {
    started: 30,
    payload: { title: 'Supplier comparison', progress: 'Checking prices', workflow: { agents: [{ label: 'a', state: 'completed' }, { label: 'b', state: 'completed' }, { label: 'c', state: 'running' }] } },
  });
  w.subagent('subagent-done', ids.waiting, hiddenIds.subagentDone, 'completed', { started: 34, payload: { title: 'Read the old quote', result: 'The old quote is still valid.' } });

  w.thread(ids.waitingBackground, 'Watch the image export', {});
  finishedTurn(w, ids.waitingBackground, { requested: 25, assistantText: 'The export is running in the background.' });
  w.item(ids.waitingBackground, 1, 3, 'command_execution', 'running', { ago: 20, input: 'npm run export' });

  w.thread(ids.failed, 'Fix the opening hours widget', {});
  w.run(ids.failed, 1, 'completed', { requested: 2 * DAY, completed: 2 * DAY - 5 });
  w.run(ids.failed, 2, 'failed', { requested: 60, completed: 58 });
  w.message(ids.failed, 'user', 'The widget shows the wrong day.', { ago: 60, runOrdinal: 2 });
  w.item(ids.failed, 2, 1, 'user_message', 'completed', { ago: 60, text: 'The widget shows the wrong day.', createdBy: 'user' });
  w.item(ids.failed, 2, 2, 'error', 'failed', { ago: 58, failure: { class: 'provider_error', message: 'The provider stream closed early.', retryable: true } });

  w.thread(ids.limited, 'Write the autumn newsletter', {});
  w.run(ids.limited, 1, 'failed', { requested: 90, completed: 88 });
  w.message(ids.limited, 'user', 'Draft the autumn newsletter.', { ago: 90, runOrdinal: 1 });
  w.item(ids.limited, 1, 1, 'error', 'failed', { ago: 88, failure: { class: 'usage_limit', message: 'Usage limit reached. It resets in 2h.' } });

  w.thread(ids.interrupted, 'Resize the hero image', {});
  finishedTurn(w, ids.interrupted, { requested: 300, status: 'interrupted', assistantText: 'Resizing the image.' });

  w.thread(ids.cancelled, 'Try a darker footer', {});
  finishedTurn(w, ids.cancelled, { requested: 400, status: 'cancelled', assistantText: 'Trying a darker footer.' });
}

function fillQuestions(w) {
  w.thread(ids.input, 'Pick the cake page layout', {});
  w.run(ids.input, 1, 'running', { requested: 15 });
  w.message(ids.input, 'user', 'Redo the cake page.', { ago: 15, runOrdinal: 1 });
  w.item(ids.input, 1, 1, 'user_message', 'completed', { ago: 15, text: 'Redo the cake page.', createdBy: 'user' });
  w.item(ids.input, 1, 2, 'user_input_request', 'completed', {
    ago: 14, nodeId: `${ids.input}:node:asked-before`, requestId: 'request-input-old',
    questions: [{ header: 'Photos', question: 'Keep the old photos?', options: [{ label: 'Yes', description: 'Reuse them' }] }],
  });
  w.request('request-input-old', ids.input, `${ids.input}:node:asked-before`, 'user_input', 'resolved', 14);
  w.item(ids.input, 1, 3, 'user_input_request', 'waiting', {
    ago: 12, nodeId: `${ids.input}:node:asked`, requestId: 'request-input',
    questions: [
      { header: 'Layout', question: 'Which layout should the cake page use?', multiSelect: false, options: [{ label: 'Grid', description: 'Three cakes per row' }, { label: 'List', description: 'One cake per row' }] },
      { header: 'Prices', question: 'Show prices on the cards?', multiSelect: false, options: [{ label: 'Yes', description: 'Under the name' }, { label: 'No', description: 'Only on the detail page' }] },
    ],
  });
  w.request('request-input', ids.input, `${ids.input}:node:asked`, 'user_input', 'pending', 12);

  w.thread(ids.approval, 'Move orders to the new table', {});
  w.run(ids.approval, 1, 'running', { requested: 20 });
  w.item(ids.approval, 1, 1, 'approval_request', 'waiting', { ago: 18, nodeId: `${ids.approval}:node:approve`, requestId: 'request-approval', title: 'Run the order table migration' });
  w.request('request-approval', ids.approval, `${ids.approval}:node:approve`, 'command', 'pending', 18);

  w.thread(ids.authRefresh, 'Sync the supplier calendar', {});
  finishedTurn(w, ids.authRefresh, { requested: 500 });
  w.request('request-auth', ids.authRefresh, `${ids.authRefresh}:node:auth`, 'auth_refresh', 'pending', 490);

  w.thread(ids.readyQuestion, 'Choose the menu layout', { lastVisitedAt: w.at(30) });
  finishedTurn(w, ids.readyQuestion, {
    requested: 45,
    userText: 'Compare the two menu layouts.',
    assistantText: 'I compared both layouts and the wide one reads better on phones.\n\n**Should I go with the two-column version?**\n',
  });

  w.thread(ids.unanswered, 'Set the oven size on the page', {});
  w.run(ids.unanswered, 1, 'completed', { requested: 50, completed: 45 });
  w.message(ids.unanswered, 'user', 'Add the oven size to the page.', { ago: 50, runOrdinal: 1 });
  w.message(ids.unanswered, 'assistant', 'Which oven size should the page show?', { ago: 48, runOrdinal: 1 });
  w.message(ids.unanswered, 'user', 'The large one, 90 cm.', { ago: 47, runOrdinal: 1 });

  w.thread(ids.ready, 'Update the opening hours table', { lastVisitedAt: w.at(100) });
  w.run(ids.ready, 1, 'completed', { requested: 190, started: 189, completed: 180 });
  w.message(ids.ready, 'user', `Use the staging key ${FAKE_SECRET} to update the opening hours table.`, { ago: 190, runOrdinal: 1 });
  w.item(ids.ready, 1, 1, 'user_message', 'completed', { ago: 190, text: `Use the staging key ${FAKE_SECRET} to update the opening hours table.`, createdBy: 'user' });
  w.message(ids.ready, 'assistant', 'Done. The opening hours table is updated and the sourdough schedule moved to Friday.', { ago: 185, runOrdinal: 1 });
  w.item(ids.ready, 1, 2, 'assistant_message', 'completed', { ago: 185, text: 'Done. The opening hours table is updated and the sourdough schedule moved to Friday.' });
  w.message(ids.ready, 'user', 'Background task finished: image export.', { ago: 184, runOrdinal: 1, createdBy: 'agent' });
  w.tokens(ids.ready, 1, 120_000, 3_000);
  w.tokens(ids.ready, 2, 80_000, 1_500);

  w.thread(ids.unread, 'Polish the checkout button', {
    lastVisitedAt: w.at(60),
    pullRequests: [pullRequest(21, { checksState: 'passing', reviewDecision: 'approved', title: 'Polish the checkout button' })],
  });
  finishedTurn(w, ids.unread, { requested: 25, assistantText: 'The button is polished and the pull request is approved.' });
}

function fillSections(w) {
  w.thread(ids.pinned, 'Weekly bakery to-do list', { pinnedAt: w.at(10 * DAY), pinOrderKey: 'a0' });
  finishedTurn(w, ids.pinned, { requested: 2 * DAY });

  w.thread(ids.snoozed, 'Plan the spring planting', { project: projects.garden, snoozedUntil: w.at(-7 * DAY), snoozedAt: w.at(DAY) });
  finishedTurn(w, ids.snoozed, { requested: 2 * DAY });

  w.thread(ids.snoozeOver, 'Order new seed trays', { project: projects.garden, snoozedUntil: w.at(DAY), snoozedAt: w.at(3 * DAY) });
  finishedTurn(w, ids.snoozeOver, { requested: 4 * DAY });

  // Settled wins over everything: an old question and a failed run must not pull it back into view.
  w.thread(ids.settled, 'Old gingerbread landing page', { settledOverride: 'settled', settledAt: w.at(5 * DAY) });
  w.run(ids.settled, 1, 'failed', { requested: 9 * DAY, completed: 9 * DAY - 2 });
  w.message(ids.settled, 'assistant', 'Should the gingerbread page stay online?', { ago: 9 * DAY - 1, runOrdinal: 1 });
  w.item(ids.settled, 1, 1, 'user_input_request', 'waiting', { ago: 9 * DAY - 1, nodeId: `${ids.settled}:node:asked`, requestId: 'request-settled', questions: [{ header: 'Page', question: 'Keep the gingerbread page online?', options: [] }] });
  w.request('request-settled', ids.settled, `${ids.settled}:node:asked`, 'user_input', 'pending', 9 * DAY - 1);

  w.thread(ids.reopened, 'Reopened rye bread recipe', { settledOverride: 'active', unsettledAt: w.at(DAY) });
  finishedTurn(w, ids.reopened, { requested: 2 * DAY });
}

function fillForks(w) {
  w.thread(ids.forkRoot, 'Garden bed planner', { project: projects.garden });
  finishedTurn(w, ids.forkRoot, { requested: 3 * DAY, assistantText: 'Полив теплицы теперь по расписанию.', userText: 'Составь расписание полива теплицы.' });

  w.thread(ids.forkChild, 'Garden bed planner (raised beds)', {
    project: projects.garden,
    lineage: { parentThreadId: ids.forkRoot, relationshipToParent: 'fork', rootThreadId: ids.forkRoot },
    forkedFrom: { type: 'run', threadId: ids.forkRoot, runId: w.runId(ids.forkRoot, 1) },
  });
  finishedTurn(w, ids.forkChild, { requested: 2 * DAY });

  w.thread(ids.forkGrandchild, 'Garden bed planner (herbs only)', {
    project: projects.garden,
    lineage: { parentThreadId: ids.forkChild, relationshipToParent: 'fork', rootThreadId: ids.forkRoot },
    forkedFrom: { type: 'run', threadId: ids.forkChild, runId: w.runId(ids.forkChild, 1) },
  });
  finishedTurn(w, ids.forkGrandchild, { requested: DAY + 30 });
}

function fillPullRequests(w) {
  w.thread(ids.manyPrs, 'Cart cleanup for GARDEN-7', {
    pullRequests: [
      pullRequest(11, { checksState: 'failing', reviewDecision: 'review-required', mergeability: 'conflicting', title: 'Tidy the cart page', headBranch: 'sam/shop-42-tidy-cart' }),
      pullRequest(12, { isDraft: 1, checksState: 'passing', title: 'SHOP-43 footer links', headBranch: 'sam/draft-footer' }, { source: 'agent' }),
      pullRequest(13, { checksState: 'passing', reviewDecision: 'approved' }),
      pullRequest(14, { state: 'merged', checksState: 'passing', reviewDecision: 'approved', mergeability: 'unknown', mergedAt: '2026-11-02T09:00:00.000Z' }),
      pullRequest(15, { state: 'closed', reviewDecision: 'changes-requested', closedAt: '2026-11-02T09:30:00.000Z' }),
      pullRequest(16, { checksState: 'failing', title: 'Dismissed stack layer' }, { source: 'stack-dismissed' }),
    ],
  });
  finishedTurn(w, ids.manyPrs, {
    requested: 6 * HOUR,
    userText: 'Clean up the cart. See https://linear.app/acme/issue/SHOP-50/checkout-copy for the copy.',
    assistantText: 'The cart is cleaned up. SHOP-51 covers the leftover copy and GPT-4 was not needed.',
  });

  w.thread(ids.mergedPrs, 'Ship the loyalty card', {
    pullRequests: [
      pullRequest(31, { state: 'merged', checksState: 'passing', reviewDecision: 'approved', mergeability: 'unknown' }),
      pullRequest(32, { state: 'merged', checksState: 'pending', mergeability: 'unknown' }),
    ],
  });
  finishedTurn(w, ids.mergedPrs, { requested: 8 * DAY });

  w.thread(ids.draftPr, 'Draft the gift voucher page', { pullRequests: [pullRequest(41, { isDraft: 1, checksState: 'passing' })] });
  finishedTurn(w, ids.draftPr, { requested: 7 * HOUR });
}

// 94 visible items, enough to page the timeline twice, with one payload far bigger than any preview.
function fillLongThread(w) {
  const id = ids.long;
  w.thread(id, 'Rewrite the bread catalogue', { lastVisitedAt: w.at(1) });
  w.run(id, 1, 'completed', { requested: 3 * DAY, started: 3 * DAY, completed: 3 * DAY - 20 });
  w.message(id, 'user', 'Rewrite the bread catalogue and keep the sourdough page first.', { ago: 3 * DAY, runOrdinal: 1 });
  w.item(id, 1, 1, 'user_message', 'completed', { ago: 3 * DAY, text: 'Rewrite the bread catalogue and keep the sourdough page first.', createdBy: 'user' });
  w.item(id, 1, 2, 'reasoning', 'completed', { ago: 3 * DAY, text: 'Private reasoning that must never show.' });
  w.item(id, 1, 3, 'dynamic_tool', 'completed', { ago: 3 * DAY - 1, toolName: 'Read', input: { path: 'catalogue.md' }, output: 'x'.repeat(300_000) });
  w.item(id, 1, 4, 'checkpoint', 'completed', { ago: 3 * DAY - 1, checkpointId: 'checkpoint-1' });
  w.item(id, 1, 5, 'assistant_message', 'completed', { ago: 3 * DAY - 2, text: `Plan: ${'rewrite every loaf entry. '.repeat(200)}` });

  w.run(id, 2, 'completed', { requested: 2 * DAY, started: 2 * DAY, completed: 2 * DAY - 40 });
  let seq = 0;
  const next = () => (seq += 1);
  for (let step = 0; step < 15; step += 1) {
    const ago = 2 * DAY - step;
    w.item(id, 2, next(), 'assistant_message', 'completed', { ago, text: `Step ${step + 1}: updating the catalogue.` });
    w.item(id, 2, next(), 'command_execution', 'completed', { ago, input: 'npm test', output: 'ok' });
    w.item(id, 2, next(), 'command_execution', 'completed', { ago, input: 'npm run lint', output: 'ok' });
    w.item(id, 2, next(), 'file_change', 'completed', { ago, fileName: `catalogue/page-${step}.md`, diffStr: '+ new text' });
    w.item(id, 2, next(), 'dynamic_tool', 'completed', { ago, toolName: 'Read', input: {}, output: 'text' });
    w.item(id, 2, next(), 'notification', 'completed', { ago, summary: `Background check ${step + 1} finished`, outcome: 'completed' });
  }
  // The search words sit far into a long message, so a snippet has to be cut around them.
  w.message(id, 'assistant', `${'We reviewed the notes. '.repeat(60)}The ${SEARCH_WORDS.deepLatin} recipe is ready. ${SEARCH_WORDS.deepCyrillic} готов. ${'More notes follow. '.repeat(60)}`, { ago: 2 * DAY - 10, runOrdinal: 2 });
  w.message(id, 'assistant', 'The catalogue is rewritten. Every loaf has a new description.', { ago: 2 * DAY - 40, runOrdinal: 2 });
  w.item(id, 2, next(), 'assistant_message', 'completed', { ago: 2 * DAY - 40, text: 'The catalogue is rewritten. Every loaf has a new description.' });
}

function fillHidden(w) {
  for (const [index, id] of [hiddenIds.subagentRunning, hiddenIds.subagentDone].entries()) {
    w.thread(id, `Helper ${index + 1}`, {
      lineage: { parentThreadId: ids.waiting, relationshipToParent: 'subagent', rootThreadId: ids.waiting },
      forkedFrom: { type: 'node', nodeId: `${ids.waiting}:node:subagent` },
    });
    w.run(id, 1, index === 0 ? 'running' : 'completed', { requested: 30, completed: index === 0 ? null : 28 });
    w.message(id, 'assistant', `Helper note about ${SEARCH_WORDS.inSubagentOnly} prices.`, { ago: 29, runOrdinal: 1 });
  }

  w.thread(hiddenIds.sideChat, 'Side chat about icing', { lineage: { parentThreadId: ids.ready, relationshipToParent: null, rootThreadId: ids.ready, sideChat: true } });
  w.thread(hiddenIds.archived, 'Archived scone recipe', { archivedAt: w.at(20 * DAY) });
  w.thread(hiddenIds.deleted, 'Deleted test thread', { deleted: true });
  w.message(hiddenIds.deleted, 'user', `A deleted note about ${SEARCH_WORDS.inDeletedOnly} bread.`, { ago: 10 * DAY });
}
