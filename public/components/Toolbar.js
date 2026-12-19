import { html } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { GROUPINGS, LIST_GROUPS, SMART_VIEWS, SORTS, isSettled, settleState, settleWhere, settledToggleApplies, sortDirection, sortDirectionLabel } from '../lib/threads.js';
import { folderPath } from '../lib/folders.js';
import { agoLabel, timeLabel } from '../lib/time.js';
import { boardStatus, notSetUp } from '../lib/status.js';
import { CopyForAgent } from './bits.js';

export function viewTitle(view, ctx) {
  if (view.type === 'folder') return ctx.tree.byId.get(view.id)?.folder.name ?? 'Tag';
  if (view.type === 'project') return ctx.projectsById.get(view.id)?.title ?? 'Project';
  if (view.type === 'machine') return ctx.threads.find((thread) => (thread.machine?.id ?? 'local') === view.id)?.machine?.name ?? 'Computer';
  return SMART_VIEWS.find((item) => item.id === view.id)?.label ?? 'Open';
}

function Crumbs() {
  const { s, d, a } = useApp();
  const { view } = s.ui;
  if (view.type === 'smart') return null;
  const parents = view.type === 'folder' ? folderPath(view.id, d.ctx.tree).slice(0, -1) : [];
  return html`
    <nav class="crumbs" aria-label="Breadcrumb">
      <span>${view.type === 'folder' ? 'Tags' : view.type === 'machine' ? 'Computers' : 'Projects'}</span>
      ${parents.map((folder) => html`
        <${Icon} name="chevron" size=${10} />
        <button class="crumb" onClick=${() => a.setView({ type: 'folder', id: folder.id })}>${folder.name}</button>`)}
      <${Icon} name="chevron" size=${10} />
    </nav>`;
}

// One mark for everything the board reads. Resting the pointer on it lists each source (see lib/status.js).
function StatusMark() {
  const { s, a } = useApp();
  const status = boardStatus(s, s.now);
  const key = 'board-status';
  return html`
    <button class=${cx('status-mark', `is-${status.level}`)} aria-haspopup="dialog"
      aria-label=${`${status.word}${status.issues ? `, ${status.issues} ${status.issues === 1 ? 'problem' : 'problems'}` : ''}. Show every source.`}
      onMouseEnter=${(event) => a.hoverOpen({ kind: 'status', anchor: below(event.currentTarget), key })}
      onMouseLeave=${() => a.hoverLeave(key)}
      onFocus=${(event) => a.hoverOpen({ kind: 'status', anchor: below(event.currentTarget), key })}
      onBlur=${() => a.hoverLeave(key)}
      onClick=${(event) => a.openPopover({ kind: 'status', anchor: below(event.currentTarget), key })}>
      <span class="status-dot" aria-hidden="true"></span>
      <span class="status-word">${status.word}</span>
      ${status.issues > 0 && html`<span class="status-issues">${status.issues} ${status.issues === 1 ? 'problem' : 'problems'}</span>`}
    </button>`;
}

export function Header() {
  const { s, d, a } = useApp();
  const count = d.list.length;
  return html`
    <header class="main-head">
      <div class="heading">
        <${Crumbs} />
        <h1 title=${viewTitle(s.ui.view, d.ctx)}>${viewTitle(s.ui.view, d.ctx)}</h1>
        <span class="heading-count">${s.ui.view.type === 'smart' && s.ui.view.id === 'today' ? `${d.today.openCount} to do` : `${count} ${count === 1 ? 'session' : 'sessions'}`}</span>
      </div>
      <div class="head-actions">
        <${StatusMark} />
        <button class="btn" disabled=${s.refreshing} title="Fetch Linear and GitHub again now" onClick=${() => a.refresh()}>
          <${Icon} name="refresh" class=${s.refreshing ? 'spin' : ''} />Refresh
        </button>
      </div>
    </header>`;
}

const ROLE_WORDS = { title: 'Title', user: 'You', assistant: 'Agent' };

