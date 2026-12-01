// Read-only reader of T3 Code's database ($T3_HOME/userdata/statev2.sqlite).
// Nothing here writes: the connection is opened read-only and every query is a SELECT or a PRAGMA read.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { maskSecrets } from './derive.mjs';

const THREADS = 'orchestration_v2_projection_threads';
const RUNS = 'orchestration_v2_projection_runs';
const REQUESTS = 'orchestration_v2_projection_runtime_requests';
const MESSAGES = 'orchestration_v2_projection_messages';
const ITEMS = 'orchestration_v2_projection_turn_items';
const ITEM_COUNTS = 'orchestration_v2_projection_turn_item_counts';
const SUBAGENTS = 'orchestration_v2_projection_subagents';
const PROVIDER_TURNS = 'orchestration_v2_projection_provider_turns';
const SEARCH = 'orchestration_v2_message_search';
const PROJECTS = 'projection_projects';

// Text is cut in SQL so huge payloads never reach JS. The cuts are wider than what the page shows,
// so that a secret crossing the visible limit is still seen whole by maskSecrets.
const PREVIEW_CHARS = 600;
const TAIL_CHARS = 500;
// The last words in full, for the detail panel ("Where it stands").
const LAST_WORDS_CHARS = 20000;
const TIMELINE_SQL_CHARS = 1500;
const TIMELINE_CHARS = 1200;
const TIMELINE_ITEMS = 60;
const SNIPPET_CHARS = 160;
const MAX_HITS_PER_THREAD = 3;
// Rows read per wanted hit, so that one chatty thread does not use up the whole result.
const SEARCH_OVERFETCH = 8;

// json_valid first: one corrupt payload must not fail the whole list.
const LISTED_WHERE = `t.deleted_at IS NULL
    AND CASE WHEN json_valid(t.payload_json) THEN
          json_extract(t.payload_json, '$.archivedAt') IS NULL
          AND json_extract(t.payload_json, '$.lineage.relationshipToParent') IS NOT 'subagent'
          AND json_extract(t.payload_json, '$.lineage.sideChat') IS NOT 1
        ELSE 0 END`;

const REAL_USER = `COALESCE(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user'`;

// The enrichment queries get the listed thread ids as one JSON array parameter.
const IDS = `WITH listed(thread_id) AS MATERIALIZED (SELECT value FROM json_each(?))`;

// T3's partial index over failed error items makes the error lookups a direct hit. SQLite does not pick it
// by itself, so it is named; the second variant is used if a T3 update ever drops or renames that index.
function withErrorIndex(build) {
  return [build('INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx'), build('')];
}

