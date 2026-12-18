// Made-up rows as another Mac ("Test Mac B") pushes them: the shape claudecode.mjs's rowFromSummary makes.
// Names, folders and addresses are invented; nothing here comes from a real Mac.

export const MAC_B = { id: 'env-test-mac-b-0001', name: 'Test Mac B' };
export const MAC_C = { id: 'env-test-mac-c-0001', name: 'Test Mac C' };
export const B_HOST = 'b.example.ts.net';
export const B_IP = '100.101.102.103';
export const B_IP6 = 'fd7a:115c:a1e0::1234';

export const bSession = (n) => `b0b0b0b0-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** One pushed row; `minutesAgo` sets its last activity. */
export function bRow(n, { minutesAgo = 10, now = Date.now(), cwd = '/work/test-mac-b/app', ...extra } = {}) {
  const sessionId = bSession(n);
  const at = new Date(now - minutesAgo * 60_000).toISOString();
  return {
    id: `claude:${sessionId}`,
    projectId: null,
    title: `Chat ${n} on B`,
    createdAt: at,
    updatedAt: at,
    branch: 'main',
    worktreePath: cwd,
    model: 'claude-test-model',
    parentThreadId: null,
    rootThreadId: `claude:${sessionId}`,
    relationship: null,
    forkedFromThreadId: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    pinnedAt: null,
    lastVisitedAt: null,
    pullRequests: [],
    runStatus: 'completed',
    runRequestedAt: at,
    runStartedAt: at,
    runCompletedAt: at,
    runFailureClass: null,
    liveRunStatus: null,
    liveRunRequestedAt: null,
    oldestQueuedAt: null,
    runCount: 1,
    pendingInputCount: 0,
    pendingApprovalCount: 0,
    pendingQuestion: null,
    itemCount: 0,
    lastItemAt: at,
    pendingBackgroundCount: 0,
    subagentTotal: 0,
    subagentLive: 0,
    lastUserText: 'please fix the menu',
    lastUserAt: at,
    lastAssistantText: 'Fixed the menu.',
    lastAssistantTail: 'Fixed the menu.',
    lastAssistantAt: at,
    lastActivityAt: at,
    claude: { sessionId, cwd, entrypoint: 'cli', resume: `cd '${cwd}' && claude --resume ${sessionId}`, inApp: false },
    ...extra,
  };
}

/** One chat's contents as the other Mac sends them (claudecode.mjs's detail shape). */
export function bDetail(n, { items = 3, text = 'hello' } = {}) {
  const at = new Date(Date.now() - 60_000).toISOString();
  return {
    pendingQuestions: [],
    timeline: Array.from({ length: items }, (_, i) => ({ ordinal: 1000 + i * 100, kind: i % 2 ? 'assistant' : 'user', text: `${text} ${n}.${i}`, at })),
    runs: null,
    tokens: { input: 10, output: 20 },
    lastWords: { user: { text: `${text} ${n}`, at, cut: false }, agent: { text: `answer ${n}`, at, cut: false } },
    subagents: [],
    partial: false,
  };
}