export function SearchResults() {
  const { s, a } = useApp();
  const search = s.search;
  if (!search) return null;
  const pick = (hit) => { a.closeSearch(); a.reveal(hit.threadId); };
  return html`
    <div class="search-results" role="listbox" aria-label="Search results">
      <div class="search-results-head">
        <span>${search.loading ? 'Searching messages…' : `${search.hits.length} ${search.hits.length === 1 ? 'hit' : 'hits'} for “${search.q}”`}</span>
        <button class="icon-btn" title="Close results" aria-label="Close results" onClick=${() => a.closeSearch()}><${Icon} name="close" size=${12} /></button>
      </div>
      ${search.error && html`<p class="search-empty is-error">Search failed: ${search.error}</p>`}
      ${!search.loading && !search.error && search.hits.length === 0 && html`
        <p class="search-empty">Nothing found. Message search needs words of 3 or more letters.</p>`}
      ${search.hits.map((hit, index) => html`
        <button key=${`${hit.threadId}-${index}`} class="search-hit" role="option" onClick=${() => pick(hit)}>
          <span class="search-hit-top">
            <span class=${cx('role-tag', `role-${hit.role}`)}>${ROLE_WORDS[hit.role] ?? hit.role}</span>
            <span class="search-hit-title">${hit.title}</span>
            <span class="time">${timeLabel(hit.at, s.now)}</span>
          </span>
          ${hit.role !== 'title' && html`<span class="search-hit-snippet">${hit.snippet}</span>`}
        </button>`)}
    </div>`;
}

function SearchBox() {
  const { s, a } = useApp();
  const onKeyDown = (event) => {
    if (event.key === 'Enter') { event.preventDefault(); a.runSearch(); }
    if (event.key === 'Escape' && s.query && !s.search) { event.stopPropagation(); a.setQuery(''); }
  };
  return html`
    <div class="search">
      <${Icon} name="search" class="search-icon" />
      <input id="search-input" type="search" autocomplete="off" spellcheck=${false} value=${s.query}
        placeholder="Filter by title, project, ticket…" aria-label="Filter sessions; Enter also searches message text"
        title="Filters as you type. Enter also searches inside messages."
        onInput=${(event) => a.setQuery(event.currentTarget.value)} onKeyDown=${onKeyDown} />
      ${s.query
        ? html`<button class="icon-btn search-clear" title="Clear" aria-label="Clear the filter" onClick=${() => { a.setQuery(''); a.closeSearch(); }}><${Icon} name="close" size=${12} /></button>`
        : html`<kbd class="search-key">/</kbd>`}
      <${SearchResults} />
    </div>`;
}

function Segmented({ label, options, value, onChange }) {
  return html`
    <div class="seg" role="group" aria-label=${label}>
      ${options.map((option) => html`
        <button key=${option.id} class=${cx('seg-btn', value === option.id && 'is-on')} aria-pressed=${value === option.id}
          title=${option.title} onClick=${() => onChange(option.id)}>
          ${option.icon && html`<${Icon} name=${option.icon} />`}${option.label}
        </button>`)}
    </div>`;
}

const MODES = [
  { id: 'list', label: 'List', icon: 'list', title: 'List (g then l)' },
  { id: 'board', label: 'Board', icon: 'board', title: 'Board (g then b)' },
];

export function Toolbar() {
  const { s, d, a } = useApp();
  const { mode, groupBy } = s.ui;
  const sort = d.sort;
  const chosen = s.ui.projectIds;
  const groupLabel = mode === 'board'
    ? GROUPINGS.find((item) => item.id === groupBy)?.label
    : LIST_GROUPS.find((item) => item.id === d.listGroup)?.label;
  const sortLabel = SORTS.find((item) => item.id === sort)?.label;
  const arrow = sortDirection(sort, s.ui.sortDir) === 'asc' ? '↑' : '↓';
  const projectLabel = chosen.length === 0 ? 'All projects'
    : chosen.length === 1 ? (d.ctx.projectsById.get(chosen[0])?.title ?? '1 project') : `${chosen.length} projects`;
  const settledOn = d.showSettled && settledToggleApplies(s.ui.view);
  return html`
    <div class="toolbar toolbar-slim">
      <${SearchBox} />
      ${s.ui.view.type !== 'project' && html`
        <button class=${cx('btn btn-small tool-btn', chosen.length > 0 && 'is-on')} aria-haspopup="dialog" title="Show only some projects"
          onClick=${(event) => a.openPopover({ kind: 'project-filter', anchor: below(event.currentTarget), key: 'project-filter' })}>
          <${Icon} name="folder" size=${13} /><span>${projectLabel}</span><${Icon} name="chevron-down" size=${11} />
        </button>`}
      <div class="seg seg-icons" role="group" aria-label="Layout">
        ${MODES.map((option) => html`
          <button key=${option.id} class=${cx('seg-btn', mode === option.id && 'is-on')} aria-pressed=${mode === option.id}
            title=${option.title} aria-label=${option.label} onClick=${() => a.setMode(option.id)}><${Icon} name=${option.icon} /></button>`)}
      </div>
      <button class="btn btn-small tool-btn" aria-haspopup="dialog" title="Group, sort and settled sessions"
        onClick=${(event) => a.openPopover({ kind: 'view-options', anchor: below(event.currentTarget), key: 'view-options' })}>
        <${Icon} name="layers" size=${13} /><span>${groupLabel}${mode === 'list' ? ` · ${sortLabel} ${arrow}` : ''}${settledOn ? ' · settled' : ''}</span><${Icon} name="chevron-down" size=${11} />
      </button>
    </div>`;
}

