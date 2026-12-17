// Made-up Claude Code transcripts for tests: buildClaudeFixture(dir) writes dir/projects/<folder>/<id>.jsonl
// (and a few subagent files), so `dir` works as the Claude Code home. Never the real ~/.claude.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { FAKE_SECRET } from './fixture.mjs';

const MINUTE = 60_000;
const sid = (n) => `c1a0de00-0000-4000-8000-${String(n).padStart(12, '0')}`;

export const claudeIds = {
  cli: sid(1), // a cli session in the bakery project's folder, finished, with a PR and the fake secret
  asks: sid(2), // a Claude Desktop session with a custom title and a pending AskUserQuestion; one corrupt line
  busy: sid(3), // an sdk session at work, with two subagents (one still running)
  t3: sid(4), // run by T3 Code itself: must be skipped
  scheduled: sid(5), // a scheduled task run: must be skipped
  interrupted: sid(6), // stopped by the person: idle
  old: sid(7), // finished forty days ago: looks settled
  fork: sid(8), // forked from the cli session
  hidden: sid(9), // in a temp folder: skipped
  quiet: sid(10), // a tool call left pending for long, permissions bypassed: idle, not "needs me"
};

export const CLAUDE_FOLDERS = {
  bakery: '/tmp/fixture/bakery-site/web',
  greenhouse: '/work/greenhouse',
  quote: "/work/o'brien notes",
};

export const shownClaudeIds = [claudeIds.cli, claudeIds.asks, claudeIds.busy, claudeIds.interrupted, claudeIds.old, claudeIds.fork, claudeIds.quiet];

function writer(now) {
  const at = (minutesAgo) => new Date(now - minutesAgo * MINUTE).toISOString();
  let serial = 0;
  const uuid = () => `u-${(serial += 1)}`;
  const base = (sessionId, extra) => ({ sessionId, uuid: uuid(), userType: 'external', version: '9.9.9', ...extra });
  return {
    at,
    meta: (sessionId) => ({ type: 'atis-latch', sessionId }),
    user: (sessionId, text, minutesAgo, { cwd, entrypoint = 'cli', gitBranch = 'main', ...extra } = {}) =>
      base(sessionId, { type: 'user', cwd, entrypoint, gitBranch, timestamp: at(minutesAgo), promptSource: 'typed', turnOrigin: 'human', message: { role: 'user', content: text }, ...extra }),
    toolResult: (sessionId, toolUseId, minutesAgo, { cwd, entrypoint = 'cli', gitBranch = 'main' } = {}) =>
      base(sessionId, { type: 'user', cwd, entrypoint, gitBranch, timestamp: at(minutesAgo), toolUseResult: { ok: true }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] } }),
    assistant: (sessionId, blocks, minutesAgo, { cwd, entrypoint = 'cli', id = `msg-${serial}`, stop = 'end_turn', gitBranch = 'main' } = {}) =>
      base(sessionId, { type: 'assistant', cwd, entrypoint, gitBranch, timestamp: at(minutesAgo), message: { id, role: 'assistant', model: 'claude-fixture-1', stop_reason: stop, content: blocks } }),
    system: (sessionId, subtype, minutesAgo, { cwd, entrypoint = 'cli', gitBranch = 'main' } = {}) =>
      base(sessionId, { type: 'system', subtype, cwd, entrypoint, gitBranch, timestamp: at(minutesAgo) }),
  };
}

