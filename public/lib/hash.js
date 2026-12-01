// View state in the URL hash, so a state can be linked, reloaded and screenshotted:
//   #view=folder:f_ab12&mode=board&group=stages&thread=<id>&sort=title&dir=desc&settled=1&q=text
// Pure: takes and returns strings.

const MODES = ['list', 'board'];
const GROUPS = ['status', 'stages', 'folder', 'project', 'machine', 'priority'];
const SORTS = ['activity', 'status', 'title', 'created', 'project', 'machine', 'folder', 'reminder', 'priority', 'deadline'];
const DIRS = ['asc', 'desc'];
const LIST_GROUPS = ['machine', 'project', 'folder', 'status', 'priority', 'none'];
const VIEW_TYPES = ['smart', 'folder', 'project', 'machine'];

export const HASH_DEFAULTS = Object.freeze({
  view: Object.freeze({ type: 'smart', id: 'open' }),
  mode: 'list',
  groupBy: 'status',
  sort: 'activity',
  sortDir: null,
  listGroup: 'machine',
  showSettled: false,
  threadId: null,
  query: '',
});

function parseView(text) {
  if (!text) return null;
  const cut = text.indexOf(':');
  const type = cut === -1 ? 'smart' : text.slice(0, cut);
  const id = cut === -1 ? text : text.slice(cut + 1);
  return VIEW_TYPES.includes(type) && id ? { type, id } : null;
}

/**
 * The place the owner is at, for Back and Forward: the view, and list or board.
 * Moving to another place is a step in the history; a new sort, a search or another
 * selected session is not (it changes the place you are at, in the same step).
 */
export function placeKey(ui) {
  const view = ui?.view ?? HASH_DEFAULTS.view;
  return `${view.type ?? 'smart'}:${view.id ?? 'open'}|${MODES.includes(ui?.mode) ? ui.mode : HASH_DEFAULTS.mode}`;
}

/** Only the keys present (and valid) in the hash are returned. */
export function parseHash(hash) {
  const params = new URLSearchParams(String(hash ?? '').replace(/^#/, ''));
  const out = {};
  const view = parseView(params.get('view'));
  if (view) out.view = view;
  if (MODES.includes(params.get('mode'))) out.mode = params.get('mode');
  if (GROUPS.includes(params.get('group'))) out.groupBy = params.get('group');
  if (SORTS.includes(params.get('sort'))) out.sort = params.get('sort');
  if (DIRS.includes(params.get('dir'))) out.sortDir = params.get('dir');
  if (LIST_GROUPS.includes(params.get('by'))) out.listGroup = params.get('by');
  if (params.has('settled')) out.showSettled = params.get('settled') === '1';
  if (params.has('thread')) out.threadId = params.get('thread') || null;
  if (params.has('q')) out.query = params.get('q');
  return out;
}

/** The hash for a state; defaults are left out so the plain page has an empty hash. */
export function buildHash(state) {
  const s = { ...HASH_DEFAULTS, ...state };
  const params = new URLSearchParams();
  const view = s.view ?? HASH_DEFAULTS.view;
  if (view.type !== 'smart' || view.id !== 'open') {
    params.set('view', view.type === 'smart' ? view.id : `${view.type}:${view.id}`);
  }
  if (s.mode !== HASH_DEFAULTS.mode) params.set('mode', s.mode);
  if (s.groupBy !== HASH_DEFAULTS.groupBy) params.set('group', s.groupBy);
  if (s.sort !== HASH_DEFAULTS.sort) params.set('sort', s.sort);
  if (DIRS.includes(s.sortDir)) params.set('dir', s.sortDir);
  if (LIST_GROUPS.includes(s.listGroup) && s.listGroup !== HASH_DEFAULTS.listGroup) params.set('by', s.listGroup);
  if (s.showSettled) params.set('settled', '1');
  if (s.query) params.set('q', s.query);
  if (s.threadId) params.set('thread', s.threadId);
  const text = params.toString();
  return text ? `#${text}` : '';
}