/** Group, sort, direction and the Settled switch: what the View button in the toolbar opens. */
export function ViewOptions() {
  const { s, d, a } = useApp();
  const { mode, groupBy, sortDir, view } = s.ui;
  const sort = d.sort;
  const dirLabel = sortDirectionLabel(sort, sortDir);
  const settledApplies = settledToggleApplies(view);
  const settledOn = d.showSettled && settledApplies;
  const settledTitle = !settledApplies
    ? 'This view already decides whether settled sessions show'
    : d.settledForced ? 'The Done column always shows settled sessions' : 'Also show settled sessions';
  return html`
    <div class="view-options" role="dialog" aria-label="View options">
      <div class="look-title">${mode === 'board' ? 'Columns by' : 'Sections by'}</div>
      <div class="view-choices">
        ${(mode === 'board' ? GROUPINGS : LIST_GROUPS).map((option) => {
          const on = mode === 'board' ? groupBy === option.id : d.listGroup === option.id;
          return html`<button key=${option.id} class=${cx('choice', on && 'is-on')} aria-pressed=${on}
            onClick=${() => (mode === 'board' ? a.setGroupBy(option.id) : a.setListGroup(option.id))}>${option.label}</button>`;
        })}
      </div>
      ${mode === 'list' && html`
        <div class="look-title">Sort</div>
        <div class="view-choices">
          ${SORTS.map((option) => html`<button key=${option.id} class=${cx('choice', sort === option.id && 'is-on')} aria-pressed=${sort === option.id}
            onClick=${() => a.setSort(option.id)}>${option.label}</button>`)}
        </div>
        <div class="view-row">
          <button class="btn btn-small" title="Turn the order around" onClick=${() => a.flipSort()}>
            <${Icon} name=${sortDirection(sort, sortDir) === 'asc' ? 'arrow-up' : 'arrow-down'} size=${12} />${dirLabel}
          </button>
        </div>`}
      <div class="view-row">
        <label class=${cx('switch', (!settledApplies || d.settledForced) && 'is-disabled')} title=${settledTitle}>
          <input type="checkbox" checked=${settledOn} disabled=${!settledApplies || d.settledForced} onChange=${() => a.toggleSettled()} />
          <span class="switch-track" aria-hidden="true"></span>
          <span>Show settled sessions</span>
        </label>
      </div>
    </div>`;
}

/** Tick the projects to show; nothing ticked shows them all. Projects with the same name are one line. */
export function ProjectFilter() {
  const { s, d, a } = useApp();
  const chosen = s.ui.projectIds;
  const listed = new Set(d.breakdown.map((row) => row.project.id));
  const extra = chosen.filter((id) => !listed.has(id))
    .map((id) => ({ project: d.ctx.projectsById.get(id) ?? { id, title: 'Unknown project' }, count: 0 }));
  return html`
    <div class="project-filter" role="dialog" aria-label="Projects">
      <div class="picker-head">Projects</div>
      <div class="picker-list">
        <button class=${cx('menu-item', chosen.length === 0 && 'is-on')} role="menuitemradio" aria-checked=${chosen.length === 0} onClick=${() => a.clearProjects()}>
          <span class=${cx('tick', chosen.length === 0 ? 'tick-on' : 'tick-off')} aria-hidden="true">${chosen.length === 0 && html`<${Icon} name="check" size=${11} />`}</span>
          <span class="menu-label">All projects</span>
        </button>
        ${[...d.breakdown, ...extra].map(({ project, count }) => {
          const on = chosen.includes(project.id);
          return html`
            <button key=${project.id} class="menu-item" role="menuitemcheckbox" aria-checked=${on} onClick=${() => a.toggleProject(project.id)}>
              <span class=${cx('tick', on ? 'tick-on' : 'tick-off')} aria-hidden="true">${on && html`<${Icon} name="check" size=${11} />`}</span>
              <span class="menu-label">${project.title || 'No project'}</span>
              <span class="menu-note">${count}</span>
            </button>`;
        })}
      </div>
    </div>`;
}

