// The error toast when T3 Code refuses to settle, unsettle, pin or rename: its own reason when it
// gave one, with the thread id swapped for "This session" so the sentence reads plainly.

export function refusalText(action, failed, reasons = {}) {
  const ids = Array.isArray(failed) ? failed : [];
  const head = `T3 Code did not ${action} ${ids.length === 1 ? 'this session' : `${ids.length} sessions`}`;
  const why = [...new Set(ids.map((id) => reasons?.[id]).filter((text) => typeof text === 'string' && text.trim())
    .map((text) => text.trim().replace(/^Thread \S+ is\b/, 'It is').replace(/^Thread \S+ /, 'It ')))];
  if (why.length === 0) return head;
  return `${head}. ${why.length === 1 ? why[0] : why.slice(0, 2).join(' ')}`;
}