const SQL = {
  projects: `
    SELECT project_id AS id, title, workspace_root AS workspaceRoot, pinned_at IS NOT NULL AS pinned
      FROM ${PROJECTS}
     WHERE deleted_at IS NULL
     ORDER BY title COLLATE NOCASE, project_id`,

  threads: `
    SELECT t.thread_id AS id, t.project_id AS projectId, t.title AS title,
           t.created_at AS createdAt, t.updated_at AS updatedAt,
           json_extract(t.payload_json, '$.branch') AS branch,
           json_extract(t.payload_json, '$.worktreePath') AS worktreePath,
           json_extract(t.payload_json, '$.modelSelection.model') AS model,
           json_extract(t.payload_json, '$.modelSelection.instanceId') AS provider,
           json_extract(t.payload_json, '$.lineage.parentThreadId') AS parentThreadId,
           json_extract(t.payload_json, '$.lineage.rootThreadId') AS rootThreadId,
           json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship,
           json_extract(t.payload_json, '$.forkedFrom.threadId') AS forkedFromThreadId,
           json_extract(t.payload_json, '$.settledOverride') AS settledOverride,
           json_extract(t.payload_json, '$.settledAt') AS settledAt,
           json_extract(t.payload_json, '$.snoozedUntil') AS snoozedUntil,
           json_extract(t.payload_json, '$.pinnedAt') AS pinnedAt,
           json_extract(t.payload_json, '$.lastVisitedAt') AS lastVisitedAt,
           (SELECT json_group_array(json_object(
                     'repository', json_extract(p.value, '$.repository'),
                     'number', json_extract(p.value, '$.number'),
                     'url', json_extract(p.value, '$.url'),
                     'source', json_extract(p.value, '$.source'),
                     'title', json_extract(p.value, '$.snapshot.title'),
                     'state', json_extract(p.value, '$.snapshot.state'),
                     'isDraft', json_extract(p.value, '$.snapshot.isDraft'),
                     'checksState', json_extract(p.value, '$.snapshot.checksState'),
                     'reviewDecision', json_extract(p.value, '$.snapshot.reviewDecision'),
                     'mergeability', json_extract(p.value, '$.snapshot.mergeability'),
                     'headBranch', json_extract(p.value, '$.snapshot.headBranch'),
                     'syncedAt', json_extract(p.value, '$.snapshot.syncedAt')))
              FROM json_each(t.payload_json, '$.pullRequests') p) AS pullRequestsJson
      FROM ${THREADS} t
     WHERE ${LISTED_WHERE}
     ORDER BY t.updated_at DESC, t.thread_id`,

  // Presented run = newest by ordinal that is not a held queued run. Live run = newest one in flight.
  runs: withErrorIndex((hint) => `${IDS}
    SELECT l.thread_id AS id,
           r.status AS runStatus, r.requested_at AS runRequestedAt,
           json_extract(r.payload_json, '$.startedAt') AS runStartedAt, r.completed_at AS runCompletedAt,
           CASE WHEN r.status = 'failed' THEN (
             SELECT json_extract(e.payload_json, '$.failure.class') FROM ${ITEMS} e ${hint}
              WHERE e.thread_id = r.thread_id AND e.run_id = r.run_id AND e.type = 'error' AND e.status = 'failed'
              ORDER BY e.updated_at DESC, e.ordinal DESC LIMIT 1) END AS runFailureClass,
           live.status AS liveRunStatus, live.requested_at AS liveRunRequestedAt,
           (SELECT min(q.requested_at) FROM ${RUNS} q
             WHERE q.thread_id = l.thread_id AND q.status = 'queued') AS oldestQueuedAt,
           (SELECT count(*) FROM ${RUNS} c WHERE c.thread_id = l.thread_id) AS runCount
      FROM listed l
      LEFT JOIN ${RUNS} r ON r.run_id = (
             SELECT c.run_id FROM ${RUNS} c
              WHERE c.thread_id = l.thread_id
                AND NOT (c.status = 'queued' AND json_extract(c.payload_json, '$.queueHeld') IS 1)
              ORDER BY c.ordinal DESC, c.run_id DESC LIMIT 1)
      LEFT JOIN ${RUNS} live ON live.run_id = (
             SELECT a.run_id FROM ${RUNS} a
              WHERE a.thread_id = l.thread_id AND a.status IN ('preparing', 'starting', 'running', 'waiting')
              ORDER BY a.ordinal DESC, a.run_id DESC LIMIT 1)`),

  // Driven by the handful of pending requests, not by the thread list.
  pending: `
    SELECT q.thread_id AS id, q.kind AS kind,
           substr(COALESCE(json_extract(i.payload_json, '$.questions[0].question'),
                           json_extract(i.payload_json, '$.reason'),
                           json_extract(i.payload_json, '$.label'),
                           json_extract(i.payload_json, '$.title')), 1, ${PREVIEW_CHARS}) AS question
      FROM ${REQUESTS} q
      LEFT JOIN ${ITEMS} i ON i.node_id = q.node_id
            AND json_extract(i.payload_json, '$.requestId') = q.runtime_request_id
     WHERE q.status = 'pending'
     ORDER BY q.created_at DESC, q.runtime_request_id`,

  messages: `${IDS},
    last AS (
      SELECT l.thread_id,
        (SELECT m.rowid FROM ${MESSAGES} m
          WHERE m.thread_id = l.thread_id AND m.role = 'user' AND ${REAL_USER}
          ORDER BY m.updated_at DESC, m.message_id DESC LIMIT 1) AS userRowid,
        (SELECT m.rowid FROM ${MESSAGES} m
          WHERE m.thread_id = l.thread_id AND m.role = 'assistant'
          ORDER BY m.created_at DESC, m.message_id DESC LIMIT 1) AS assistantRowid
      FROM listed l)
    SELECT last.thread_id AS id,
           u.created_at AS lastUserAt,
           substr(json_extract(u.payload_json, '$.text'), 1, ${PREVIEW_CHARS}) AS lastUserText,
           a.created_at AS lastAssistantAt,
           substr(json_extract(a.payload_json, '$.text'), 1, ${PREVIEW_CHARS}) AS lastAssistantText,
           substr(json_extract(a.payload_json, '$.text'), -${TAIL_CHARS}) AS lastAssistantTail
      FROM last
      LEFT JOIN ${MESSAGES} u ON u.rowid = last.userRowid
      LEFT JOIN ${MESSAGES} a ON a.rowid = last.assistantRowid`,

  // One session's last message from the owner and last answer from the agent, in full (cut very long ones).
  lastWords: `
    SELECT 'user' AS who, m.created_at AS at, substr(json_extract(m.payload_json, '$.text'), 1, ${LAST_WORDS_CHARS + 1}) AS text
      FROM (SELECT * FROM ${MESSAGES} m WHERE m.thread_id = ?1 AND m.role = 'user' AND ${REAL_USER}
             ORDER BY m.updated_at DESC, m.message_id DESC LIMIT 1) m
    UNION ALL
    SELECT 'agent' AS who, m.created_at AS at, substr(json_extract(m.payload_json, '$.text'), 1, ${LAST_WORDS_CHARS + 1}) AS text
      FROM (SELECT * FROM ${MESSAGES} m WHERE m.thread_id = ?1 AND m.role = 'assistant'
             ORDER BY m.created_at DESC, m.message_id DESC LIMIT 1) m`,

  // lastItemAt reads only the newest few items of each thread through the (thread_id, ordinal) index.
  items: `${IDS}
    SELECT l.thread_id AS id,
           (SELECT COALESCE(sum(c.item_count), 0) FROM ${ITEM_COUNTS} c
             WHERE c.thread_id = l.thread_id) AS itemCount,
           (SELECT max(x.updated_at) FROM (
              SELECT i.updated_at FROM ${ITEMS} i
               WHERE i.thread_id = l.thread_id
               ORDER BY i.ordinal DESC, i.turn_item_id DESC LIMIT 5) x) AS lastItemAt,
           (SELECT count(*) FROM ${ITEMS} i
             WHERE i.thread_id = l.thread_id
               AND i.type IN ('command_execution', 'dynamic_tool', 'subagent')
               AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')) AS pendingBackgroundCount
      FROM listed l`,

  subagentCounts: `
    SELECT s.thread_id AS id, count(*) AS subagentTotal,
           COALESCE(sum(s.status IN ('pending', 'running', 'waiting')), 0) AS subagentLive
      FROM ${SUBAGENTS} s
     GROUP BY s.thread_id`,

  threadExists: `SELECT 1 AS found FROM ${THREADS} WHERE thread_id = ? AND deleted_at IS NULL`,

  // How each session got its title: set by hand, written by T3 Code, being written now; and when its 3rd run ended.
  titleInfo: `
    SELECT t.thread_id AS id,
           COALESCE(json_extract(t.payload_json, '$.titleRenamed'), 0) AS renamed,
           json_extract(t.payload_json, '$.lastTitleRegeneration.completedAt') AS regeneratedAt,
           json_extract(t.payload_json, '$.titleRegeneration.requestId') AS regenerating,
           (SELECT r.completed_at FROM ${RUNS} r WHERE r.thread_id = t.thread_id AND r.ordinal = 3) AS thirdRunAt,
           (SELECT max(r.ordinal) FROM ${RUNS} r WHERE r.thread_id = t.thread_id) AS runs
      FROM ${THREADS} t
     WHERE t.deleted_at IS NULL AND t.archived_at IS NULL`,

  pendingQuestions: `
    SELECT q.kind AS kind, q.created_at AS askedAt,
           json_extract(i.payload_json, '$.questions') AS questionsJson,
           substr(COALESCE(json_extract(i.payload_json, '$.reason'), json_extract(i.payload_json, '$.label'),
                           json_extract(i.payload_json, '$.title')), 1, ${PREVIEW_CHARS}) AS fallback
      FROM ${REQUESTS} q
      LEFT JOIN ${ITEMS} i ON i.node_id = q.node_id
            AND json_extract(i.payload_json, '$.requestId') = q.runtime_request_id
     WHERE q.thread_id = ? AND q.status = 'pending'
     ORDER BY q.created_at, q.runtime_request_id`,

  // Reasoning and checkpoints are skipped. Tool rows carry a name only: their input and output stay in SQLite.
  timeline: `
    SELECT i.ordinal AS ordinal, i.type AS type, i.updated_at AS updatedAt,
           CASE WHEN i.type IN ('command_execution', 'dynamic_tool', 'file_change', 'file_search', 'web_search', 'subagent')
                THEN NULL ELSE json_extract(i.payload_json, '$.startedAt') END AS startedAt,
           CASE WHEN i.type = 'user_message' THEN json_extract(i.payload_json, '$.createdBy') END AS createdBy,
           CASE WHEN i.type = 'dynamic_tool' THEN json_extract(i.payload_json, '$.toolName') END AS toolName,
           substr(CASE i.type
             WHEN 'user_message' THEN json_extract(i.payload_json, '$.text')
             WHEN 'assistant_message' THEN json_extract(i.payload_json, '$.text')
             WHEN 'notification' THEN json_extract(i.payload_json, '$.summary')
             WHEN 'system_notice' THEN json_extract(i.payload_json, '$.message')
             WHEN 'run_interrupt_request' THEN json_extract(i.payload_json, '$.message')
             WHEN 'run_interrupt_result' THEN json_extract(i.payload_json, '$.message')
             WHEN 'handoff' THEN json_extract(i.payload_json, '$.summary')
             WHEN 'error' THEN json_extract(i.payload_json, '$.failure.message')
             WHEN 'user_input_request' THEN json_extract(i.payload_json, '$.questions[0].question')
             WHEN 'secret_request' THEN COALESCE(json_extract(i.payload_json, '$.reason'), json_extract(i.payload_json, '$.label'))
             WHEN 'command_execution' THEN NULL
             WHEN 'dynamic_tool' THEN NULL
             WHEN 'file_change' THEN NULL
             WHEN 'file_search' THEN NULL
             WHEN 'web_search' THEN NULL
             WHEN 'subagent' THEN NULL
             ELSE json_extract(i.payload_json, '$.title') END, 1, ${TIMELINE_SQL_CHARS}) AS text
      FROM ${ITEMS} i
     WHERE i.thread_id = ? AND i.ordinal < ? AND i.type NOT IN ('reasoning', 'checkpoint')
     ORDER BY i.ordinal DESC, i.turn_item_id DESC
     LIMIT ${TIMELINE_ITEMS}`,

  runSummary: `
    SELECT count(*) AS count, COALESCE(sum(status = 'failed'), 0) AS failed,
           COALESCE(CAST(round(sum(max(0, (julianday(completed_at) - julianday(json_extract(payload_json, '$.startedAt'))) * 86400))) AS INTEGER), 0) AS workSeconds
      FROM ${RUNS} WHERE thread_id = ?`,

  lastError: withErrorIndex((hint) => `
    SELECT substr(json_extract(e.payload_json, '$.failure.message'), 1, ${PREVIEW_CHARS}) AS message
      FROM ${ITEMS} e ${hint}
     WHERE e.thread_id = ? AND e.type = 'error' AND e.status = 'failed'
     ORDER BY e.updated_at DESC, e.ordinal DESC LIMIT 1`),

  tokens: `
    SELECT COALESCE(sum(json_extract(payload_json, '$.turnTokenUsage.inputTokens')), 0) AS input,
           COALESCE(sum(json_extract(payload_json, '$.turnTokenUsage.outputTokens')), 0) AS output
      FROM ${PROVIDER_TURNS} WHERE thread_id = ?`,

  subagents: `
    SELECT s.status AS status,
           substr(json_extract(s.payload_json, '$.title'), 1, 200) AS title,
           substr(json_extract(s.payload_json, '$.progress'), 1, 200) AS progress,
           json_array_length(s.payload_json, '$.workflow.agents') AS total,
           (SELECT count(*) FROM json_each(s.payload_json, '$.workflow.agents') a
             WHERE json_extract(a.value, '$.state') = 'completed') AS done
      FROM ${SUBAGENTS} s
     WHERE s.thread_id = ?
     ORDER BY s.started_at DESC, s.subagent_id DESC
     LIMIT 100`,

  // The FTS table is contentless, so the text comes from the message row. instr() finds the first token
  // when its case matches (lower() is ASCII-only); otherwise the head of the message is returned and JS looks again.
  search: `
    SELECT h.threadId, h.title, h.role, h.at,
           CASE WHEN h.pos > 0 THEN substr(h.text, max(1, h.pos - 400), 1000) ELSE substr(h.text, 1, 8000) END AS excerpt
      FROM (
        SELECT m.thread_id AS threadId, t.title AS title, m.role AS role, m.created_at AS at, s.rowid AS hitRowid,
               COALESCE(m.search_text, json_extract(m.payload_json, '$.text')) AS text,
               instr(lower(COALESCE(m.search_text, json_extract(m.payload_json, '$.text'))), lower(?2)) AS pos
          FROM ${SEARCH} s
          JOIN ${MESSAGES} m ON m.rowid = s.rowid
          JOIN ${THREADS} t ON t.thread_id = m.thread_id
         WHERE s.${SEARCH} MATCH ?1 AND ${LISTED_WHERE}
         ORDER BY s.rowid DESC
         LIMIT ?3) h
     ORDER BY h.hitRowid DESC`,

  dataVersion: 'PRAGMA data_version',

  // The unary plus keeps the walk in rowid order, so each page reads only its own rows.
  messageTexts: `
    WITH listed AS MATERIALIZED (SELECT t.thread_id FROM ${THREADS} t WHERE ${LISTED_WHERE})
    SELECT m.rowid AS rowid, m.thread_id AS threadId, m.role AS role, json_extract(m.payload_json, '$.text') AS text
      FROM ${MESSAGES} m
     WHERE m.rowid > ?
       AND (m.role = 'assistant' OR (m.role = 'user' AND ${REAL_USER}))
       AND +m.thread_id IN (SELECT thread_id FROM listed)
     ORDER BY m.rowid
     LIMIT ?`,

  // The same messages for one thread, straight through the (thread_id, created_at) index.
  messageTextsOf: `
    SELECT m.thread_id AS threadId, m.role AS role, json_extract(m.payload_json, '$.text') AS text
      FROM ${THREADS} t
      JOIN ${MESSAGES} m ON m.thread_id = t.thread_id
     WHERE t.thread_id = ? AND ${LISTED_WHERE}
       AND (m.role = 'assistant' OR (m.role = 'user' AND ${REAL_USER}))
     ORDER BY m.created_at, m.message_id`,
};

