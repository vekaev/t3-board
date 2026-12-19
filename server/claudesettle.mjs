// Settle and Unsettle for Claude Code chats, kept in the board's own data (board.json → `claudeSettle`).
// The board never writes Claude Code's files or the Claude app's, so the mark lives here, keyed by the
// thread id (`claude:<sessionId>`). Pure: the server applies a mark to a chat's raw row before it is
// derived, writes a new mark when the owner settles or unsettles, and tidies marks once a minute.
// See "Settle and Unsettle" under "Claude Code sessions" in docs/ARCHITECTURE.md.
//
// A mark is { state: 'settled' | 'open', at, lastActivityAt, archived, archivedAt, goneAt }:
//   at             when the owner pressed Settle / Unsettle (this Mac's clock)
//   lastActivityAt the chat's own last activity then (the chat's clock, so another Mac's clock never matters)
//   archived       whether the Claude app had it archived then
//   archivedAt     when the Claude app archived it, as the app said then (its own clock; null when not archived or unknown)
//   goneAt         when the board first saw the chat missing (null while it is listed)

import { rules } from './claudecode.mjs';

const { SETTLE_AFTER_MS } = rules;
// A mark whose chat has not been listed for this long goes.
export const MARK_GONE_MS = 30 * 86_400_000;

const toMs = (iso) => {
  const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? ms : null;
};

/** A row is settled by itself (archived in the Claude app, or idle past the threshold). */
const settledByItself = (raw) => raw.settledOverride === 'settled';

/**
 * Archived in the Claude app after the unsettle. With the app's archive time on both sides, a newer one says so
 * (the chat's own clock compared with itself), so an unarchive and a new archive between two looks still count and
 * a look that briefly lost the flag changes nothing. Without it, archived now and not then (the tidying clears
 * `archived` once the chat is seen unarchived).
 */
function archivedSince(raw, mark) {
  if (raw.archived !== true) return false;
  if (mark.archived !== true) return true;
  const now = toMs(raw.archivedAt);
  const then = toMs(mark.archivedAt);
  return now !== null && then !== null && now > then;
}

/**
 * A chat's raw row with the board's mark applied (the rule, in order):
 * - Settled on the board: settled (settledAt = when it was pressed) until the chat has activity newer than it
 *   had then; after that it is what it is by itself again.
 * - Unsettled on the board (only written when it was settled by itself): open, unless it was archived in the
 *   Claude app after the unsettle (archived now, and not when unsettled), or it has been quiet for the threshold
 *   (30 days) counted from the later of its last activity and the unsettle.
 * Adds `boardSettle`: 'settled' or 'open' while the mark decides, else null.
 */
export function applySettleMark(raw, mark, now) {
  const plain = { ...raw, boardSettle: null };
  if (!mark) return plain;
  const activity = toMs(raw.lastActivityAt);
  if (mark.state === 'settled') {
    const seen = toMs(mark.lastActivityAt);
    if (activity !== null && (seen === null || activity > seen)) return plain;
    return { ...plain, settledOverride: 'settled', settledAt: mark.at, boardSettle: 'settled' };
  }
  if (mark.state !== 'open' || !settledByItself(raw)) return plain;
  if (archivedSince(raw, mark)) return plain;
  const since = Math.max(activity ?? 0, toMs(mark.at) ?? 0);
  if (now - since > SETTLE_AFTER_MS) return { ...plain, settledAt: new Date(since + SETTLE_AFTER_MS).toISOString() };
  return { ...plain, settledOverride: null, settledAt: null, boardSettle: 'open' };
}

/**
 * What pressing Settle or Unsettle writes, given the chat as it is by itself (`natural`: settled by itself,
 * `lastActivityAt`, `archived`, `archivedAt`): a new mark, or null (no mark needed: the chat is already that by itself).
 */
export function settleMarkFor(action, { natural, lastActivityAt, archived, archivedAt }, nowIso) {
  const mark = (state) => ({ state, at: nowIso, lastActivityAt: lastActivityAt ?? null, archived: archived === true, archivedAt: archived === true ? archivedAt ?? null : null, goneAt: null });
  if (action === 'settle') return natural ? null : mark('settled');
  if (action === 'unsettle') return natural ? mark('open') : null;
  throw new Error('action must be settle or unsettle');
}

/**
 * Once a minute: the changes to the marks, `{ [id]: mark | null }` (null drops it), given what is listed now
 * (`infoById`: id -> { natural, lastActivityAt, archived, archivedAt, inApp }). A chat not listed gets `goneAt` and
 * its mark goes 30 days later; one listed again loses `goneAt`. A settled mark the chat has moved past goes. An
 * unsettled mark with no archive time, of a chat whose Claude app record was read and says it is not archived,
 * forgets it was, so archiving it again settles it (with the time, `archivedSince` needs no tidying: a record read
 * mid-write or a failed folder listing must not make the next good read settle it).
 */
export function tidySettleMarks(marks, infoById, now) {
  const changes = {};
  for (const [id, mark] of Object.entries(marks ?? {})) {
    const info = infoById.get(id);
    if (!info) {
      const gone = toMs(mark.goneAt);
      if (gone === null) changes[id] = { ...mark, goneAt: new Date(now).toISOString() };
      else if (now - gone > MARK_GONE_MS) changes[id] = null;
      continue;
    }
    let next = mark.goneAt ? { ...mark, goneAt: null } : mark;
    if (mark.state === 'settled') {
      const activity = toMs(info.lastActivityAt);
      const seen = toMs(mark.lastActivityAt);
      if (activity !== null && (seen === null || activity > seen)) next = null;
    } else if (mark.archived && !mark.archivedAt && info.inApp === true && info.archived !== true) {
      next = { ...next, archived: false };
    }
    if (next !== mark) changes[id] = next;
  }
  return changes;
}
