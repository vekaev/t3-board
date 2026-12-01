// Priority of a session: how important it is, whether it is urgent, and its deadline. Pure.
//
// The owner sets three things, all optional:
//   importance  0 (not important), 1, 2 or 3
//   urgent      a mark
//   dueAt       the deadline
// "Urgent" is the mark, or a deadline that is close (within two days) or already passed.
// Important or not, urgent or not: that gives the four boxes.

import { toMs } from './time.js';

export const IMPORTANCE = [
  { level: 0, label: 'Not important', mark: '–' },
  { level: 1, label: 'Important', mark: '!' },
  { level: 2, label: 'Very important', mark: '!!' },
  { level: 3, label: 'Most important', mark: '!!!' },
];

/** A deadline this close (or passed) makes a session urgent by itself. */
export const URGENT_WINDOW_MS = 48 * 3600000;

export const QUADRANTS = [
  { id: 'do', label: 'Do now', hint: 'Important and urgent', important: true, urgent: true },
  { id: 'plan', label: 'Plan', hint: 'Important, not urgent', important: true, urgent: false },
  { id: 'quick', label: 'Quick or hand off', hint: 'Urgent, not important', important: false, urgent: true },
  { id: 'later', label: 'Later', hint: 'Not important, not urgent', important: false, urgent: false },
];

export function cleanImportance(value) {
  return value === 1 || value === 2 || value === 3 ? value : 0;
}

/**
 * Everything about one session's priority, from its board entry:
 * `{ importance, marked, dueAt (ms or null), urgent, urgentBy ('mark' | 'deadline' | null), overdue, quadrant, any }`.
 */
export function priorityOf(entry, now = Date.now()) {
  const importance = cleanImportance(entry?.importance);
  const marked = entry?.urgent === true;
  const dueAt = toMs(entry?.dueAt);
  const ref = toMs(now) ?? Date.now();
  const close = dueAt != null && dueAt - ref <= URGENT_WINDOW_MS;
  const urgent = marked || close;
  const quadrant = importance > 0 ? (urgent ? 'do' : 'plan') : (urgent ? 'quick' : 'later');
  return {
    importance, marked, dueAt, urgent,
    urgentBy: marked ? 'mark' : close ? 'deadline' : null,
    overdue: dueAt != null && dueAt <= ref,
    quadrant,
    any: importance > 0 || marked || dueAt != null,
  };
}

const QUADRANT_RANK = { do: 0, plan: 1, quick: 2, later: 3 };

/**
 * A number to sort by, smallest = do first: the box, then the importance, then the nearer deadline.
 * null for a session with nothing set (those go last whichever way the sort runs).
 */
export function priorityKey(priority) {
  if (!priority?.any) return null;
  // A deadline as a fraction below 1: 0 for year 2000, close to 1 for year 2200.
  const span = Date.UTC(2200, 0, 1) - Date.UTC(2000, 0, 1);
  const when = priority.dueAt == null ? 0.999999 : Math.min(0.999, Math.max(0, (priority.dueAt - Date.UTC(2000, 0, 1)) / span));
  return QUADRANT_RANK[priority.quadrant] * 10 + (3 - priority.importance) + when;
}

const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** A deadline in a few words: "due today", "due tomorrow", "due Fri", "due 12 Dec", "overdue 2d". */
export function dueLabel(dueAt, now = Date.now()) {
  const at = toMs(dueAt);
  const ref = toMs(now);
  if (at == null || ref == null) return '';
  if (at <= ref) {
    const hours = Math.floor((ref - at) / 3600000);
    return hours < 1 ? 'overdue' : hours < 24 ? `overdue ${hours}h` : `overdue ${Math.floor(hours / 24)}d`;
  }
  const days = Math.round((dayStart(at) - dayStart(ref)) / 86400000);
  if (days === 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  const date = new Date(at);
  if (days < 7) return `due ${date.toLocaleDateString(undefined, { weekday: 'short' })}`;
  return `due ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}

/** Deadlines offered with one click; all at 18:00, the end of a working day. */
export function deadlinePresets(now = Date.now()) {
  const ref = toMs(now) ?? Date.now();
  const at = (addDays) => { const d = new Date(ref); d.setDate(d.getDate() + addDays); d.setHours(18, 0, 0, 0); return d.getTime(); };
  const here = new Date(ref);
  const presets = [];
  if (here.getHours() < 17) presets.push({ id: 'today', label: 'Today', at: at(0) });
  presets.push({ id: 'tomorrow', label: 'Tomorrow', at: at(1) });
  const untilFriday = (5 - here.getDay() + 7) % 7;
  if (untilFriday > 1) presets.push({ id: 'friday', label: 'Friday', at: at(untilFriday) });
  presets.push({ id: 'week', label: 'In a week', at: at(7) });
  presets.push({ id: 'month', label: 'In a month', at: at(30) });
  return presets;
}

/**
 * What a card dropped on a box needs changed: `{ importance?, urgent? }`, or null when it already fits.
 * A session that is urgent only because of its deadline cannot be made "not urgent" by a drop;
 * `stuck: true` says so.
 */
export function quadrantPatch(entry, quadrantId, now = Date.now()) {
  const target = QUADRANTS.find((item) => item.id === quadrantId);
  if (!target) return null;
  const current = priorityOf(entry, now);
  const patch = {};
  if (target.important && current.importance === 0) patch.importance = 1;
  if (!target.important && current.importance > 0) patch.importance = 0;
  if (target.urgent && !current.urgent) patch.urgent = true;
  if (!target.urgent && current.marked) patch.urgent = false;
  const stuck = priorityOf({ ...entry, ...patch }, now).quadrant !== target.id;
  return Object.keys(patch).length > 0 || stuck ? { patch, stuck } : null;
}