export function ProjectChips() {
  const { s, d, a } = useApp();
  const chosen = s.ui.projectIds;
  if (s.ui.view.type === 'project' || (d.breakdown.length < 2 && chosen.length === 0)) return null;
  // A chosen project stays visible even when this view has none of its sessions, so the filter can be cleared.
  const listed = new Set(d.breakdown.map((row) => row.project.id));
  const extra = chosen.filter((id) => !listed.has(id))
    .map((id) => ({ project: d.ctx.projectsById.get(id) ?? { id, title: 'Unknown project' }, count: 0 }));
  return html`
    <div class="project-chips" role="group" aria-label="Filter by project">
      ${[...d.breakdown, ...extra].map(({ project, count }) => html`
        <button key=${project.id} class=${cx('filter-chip', chosen.includes(project.id) && 'is-on')}
          aria-pressed=${chosen.includes(project.id)} onClick=${() => a.toggleProject(project.id)}>
          ${project.title}<span class="count">${count}</span>
        </button>`)}
      ${chosen.length > 0 && html`<button class="link-btn" onClick=${() => a.clearProjects()}>Clear</button>`}
    </div>`;
}

export function Banners() {
  const { s } = useApp();
  const integrations = s.data?.integrations ?? {};
  const lines = [
    ...(!s.stateOk && s.data ? [{ text: `Offline: showing the last data received${s.lastOkAt ? ` (${agoLabel(s.lastOkAt, s.now)})` : ''}. Retrying on its own.` }] : []),
    ...(s.data?.warnings ?? []).map((text) => ({ text })),
    ...Object.entries({ linear: ['Linear', integrations.linear], github: ['GitHub', integrations.github] })
      .filter(([, [, status]]) => status && !status.ok && status.error && !notSetUp(status))
      .map(([kind, [name, status]]) => ({ text: `${name} is not available: ${status.error}`, kind, error: status.error })),
  ];
  if (lines.length === 0) return null;
  return html`
    <div class="banners" role="status">
      ${lines.map((line) => html`<div class="banner"><${Icon} name="alert" /><span>${line.text}</span>
        ${line.kind && html`<span class="spacer"></span><${CopyForAgent} kind=${line.kind} error=${line.error} />`}</div>`)}
    </div>`;
}

export function SelectionBar() {
  const { s, d, a } = useApp();
  const ids = s.selection;
  if (ids.length < 2) return null;
  const allHidden = ids.every((id) => d.ctx.board.threads[id]?.hidden);
  const allSettled = ids.every((id) => { const t = d.ctx.threadsById.get(id); return t && isSettled(t); });
  // T3 Code sessions settle in T3 Code, Claude Code chats on the board (settleBy); one call does both.
  const sessions = ids.map((id) => d.ctx.threadsById.get(id));
  const settle = settleState(sessions, s.data?.t3?.actions?.ok !== false);
  return html`
    <div class="selection-bar" role="toolbar" aria-label="Actions for the selected sessions">
      <strong>${ids.length} selected</strong>
      <button class="btn btn-small" onClick=${(event) => a.openPopover({ kind: 'folders', anchor: below(event.currentTarget), ids, key: 'bar-folders' })}>
        <${Icon} name="tag" />Tags…
      </button>
      <button class="btn btn-small" onClick=${(event) => a.openPopover({ kind: 'stages', anchor: below(event.currentTarget), ids, key: 'bar-stages' })}>
        <${Icon} name="layers" />Set stage…
      </button>
      <button class="btn btn-small" onClick=${(event) => a.openPopover({ kind: 'priority', anchor: below(event.currentTarget), ids, key: 'bar-priority' })}>
        <${Icon} name="flag" />Priority…
      </button>
      <button class="btn btn-small" onClick=${(event) => a.openPopover({ kind: 'remind', anchor: below(event.currentTarget), ids, key: 'bar-remind' })}>
        <${Icon} name="bell" />Remind me…
      </button>
      <button class="btn btn-small" disabled=${!settle.ok} title=${settle.ok ? `${allSettled ? 'Unsettle' : 'Settle'}${settleWhere(sessions)} (e)` : settle.why === 'on another computer' ? 'A session on another computer is among them: settle it in T3 Code there' : 'T3 Code is not reachable'} onClick=${() => a.toggleSettle(ids)}>
        <${Icon} name=${allSettled ? 'undo' : 'check-circle'} />${allSettled ? 'Unsettle' : 'Settle'}
      </button>
      <button class="btn btn-small" onClick=${() => a.setHidden(ids, !allHidden)}>
        <${Icon} name=${allHidden ? 'eye' : 'eye-off'} />${allHidden ? 'Unhide' : 'Hide'}
      </button>
      <span class="spacer"></span>
      <button class="btn btn-small btn-quiet" onClick=${() => a.clearSelection()}>Clear</button>
    </div>`;
}