const LABELS = {
  projects: 'projects',
  threads: 'thread list',
  runs: 'runs',
  pending: 'pending questions',
  messages: 'last messages',
  items: 'timeline counts',
  subagentCounts: 'subagent counts',
  threadExists: 'thread lookup',
  titleInfo: 'title history',
  pendingQuestions: 'pending questions of a thread',
  timeline: 'timeline',
  runSummary: 'run history',
  lastError: 'last error',
  tokens: 'token usage',
  lastWords: 'last messages',
  subagents: 'subagents',
  search: 'message search',
  messageTexts: 'message texts',
  messageTextsOf: 'message texts of a thread',
  dataVersion: 'change signal',
};

const TOOL_NAMES = {
  command_execution: 'Bash',
  file_change: 'Edit',
  file_search: 'Search',
  web_search: 'WebSearch',
  subagent: 'Subagent',
};

const KIND_BY_TYPE = {
  assistant_message: 'assistant',
  error: 'error',
  user_input_request: 'question',
  secret_request: 'question',
  approval_request: 'question',
  link_request: 'question',
};

const NOTICE_TEXT = {
  compaction: 'Context compacted',
  handoff: 'Handed off to another model',
};

export function openT3({ t3Home } = {}) {
  const home = t3Home || process.env.T3_HOME || join(homedir(), '.t3');
  const dbPath = join(home, 'userdata', 'statev2.sqlite');
  const warnings = [];
  const problems = new Map();
  const statements = new Map();
  let db = null;
  let openedFile = null;
  let closed = false;
  let environmentId = null;

  // `warnings` stays the same array object for the life of the reader, so callers may keep a reference.
  function setProblem(key, message) {
    if (problems.get(key) === message) return;
    if (message === null) {
      if (!problems.delete(key)) return;
    } else {
      problems.set(key, message);
    }
    warnings.splice(0, warnings.length, ...new Set(problems.values()));
  }

  function fileIdentity() {
    try {
      const stat = statSync(dbPath);
      return `${stat.dev}:${stat.ino}`;
    } catch {
      return null;
    }
  }

  function disconnect() {
    statements.clear();
    try {
      db?.close();
    } catch {
      // already closed
    }
    db = null;
    openedFile = null;
  }

  function connect() {
    if (closed) return null;
    if (db) return db;
    if (!existsSync(dbPath)) {
      setProblem('open', `T3 Code database not found at ${dbPath}`);
      return null;
    }
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
      db.exec('PRAGMA query_only = 1');
      openedFile = fileIdentity();
      setProblem('open', null);
    } catch (error) {
      disconnect();
      setProblem('open', `T3 Code database could not be opened at ${dbPath}: ${error.message}`);
    }
    return db;
  }

  // T3 may swap the database file (restore, migration). A connection to the old file would go stale silently.
  function reconnectIfReplaced() {
    if (db && openedFile !== fileIdentity()) disconnect();
  }

  function all(name, params = []) {
    const connection = connect();
    if (!connection) return [];
    try {
      let statement = statements.get(name);
      if (!statement) {
        statement = prepareFirstThatCompiles(connection, SQL[name]);
        statements.set(name, statement);
      }
      const rows = statement.all(...params);
      setProblem(name, null);
      return rows;
    } catch (error) {
      statements.delete(name);
      setProblem(name, `T3 Code data could not be read (${LABELS[name]}): ${error.message}`);
      return [];
    }
  }

  // Several queries inside one read transaction see one moment of T3's data, even if T3 commits in between.
  function snapshot(read) {
    const connection = connect();
    if (!connection) return read();
    try {
      connection.exec('BEGIN');
    } catch {
      return read();
    }
    try {
      return read();
    } finally {
      try {
        connection.exec('COMMIT');
      } catch {
        // the read transaction ends with the connection
      }
    }
  }

  function dataVersion() {
    reconnectIfReplaced();
    return Number(all('dataVersion')[0]?.data_version ?? 0);
  }

  function readEnvironmentId() {
    if (environmentId) return environmentId;
    try {
      environmentId = readFileSync(join(home, 'userdata', 'environment-id'), 'utf8').trim();
    } catch {
      environmentId = null;
    }
    return environmentId ?? '';
  }

  function projects() {
    return all('projects').map((row) => ({
      id: row.id,
      title: row.title,
      workspaceRoot: row.workspaceRoot,
      pinned: row.pinned === 1,
    }));
  }

  function threadRows() {
    return snapshot(readThreadRows);
  }

  function readThreadRows() {
    const threads = all('threads');
    if (threads.length === 0) return [];
    const ids = JSON.stringify(threads.map((row) => row.id));
    const runs = byId(all('runs', [ids]));
    const messages = byId(all('messages', [ids]));
    const items = byId(all('items', [ids]));
    const subagents = byId(all('subagentCounts'));
    const pending = pendingByThread(all('pending'));
    return threads.map(({ pullRequestsJson, ...row }) => ({
      ...EMPTY_ROW,
      ...row,
      pullRequests: parseJsonArray(pullRequestsJson),
      ...withoutId(runs.get(row.id)),
      ...withoutId(messages.get(row.id)),
      ...withoutId(items.get(row.id)),
      ...withoutId(subagents.get(row.id)),
      ...pending.get(row.id),
    }));
  }

  function threadDetail(threadId, { before } = {}) {
    if (typeof threadId !== 'string') return null;
    return snapshot(() => readThreadDetail(threadId, toOrdinal(before)));
  }

  function readThreadDetail(threadId, beforeOrdinal) {
    if (all('threadExists', [threadId]).length === 0) return null;
    const summary = all('runSummary', [threadId])[0];
    const failure = all('lastError', [threadId])[0];
    const usage = all('tokens', [threadId])[0];
    return {
      pendingQuestions: all('pendingQuestions', [threadId]).flatMap(toPendingQuestions),
      timeline: buildTimeline(all('timeline', [threadId, beforeOrdinal])),
      runs: {
        count: summary?.count ?? 0,
        failed: summary?.failed ?? 0,
        workSeconds: summary?.workSeconds ?? 0,
        lastError: failure?.message ? cut(maskSecrets(failure.message), 300) : null,
      },
      tokens: { input: usage?.input ?? 0, output: usage?.output ?? 0 },
      subagents: all('subagents', [threadId]).map(toSubagent),
      lastWords: toLastWords(all('lastWords', [threadId])),
    };
  }

  function search(q, { limit = 40 } = {}) {
    const tokens = searchTokens(q);
    if (tokens.length === 0) return [];
    const wanted = Math.max(1, Math.min(Number(limit) || 40, 200));
    const match = tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(' ');
    const rows = all('search', [match, tokens[0], wanted * SEARCH_OVERFETCH]);
    const perThread = new Map();
    const hits = [];
    for (const row of rows) {
      const seen = perThread.get(row.threadId) ?? 0;
      if (seen >= MAX_HITS_PER_THREAD) continue;
      perThread.set(row.threadId, seen + 1);
      hits.push({
        threadId: row.threadId,
        title: row.title,
        role: row.role,
        at: row.at,
        snippet: buildSnippet(row.excerpt ?? '', tokens),
      });
      if (hits.length >= wanted) break;
    }
    return hits;
  }

  // Reads in pages so that no statement (and no read transaction) stays open between yields.
  // With `threadIds` only those threads are read, which is far cheaper than walking every message.
  function* messageTexts({ threadIds } = {}) {
    if (Array.isArray(threadIds)) {
      for (const threadId of threadIds) {
        for (const row of all('messageTextsOf', [threadId])) {
          if (typeof row.text === 'string' && row.text !== '') yield { threadId: row.threadId, role: row.role, text: row.text };
        }
      }
      return;
    }
    let afterRowid = 0;
    for (;;) {
      const rows = all('messageTexts', [afterRowid, 1000]);
      if (rows.length === 0) return;
      for (const row of rows) {
        if (typeof row.text === 'string' && row.text !== '') {
          yield { threadId: row.threadId, role: row.role, text: row.text };
        }
      }
      afterRowid = rows[rows.length - 1].rowid;
    }
  }

  function close() {
    closed = true;
    disconnect();
  }

  connect();

  return {
    dbPath,
    warnings,
    get environmentId() {
      return readEnvironmentId();
    },
    dataVersion,
    projects,
    threadRows,
    titleInfo: () => all('titleInfo').map((row) => ({ ...row, renamed: row.renamed === 1 || row.renamed === true })),
    threadDetail,
    search,
    messageTexts,
    close,
  };
}

