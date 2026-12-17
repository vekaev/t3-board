// New titles from T3 Code, by themselves. A session's first title is often poor; after its 3rd run T3 Code
// knows enough to write a better one. The board asks it once (\`thread.metadata.update\` with
// \`regenerateTitle\`, through t3actions.mjs) when:
//   - the title was never set by hand (T3 Code's own \`titleRenamed\`),
//   - T3 Code never wrote one before and is not writing one now,
//   - the 3rd run ended after the rule was switched on (older sessions wait for the catch-up button),
//   - the board did not ask already (\`board.autoTitle.done\`).
// Sessions on other computers are left alone (read-only there).

const PER_PASS = 5;
const CATCH_UP_MAX = 50;

/** Pure: which sessions may get a new title. `info` rows from t3db.titleInfo(); `threads` the board's list. */
export function titleCandidates(info, threads, settings, { catchUp = false } = {}) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const done = settings?.done ?? {};
  const since = Date.parse(settings?.since ?? '');
  return info.filter((row) => {
    const thread = byId.get(row.id);
    if (!thread || thread.machine?.local === false || thread.source === 'claude') return false;
    if (row.renamed || row.regeneratedAt || row.regenerating || done[row.id]) return false;
    if (catchUp) return (row.runs ?? 0) >= 3 && thread.lane !== 'done' && thread.section !== 'settled';
    const third = Date.parse(row.thirdRunAt ?? '');
    return Number.isFinite(third) && Number.isFinite(since) && third >= since;
  }).map((row) => row.id);
}

export function createAutoTitler({ t3, store, actions, threads, clock = Date.now, log = () => {} }) {
  let running = false;

  function settings() {
    // Off until switched on in Settings: it renames sessions in T3 Code, so nobody gets it without asking.
    return store.board().autoTitle ?? { enabled: false, since: null, done: {} };
  }

  async function ask(ids) {
    if (ids.length === 0) return { done: [], failed: [] };
    if (!actions.status().ok) return { done: [], failed: [] };
    const result = await actions.organize(ids, 'retitle');
    if (result.done.length) store.markAutoTitled(result.done);
    return result;
  }

  // Once a minute: the sessions whose 3rd run ended since the rule was switched on.
  async function tick() {
    if (running) return;
    running = true;
    try {
      let now = settings();
      if (now.enabled === false) return;
      if (!now.since) now = store.setAutoTitle({ enabled: true }).autoTitle;
      const ids = titleCandidates(t3.titleInfo(), threads(), now).slice(0, PER_PASS);
      if (ids.length) {
        const result = await ask(ids);
        log(`asked T3 Code for ${result.done.length} new title(s)`);
      }
    } catch (error) {
      log(`new titles failed: ${error.message}`);
    } finally {
      running = false;
    }
  }

  /** How many open sessions the catch-up button would retitle. */
  function waiting() {
    try {
      return titleCandidates(t3.titleInfo(), threads(), settings(), { catchUp: true }).length;
    } catch {
      return 0;
    }
  }

  async function catchUp() {
    const ids = titleCandidates(t3.titleInfo(), threads(), settings(), { catchUp: true }).slice(0, CATCH_UP_MAX);
    const result = await ask(ids);
    return { asked: ids.length, done: result.done.length, failed: result.failed.length, left: waiting() };
  }

  return { tick, waiting, catchUp, settings };
}