function folderName(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** Writes the transcripts and sets each file's time. Returns `{ home, ids, files, now }`. */
export function buildClaudeFixture(dir, { now = Date.now() } = {}) {
  const w = writer(now);
  const home = dir;
  const files = {};
  const write = (id, cwd, lines, minutesAgo, { raw = [], folder = folderName(cwd) } = {}) => {
    const folderPath = join(home, 'projects', folder);
    mkdirSync(folderPath, { recursive: true });
    const file = join(folderPath, `${id}.jsonl`);
    const text = lines.map((line) => JSON.stringify(line));
    for (const [index, piece] of raw) text.splice(index, 0, piece);
    writeFileSync(file, `${text.join('\n')}\n`);
    const time = new Date(now - minutesAgo * MINUTE);
    utimesSync(file, time, time);
    files[id] = file;
    return file;
  };

  // 1. cli, finished two hours ago, a PR, the fake secret in the first prompt.
  {
    const id = claudeIds.cli;
    const cwd = CLAUDE_FOLDERS.bakery;
    const o = { cwd, entrypoint: 'cli', gitBranch: 'feat/rye-timer' };
    write(id, cwd, [
      w.meta(id),
      w.user(id, `Use the staging key ${FAKE_SECRET} to update the rye loaf timer.`, 150, o),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls' } }], 149, { ...o, stop: 'tool_use' }),
      w.toolResult(id, 'tu-1', 149, o),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'ls' } }], 148, { ...o, stop: 'tool_use' }),
      w.toolResult(id, 'tu-2', 148, o),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-3', name: 'Edit', input: {} }], 147, { ...o, stop: 'tool_use' }),
      w.toolResult(id, 'tu-3', 147, o),
      w.assistant(id, [{ type: 'text', text: 'The timer now rings after forty minutes.' }], 146, { ...o, id: 'm-cli-1' }),
      { type: 'pr-link', sessionId: id, prNumber: 42, prRepository: 'example-org/bakery-site', prUrl: 'https://github.com/example-org/bakery-site/pull/42', timestamp: w.at(140) },
      w.user(id, 'Open a pull request for it.', 125, o),
      w.assistant(id, [{ type: 'text', text: 'Opened the pull request.' }], 121, { ...o, id: 'm-cli-2' }),
      w.system(id, 'stop_hook_summary', 121, o),
      { type: 'ai-title', sessionId: id, aiTitle: 'Rye loaf timer' },
      { type: 'last-prompt', sessionId: id, lastPrompt: 'Open a pull request for it.', leafUuid: 'u-1' },
      { type: 'cost-state', sessionId: id, totalCostUSD: 0.5, modelUsage: { 'claude-fixture-1': { inputTokens: 1200, outputTokens: 340 } } },
    ], 120);
  }

  // 2. Claude Desktop, custom title, asks a question (no answer yet), with one corrupt line.
  {
    const id = claudeIds.asks;
    const cwd = CLAUDE_FOLDERS.greenhouse;
    const o = { cwd, entrypoint: 'claude-desktop' };
    write(id, cwd, [
      { type: 'custom-title', sessionId: id, customTitle: 'Greenhouse layout' },
      w.meta(id),
      w.user(id, 'Plan the greenhouse beds.', 40, { ...o, promptSource: 'sdk', turnOrigin: 'sdk' }),
      w.assistant(id, [{ type: 'text', text: 'I need one choice from you.' }], 39, { ...o, id: 'm-ask', stop: 'tool_use' }),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-ask', name: 'AskUserQuestion', input: { questions: [{ header: 'Beds', question: 'Raised beds or ground beds?', multiSelect: false, options: [{ label: 'Raised', description: 'Easier on the back' }, { label: 'Ground', description: 'Cheaper' }] }] } }], 39, { ...o, id: 'm-ask', stop: 'tool_use' }),
      { type: 'custom-title', sessionId: id, customTitle: 'Greenhouse bed layout' },
    ], 30, { raw: [[3, '{"type":"user", this line is broken']] });
  }

  // 3. sdk, at work right now (file just changed), with two subagents: one finished, one still running.
  {
    const id = claudeIds.busy;
    const cwd = CLAUDE_FOLDERS.greenhouse;
    const o = { cwd, entrypoint: 'sdk-ts' };
    const file = write(id, cwd, [
      w.user(id, 'Count the seedlings in every tray.', 5, { ...o, promptSource: 'sdk' }),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-task', name: 'Agent', input: {} }], 4, { ...o, stop: 'tool_use' }),
    ], 0.1);
    const sessionDir = file.replace(/\.jsonl$/, '');
    const agents = join(sessionDir, 'subagents');
    const flow = join(agents, 'workflows', 'wf_trays');
    mkdirSync(flow, { recursive: true });
    writeFileSync(join(agents, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Find the tray list', finished: true }));
    writeFileSync(join(agents, 'agent-a1.jsonl'), `${JSON.stringify(w.user(id, 'sub', 30, { ...o, isSidechain: true, agentId: 'a1' }))}\n`);
    const old = new Date(now - 30 * MINUTE);
    utimesSync(join(agents, 'agent-a1.jsonl'), old, old);
    writeFileSync(join(flow, 'agent-b2.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Count tray B', finished: false }));
    writeFileSync(join(flow, 'agent-b2.jsonl'), `${JSON.stringify(w.user(id, 'sub', 0, { ...o, isSidechain: true, agentId: 'b2' }))}\n`);
  }

  // 4. Run by T3 Code: T3 Code lists it already.
  {
    const id = claudeIds.t3;
    const cwd = CLAUDE_FOLDERS.greenhouse;
    const o = { cwd, entrypoint: 't3-code' };
    write(id, cwd, [
      { type: 'custom-title', sessionId: id, customTitle: 'A T3 Code thread' },
      w.user(id, 'Water the tomatoes.', 20, { ...o, promptSource: 'sdk' }),
      w.assistant(id, [{ type: 'text', text: 'Done.' }], 19, o),
    ], 19);
  }

  // 5. A scheduled task run: the first user line was sent by a schedule.
  {
    const id = claudeIds.scheduled;
    const cwd = '/work/scratch-runs';
    const o = { cwd, entrypoint: 'claude-desktop' };
    write(id, cwd, [
      w.user(id, 'Run the nightly check.', 60, { ...o, promptSource: 'system', turnOrigin: 'scheduled', origin: { kind: 'task-notification', subkind: 'scheduled-trigger' } }),
      w.assistant(id, [{ type: 'text', text: 'Checked.' }], 59, o),
      { type: 'custom-title', sessionId: id, customTitle: 'Nightly check' },
    ], 59);
  }

  // 6. Interrupted by the person.
  {
    const id = claudeIds.interrupted;
    const cwd = CLAUDE_FOLDERS.quote;
    const o = { cwd, entrypoint: 'cli' };
    write(id, cwd, [
      w.user(id, 'Sort the recipe cards by season.', 300, o),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-int', name: 'Bash', input: {} }], 299, { ...o, stop: 'tool_use' }),
      w.user(id, '[Request interrupted by user for tool use]', 298, o),
    ], 298);
  }

  // 7. Finished forty days ago.
  {
    const id = claudeIds.old;
    const cwd = CLAUDE_FOLDERS.greenhouse;
    const o = { cwd, entrypoint: 'cli' };
    write(id, cwd, [
      w.user(id, 'Label the seed drawers.', 40 * 24 * 60 + 5, o),
      w.assistant(id, [{ type: 'text', text: 'Labelled.' }], 40 * 24 * 60, o),
    ], 40 * 24 * 60);
  }

  // 8. Forked from the cli session: its first lines are copies that name where they came from.
  {
    const id = claudeIds.fork;
    const cwd = CLAUDE_FOLDERS.bakery;
    const o = { cwd, entrypoint: 'cli', forkedFrom: { sessionId: claudeIds.cli, messageUuid: 'u-2' } };
    write(id, cwd, [
      w.user(id, 'Open a pull request for it.', 125, o),
      w.assistant(id, [{ type: 'text', text: 'Opened the pull request.' }], 121, o),
      w.user(id, 'Now try a sixty minute timer instead.', 90, { cwd, entrypoint: 'cli' }),
      w.assistant(id, [{ type: 'text', text: 'Which oven should it use?' }], 89, { cwd, entrypoint: 'cli' }),
      { type: 'ai-title', sessionId: id, aiTitle: 'Rye timer, sixty minutes' },
    ], 89);
  }

  // 9. In a temp folder: never shown.
  write(claudeIds.hidden, '/private/var/folders/xy/T/tmp1', [
    w.user(claudeIds.hidden, 'A throwaway run.', 10, { cwd: '/private/var/folders/xy/T/tmp1' }),
  ], 10, { folder: '-private-var-folders-xy-T-tmp1' });

  // 10. A tool call that never got its result, long ago, with permissions bypassed (no prompt can be open): idle, no alarm.
  {
    const id = claudeIds.quiet;
    const cwd = CLAUDE_FOLDERS.greenhouse;
    const o = { cwd, entrypoint: 'cli' };
    write(id, cwd, [
      w.user(id, 'Check the soil sensors.', 200, { ...o, permissionMode: 'bypassPermissions' }),
      w.assistant(id, [{ type: 'tool_use', id: 'tu-quiet', name: 'Bash', input: {} }], 199, { ...o, stop: 'tool_use' }),
    ], 199);
  }

  return { home, ids: claudeIds, files, now };
}