function prepareFirstThatCompiles(connection, variants) {
  let failure;
  for (const sql of [].concat(variants)) {
    try {
      return connection.prepare(sql);
    } catch (error) {
      failure = error;
    }
  }
  throw failure;
}

// Every field deriveThread reads, so a failed enrichment query leaves nulls and zeros instead of undefined.
const EMPTY_ROW = {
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
};

// `before` comes from a query string; anything that is not a number means "from the newest item".
function toOrdinal(before) {
  if (before === null || before === undefined || before === '') return Number.MAX_SAFE_INTEGER;
  const ordinal = Number(before);
  return Number.isFinite(ordinal) ? ordinal : Number.MAX_SAFE_INTEGER;
}

function byId(rows) {
  return new Map(rows.map((row) => [row.id, row]));
}

function withoutId(row) {
  if (!row) return undefined;
  const { id, ...rest } = row;
  return rest;
}

function parseJsonArray(text) {
  if (typeof text !== 'string') return [];
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// Rows arrive newest first, so the first question seen per thread is the newest one.
function pendingByThread(rows) {
  const result = new Map();
  for (const row of rows) {
    if (row.kind === 'auth_refresh') continue;
    const entry = result.get(row.id) ?? { pendingInputCount: 0, pendingApprovalCount: 0, pendingQuestion: null };
    if (row.kind === 'user_input') entry.pendingInputCount += 1;
    else entry.pendingApprovalCount += 1;
    entry.pendingQuestion ??= row.question ?? null;
    result.set(row.id, entry);
  }
  return result;
}

function toPendingQuestions(row) {
  if (row.kind === 'auth_refresh') return [];
  const questions = parseJsonArray(row.questionsJson);
  if (questions.length === 0) {
    const fallback = row.fallback ?? (row.kind === 'user_input' ? 'Waiting for your answer' : 'Waiting for your approval');
    return [{ header: row.kind === 'user_input' ? '' : 'Approval', question: cut(maskSecrets(fallback), 1000), options: [], askedAt: row.askedAt }];
  }
  return questions.map((question) => ({
    header: cut(maskSecrets(String(question?.header ?? '')), 120),
    question: cut(maskSecrets(String(question?.question ?? '')), 1000),
    options: (Array.isArray(question?.options) ? question.options : []).map((option) => ({
      label: cut(maskSecrets(String(option?.label ?? '')), 200),
      description: cut(maskSecrets(String(option?.description ?? '')), 400),
    })),
    askedAt: row.askedAt,
  }));
}

/** `{ user, agent }`, each `{ text, at, cut }` or null. Secrets are masked; a very long text is cut. */
export function toLastWords(rows) {
  const out = { user: null, agent: null };
  for (const row of rows ?? []) {
    if ((row.who !== 'user' && row.who !== 'agent') || typeof row.text !== 'string' || !row.text.trim()) continue;
    const long = row.text.length > LAST_WORDS_CHARS;
    out[row.who] = { text: maskSecrets(long ? row.text.slice(0, LAST_WORDS_CHARS) : row.text), at: row.at ?? null, cut: long };
  }
  return out;
}

function toSubagent(row) {
  const isWorkflow = Number(row.total) > 0;
  return {
    title: cut(maskSecrets(row.title ?? ''), 200),
    status: row.status,
    progress: row.progress ? cut(maskSecrets(row.progress), 200) : null,
    done: isWorkflow ? row.done : row.status === 'completed' ? 1 : 0,
    total: isWorkflow ? row.total : 1,
  };
}

function toolName(row) {
  if (row.type === 'dynamic_tool') return row.toolName || 'Tool';
  return TOOL_NAMES[row.type] ?? null;
}

function timelineKind(row) {
  if (row.type === 'user_message') return (row.createdBy ?? 'user') === 'user' ? 'user' : 'notice';
  return KIND_BY_TYPE[row.type] ?? 'notice';
}

// Rows arrive newest first; the result is oldest first with each run of tool items folded into one row.
function buildTimeline(rows) {
  const timeline = [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    const tool = toolName(row);
    const previous = timeline[timeline.length - 1];
    if (tool) {
      if (previous?.kind === 'tools') {
        previous.tools[tool] = (previous.tools[tool] ?? 0) + 1;
        previous.at = row.updatedAt;
      } else {
        timeline.push({ ordinal: row.ordinal, kind: 'tools', text: '', at: row.updatedAt, tools: { [tool]: 1 } });
      }
      continue;
    }
    const text = row.text ?? NOTICE_TEXT[row.type] ?? '';
    timeline.push({
      ordinal: row.ordinal,
      kind: timelineKind(row),
      text: cut(maskSecrets(text), TIMELINE_CHARS),
      at: row.startedAt ?? row.updatedAt,
    });
  }
  for (const entry of timeline) {
    if (entry.kind === 'tools') {
      entry.text = Object.entries(entry.tools).map(([name, count]) => (count > 1 ? `${name} ×${count}` : name)).join(', ');
    }
  }
  return timeline;
}

// T3 indexes text with curly apostrophes straightened, so the query gets the same treatment.
function searchTokens(q) {
  if (typeof q !== 'string') return [];
  return q
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[‘’]/g, "'")
    .split(/\s+/)
    .map((token) => token.replace(/^"+|"+$/g, ''))
    .filter((token) => Array.from(token).length >= 3)
    .slice(0, 12);
}

function findToken(text, tokens) {
  const lower = text.toLowerCase();
  let best = -1;
  for (const token of tokens) {
    const at = lower.indexOf(token.toLowerCase());
    if (at !== -1 && (best === -1 || at < best)) best = at;
  }
  return best;
}

// The excerpt is masked before it is cut, so a secret crossing the cut can not leave a readable piece behind.
function buildSnippet(excerpt, tokens) {
  const masked = maskSecrets(excerpt).replace(/\s+/g, ' ').trim();
  const at = findToken(masked, tokens);
  const start = at > 60 ? at - 50 : 0;
  const end = Math.min(masked.length, start + SNIPPET_CHARS - 2);
  const body = safeSlice(masked, start, end);
  return `${start > 0 ? '…' : ''}${body}${end < masked.length ? '…' : ''}`;
}

function safeSlice(text, start, end) {
  let from = start;
  let to = end;
  if (isLowSurrogate(text.charCodeAt(from))) from += 1;
  if (isHighSurrogate(text.charCodeAt(to - 1))) to -= 1;
  return text.slice(from, to);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function cut(text, max) {
  if (text.length <= max) return text;
  return `${safeSlice(text, 0, max - 1)}…`;
}
