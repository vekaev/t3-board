// The phone layout: when the page is a phone, and the small pure rules it needs (see "Phone layout" in
// docs/ARCHITECTURE.md). Pure: no DOM here, so the tests can run it in Node.

/**
 * A touch screen with no hover that is at most 640 px wide (a phone upright) or at most 500 px tall (a phone
 * on its side). An iPad and every window with a mouse or trackpad, at any size, keep the desktop page.
 * `public/theme.js` holds a copy of this string (it runs before the first paint, as a classic script); a test
 * checks the two are the same.
 */
export const PHONE_QUERY =
  '(hover: none) and (pointer: coarse) and (max-width: 640px), ' +
  '(hover: none) and (pointer: coarse) and (max-height: 500px)';

/** `?phone=1` forces the phone layout, `?phone=0` the desktop one; anything else: null (the query decides). */
export function phoneFromSearch(search) {
  const value = new URLSearchParams(search ?? '').get('phone');
  return value === '1' ? true : value === '0' ? false : null;
}

export function isPhone(matchMedia, search) {
  const forced = phoneFromSearch(search);
  if (forced !== null) return forced;
  try { return Boolean(matchMedia(PHONE_QUERY).matches); } catch { return false; }
}

/** 'ios' | 'ios-installed' | 'android' | null: which phone words Settings uses. */
export function phoneKind({ ua = '', maxTouchPoints = 0, standalone = false } = {}) {
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);
  if (ios) return standalone ? 'ios-installed' : 'ios';
  return /Android/.test(ua) ? 'android' : null;
}

export const TABS = [
  { id: 'today', label: 'Today', icon: 'layers' },
  { id: 'open', label: 'Open', icon: 'list' },
  { id: 'needs-me', label: 'Needs me', icon: 'user' },
  { id: 'more', label: 'More', icon: 'more' },
];

/** Which tab is lit for a view: Today, Open and Needs me light their own; every other view lights More. */
export function tabFor(view) {
  if (view?.type === 'smart' && ['today', 'open', 'needs-me'].includes(view.id)) return view.id;
  return 'more';
}

/** Whether the View button gets its dot: anything set away from the plain list. */
export function viewTweaked(ui = {}) {
  return Boolean(
    (ui.projectIds?.length ?? 0) > 0
    || (ui.listGroup ?? 'machine') !== 'machine'
    || (ui.sort ?? 'activity') !== 'activity'
    || ui.sortDir
    || ui.showSettled
    || ui.mode === 'board',
  );
}

// Sheets with a submit button of their own (Save, Send, Start): their header button closes without keeping
// what was typed, so it says Cancel there, not Done.
const SHEET_CANCELS = new Set(['rename', 'task-rename', 'send', 'start', 'bug']);

/** The word on a sheet's header button: "Cancel" where the sheet has its own submit button, else "Done". */
export function sheetCloseWord(kind) {
  return SHEET_CANCELS.has(kind) ? 'Cancel' : 'Done';
}

const SHEET_TITLES = {
  folders: 'Tags', stages: 'Set stage', priority: 'Priority and deadline', remind: 'Remind me', rename: 'Rename',
  'task-rename': 'Rename', send: 'Send to the agent', start: 'Start a session', bug: 'Report a bug', settings: 'Settings',
  status: 'Board status', 'view-options': 'View', 'phone-options': 'View', 'project-filter': 'Projects', previews: 'Previews',
  'more-links': 'Links', notes: 'Notes', pr: 'Pull request', look: 'Colour and emoji', nest: 'Move under',
  tie: 'Tie to a session', tags: 'Tags', 'select-more': 'Selected sessions', 'tag-into': 'Move into', help: 'Keyboard shortcuts',
  'stage-menu': 'Column',
};

/**
 * The title of a bottom sheet. The session menu takes the session's title, the tag menu the tag's name,
 * the task menu the task's words; the rest have fixed names. `ctx` gives `threadTitle(id)`, `tagName(id)`
 * and `stageName(id)` (each may answer nothing).
 */
export function sheetTitle(spec, ctx = {}) {
  const kind = spec?.kind;
  if (kind === 'thread-menu') return ctx.threadTitle?.(spec.id) || 'Session';
  if (kind === 'folder-menu') return ctx.tagName?.(spec.id) || 'Tag';
  if (kind === 'task-menu') return spec.title || 'Task';
  if (kind === 'stage-menu') return ctx.stageName?.(spec.id) || SHEET_TITLES[kind];
  return SHEET_TITLES[kind] ?? '';
}

/**
 * Where a one-step move puts an item in an ordered list, as the id it goes before (the way every "before"
 * move in the board is written): up = before the one above, down = before the one after the one below
 * (null = the end). undefined when it cannot move that way (at its end, or not in the list).
 */
export function stepBefore(ids, id, step) {
  const at = (ids ?? []).indexOf(id);
  if (at === -1) return undefined;
  if (step < 0) return at > 0 ? ids[at - 1] : undefined;
  return at < ids.length - 1 ? (ids[at + 2] ?? null) : undefined;
}

/** A tag's neighbours at its own level (for Move up / Move down in its menu). */
export function tagNeighbours(tree, id) {
  const node = tree?.byId?.get(id);
  if (!node) return { prev: null, next: null };
  const siblings = node.parentId == null ? tree.roots : tree.byId.get(node.parentId)?.children ?? [];
  const at = siblings.findIndex((other) => other.id === id);
  return { prev: siblings[at - 1]?.id ?? null, next: siblings[at + 1]?.id ?? null };
}

/** The open tasks a task can go under: not itself and nothing in its own subtree (rows carry `above`). */
export function nestTargets(rows, id) {
  return (rows ?? []).filter((row) => row.open !== false && row.item.id !== id && !(row.above ?? []).includes(id));
}

/**
 * The history place key on a phone: the session page is a place of its own, so opening it is a step
 * (Back closes it). `base` is `placeKey(ui)`. The page of another session is another place, so going from a
 * session to a related one (a fork, its parent) is a step too, and Back returns to the first one.
 */
export function phonePlaceKey(base, pageOpen, selectedId = null) {
  if (!pageOpen) return base;
  return selectedId ? `${base}|panel:${selectedId}` : `${base}|panel`;
}

/**
 * The session in the address. On a phone only while its page is on screen (`ui.panelOpen` is kept per
 * browser and would otherwise put it on list steps, so Back would reopen the page); elsewhere while the
 * panel is open, as before.
 */
export function hashThread({ phone = false, pageOpen = false, panelOpen = false, selectedId = null } = {}) {
  if (phone) return pageOpen ? selectedId ?? null : null;
  return panelOpen ? selectedId ?? null : null;
}

/**
 * How an address change goes into the history: 'push' for a new place, 'replace' for anything else.
 * Closing the session page (the panel step going away, same place below it) never adds a step.
 */
export function historyStep(lastPlace, place) {
  if (lastPlace === null || lastPlace === undefined || lastPlace === place) return 'replace';
  if (String(lastPlace).startsWith(`${place}|panel`)) return 'replace';
  return 'push';
}