/**
 * The Claude app's own session records (`<dir>/<a>/<b>/local_<id>.json`), made up: the "asks" session renamed in the
 * app, the "interrupted" one archived there, the "cli" one run by a scheduled task, the "busy" one started from "asks"
 * as a side session, the "quiet" one forked from "asks" in the app, one record for no transcript and one broken file. Returns the folder to pass as `appDir`.
 */
export function buildClaudeAppFixture(dir) {
  const appDir = join(dir, 'claude-code-sessions');
  const folder = join(appDir, 'a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002');
  mkdirSync(folder, { recursive: true });
  const record = (n, fields) => writeFileSync(join(folder, `local_e0000000-0000-4000-8000-${String(n).padStart(12, '0')}.json`), JSON.stringify({
    sessionId: `local_e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`, createdAt: 0, lastActivityAt: 0, isArchived: false, ...fields,
  }));
  record(1, { cliSessionId: claudeIds.asks, title: 'Greenhouse beds (app title)' });
  record(2, { cliSessionId: claudeIds.interrupted, title: 'Quote notes', isArchived: true });
  record(3, { cliSessionId: claudeIds.cli, title: 'Rye check', scheduledTaskId: 'rye-check' });
  record(4, { cliSessionId: 'c1a0de00-0000-4000-8000-999999999999', title: 'No transcript' });
  record(5, { cliSessionId: claudeIds.busy, spawnedFrom: { sessionId: 'local_e0000000-0000-4000-8000-000000000001', taskId: 'task_1', sideSession: true } });
  record(6, { cliSessionId: claudeIds.quiet, forkedFromSessionId: 'local_e0000000-0000-4000-8000-000000000001' });
  writeFileSync(join(folder, 'local_broken.json'), '{ not json');
  return appDir;
}
