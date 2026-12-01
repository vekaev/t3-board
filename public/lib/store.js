// A tiny observable store: one state object, shallow-merged patches, listeners.

export function createStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    get: () => state,
    set(patch) {
      const next = typeof patch === 'function' ? patch(state) : patch;
      if (!next || next === state) return;
      state = { ...state, ...next };
      for (const listener of [...listeners]) listener(state);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Reconnect delays: 1 s, 2 s, 4 s ... capped at 15 s. */
export function backoffMs(attempt, { base = 1000, max = 15000 } = {}) {
  return Math.min(max, base * 2 ** Math.max(0, attempt));
}

/**
 * Merges a freshly loaded timeline page with what is already shown: items are
 * keyed by ordinal, the fresh copy wins, order is oldest first.
 */
export function mergeTimeline(current, incoming) {
  const byOrdinal = new Map();
  for (const item of current ?? []) byOrdinal.set(item.ordinal, item);
  for (const item of incoming ?? []) byOrdinal.set(item.ordinal, item);
  return [...byOrdinal.values()].sort((a, b) => a.ordinal - b.ordinal);
}

/** "Bash ×4 · Edit ×2" from `{ Bash: 4, Edit: 2 }`. */
export function toolSummary(tools) {
  const entries = Object.entries(tools ?? {}).filter(([, count]) => Number(count) > 0);
  if (entries.length === 0) return 'Tools';
  return entries
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(' · ');
}
