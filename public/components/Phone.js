// The phone layout's own pieces (see "Phone layout" in docs/ARCHITECTURE.md): the tab bar, the More screen,
// the header and toolbar, the Now bar, the select bar, the session page's action bar and the locked page.
// Rendered only when `s.phone`; everything else on a phone is the desktop's own components.

import { html, useEffect, useRef, useState } from '../vendor/htm-preact.js';
import { cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { Rail } from './Rail.js';
import { NowStrip } from './Today.js';
import { SearchResults, viewTitle } from './Toolbar.js';
import { PairBox } from './Shell.js';
import { boardStatus } from '../lib/status.js';
import { isSettled, settleState, t3Owned } from '../lib/threads.js';
import { TABS, tabFor, viewTweaked } from '../lib/phone.js';

const isToday = (view) => view.type === 'smart' && view.id === 'today';

// Whatever scrolls the content of the current view: the list, the board's columns, the Today page.
function scrollContentTop() {
  for (const el of document.querySelectorAll('.content .list, .content .today, .content .column-body')) el.scrollTo({ top: 0, behavior: 'smooth' });
}

/** Today · Open · Needs me · More, at the bottom. A tap on the lit tab scrolls back to the top. */
export function TabBar() {
  const { s, d, a } = useApp();
  const lit = s.more ? 'more' : tabFor(s.ui.view);
  const needs = d.counts.views['needs-me'] ?? 0;
  // The same "hot" rule as "Other" in the left bar: something folded away needs you (Needs me has its own tab).
  const hot = (d.counts.views.stuck ?? 0) > 0 || (d.counts.views.urgent ?? 0) > 0;
  const go = (tab) => {
    if (tab.id === 'more') { a.setMore(true); return; }
    if (lit === tab.id) { scrollContentTop(); return; }
    a.setView({ type: 'smart', id: tab.id });
  };
  return html`
    <nav class="tab-bar" aria-label="Views">
      ${TABS.map((tab) => html`
        <button key=${tab.id} class=${cx('tab', lit === tab.id && 'is-current')} aria-current=${lit === tab.id ? 'page' : undefined} onClick=${() => go(tab)}>
          <span class="tab-icon">
            <${Icon} name=${tab.icon} size=${22} />
            ${tab.id === 'today' && d.today.openCount > 0 && html`<span class="tab-count">${d.today.openCount}</span>`}
            ${tab.id === 'needs-me' && needs > 0 && html`<span class="tab-badge">${needs}</span>`}
            ${tab.id === 'more' && hot && html`<span class="tab-dot"><span class="sr-only">something in here needs you</span></span>`}
          </span>
          <span class="tab-label">${tab.label}</span>
        </button>`)}
    </nav>`;
}

/** The left bar as a full-screen page: every view, tag, computer and project, and Settings. */
export function MoreScreen() {
  const { a } = useApp();
  return html`
    <div class="more-screen" role="dialog" aria-label="More: views, tags, computers and projects">
      <div class="more-head">
        <strong>T3 Board</strong>
        <button class="icon-btn" aria-label="Close" onClick=${() => a.setMore(false)}><${Icon} name="close" size=${20} /></button>
      </div>
      <div class="more-body"><${Rail} /></div>
    </div>`;
}

/** One row: back, the view's name and count, the status dot and Refresh. */
export function PhoneHeader() {
  const { s, d, a } = useApp();
  const status = boardStatus(s, s.now);
  const title = viewTitle(s.ui.view, d.ctx);
  const problems = status.issues ? `, ${status.issues} ${status.issues === 1 ? 'problem' : 'problems'}` : '';
  return html`
    <header class="main-head phone-head">
      ${s.nav.index > 0 && html`<button class="icon-btn phone-back" aria-label="Go back" onClick=${() => a.goBack()}><${Icon} name="back" size=${20} /></button>`}
      <div class="heading">
        <h1>${title}</h1>
        <span class="heading-count">${isToday(s.ui.view) ? `${d.today.openCount} to do` : d.list.length}</span>
      </div>
      <button class=${cx('status-mark', 'phone-status', `is-${status.level}`)} aria-haspopup="dialog"
        aria-label=${`${status.word}${problems}. Show every source.`} onClick=${() => a.openPopover({ kind: 'status', key: 'board-status' })}>
        <span class="status-dot" aria-hidden="true"></span>
        ${status.issues > 0 && html`<span class="status-pill" aria-hidden="true">${status.issues}</span>`}
      </button>
      <button class="icon-btn phone-refresh" disabled=${s.refreshing} aria-label="Fetch Linear and GitHub again now" onClick=${() => a.refresh()}>
        <${Icon} name="refresh" size=${20} class=${s.refreshing ? 'spin' : ''} />
      </button>
    </header>`;
}

/** The filter field and the View button; with text typed, a row to search inside messages too. */
export function PhoneToolbar() {
  const { s, a } = useApp();
  // The field keeps its own text ("Text fields keep their own text"); the store follows it.
  const [text, setText] = useState(s.query);
  const ref = useRef(null);
  useEffect(() => { if (document.activeElement !== ref.current) setText(s.query); }, [s.query]);
  const change = (value) => { setText(value); a.setQuery(value); };
  const search = () => { a.runSearch(); ref.current?.blur(); };
  const onKeyDown = (event) => {
    if (event.key === 'Enter') { event.preventDefault(); search(); }
    if (event.key === 'Escape' && text && !s.search) { event.stopPropagation(); change(''); }
  };
  const tweaked = viewTweaked(s.ui);
  const words = s.query.trim();
  return html`
    <div class="toolbar phone-toolbar">
      <div class="search">
        <${Icon} name="search" size=${16} class="search-icon" />
        <input ref=${ref} id="search-input" type="search" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck=${false}
          enterkeyhint="search" value=${text} placeholder="Filter sessions" aria-label="Filter sessions"
          onInput=${(event) => change(event.currentTarget.value)} onKeyDown=${onKeyDown} />
        ${text && html`<button class="icon-btn search-clear" aria-label="Clear the filter" onClick=${() => { change(''); a.closeSearch(); }}><${Icon} name="close" size=${14} /></button>`}
        <${SearchResults} />
      </div>
      <button class=${cx('icon-btn', 'phone-view-btn', tweaked && 'is-on')} aria-haspopup="dialog" aria-label=${tweaked ? 'View: list or board, sort, sections, projects (changed)' : 'View: list or board, sort, sections, projects'}
        onClick=${() => a.openPopover({ kind: 'phone-options', key: 'phone-options' })}>
        <${Icon} name="sliders" size=${22} />
        ${tweaked && html`<span class="view-dot" aria-hidden="true"></span>`}
      </button>
    </div>
    ${words && !s.search && html`
      <button class="phone-msg-search" onClick=${search}><${Icon} name="search" size=${16} /><span>Search messages for “${words}”</span></button>`}`;
}

/** The task being worked on now, above the tab bar (the left bar's Now strip, in a bar of its own). */
export function NowBar() {
  const { d } = useApp();
  if (d.today.open.length === 0) return null;
  return html`<div class="now-bar"><${NowStrip} /></div>`;
}

/** Select mode, in place of the tab bar: how many, the actions for all of them, Done. */
export function SelectBar() {
  const { s, d, a } = useApp();
  const ids = s.selection;
  const none = ids.length === 0;
  const allSettled = !none && ids.every((id) => { const thread = d.ctx.threadsById.get(id); return thread && isSettled(thread); });
  // Settle asks T3 Code for its sessions on this computer (not those on another one); a Claude Code chat is settled
  // on the board itself (settleState / settleBy).
  const settle = settleState(ids.map((id) => d.ctx.threadsById.get(id)), s.data?.t3?.actions?.ok !== false, s.data?.machines);
  const canAct = settle.ok;
  const open = (kind) => () => a.openPopover({ kind, ids, key: `select-${kind}` });
  return html`
    <div class="select-bar" role="toolbar" aria-label="Actions for the selected sessions">
      <strong class="select-count">${ids.length} selected</strong>
      <div class="select-actions">
        <button class="select-btn" disabled=${none} onClick=${open('folders')}><${Icon} name="tag" size=${20} /><span>Tags</span></button>
        <button class="select-btn" disabled=${none} onClick=${open('priority')}><${Icon} name="flag" size=${20} /><span>Priority</span></button>
        <button class="select-btn" disabled=${none} onClick=${open('remind')}><${Icon} name="bell" size=${20} /><span>Remind</span></button>
        <button class=${cx('select-btn', !none && !canAct && 'is-disabled')} disabled=${none} aria-disabled=${!none && !canAct}
          onClick=${() => { if (!canAct) { if (settle.why) a.toast({ text: settle.why }); return; } a.toggleSettle(ids); }}>
          <${Icon} name=${allSettled ? 'undo' : 'check-circle'} size=${20} /><span>${allSettled ? 'Unsettle' : 'Settle'}</span>
        </button>
        <button class="select-btn" aria-label="More for the selected sessions" onClick=${open('select-more')}><${Icon} name="more" size=${20} /><span>More</span></button>
      </div>
      <button class="select-done" onClick=${() => a.stopSelecting()}>Done</button>
    </div>`;
}

/** The session page's actions, at the bottom: Settle, Today, Send…, and the session menu. */
export function PanelDock({ thread }) {
  const { s, d, a } = useApp();
  const settled = isSettled(thread);
  const busy = d.organizing.has(thread.id);
  const elsewhere = thread.machine?.local === false;
  const canAct = s.data?.t3?.actions?.ok !== false && !elsewhere;
  const why = elsewhere ? `It lives on ${thread.machine?.name ?? 'another computer'}: do it in T3 Code there` : 'T3 Code is not reachable';
  const onToday = d.today.open.find((row) => row.open && row.thread?.id === thread.id);
  // A button that cannot act still answers a tap: with the reason, instead of doing nothing.
  const guarded = (run, ok = canAct) => () => { if (!ok) { a.toast({ text: why }); return; } run(); };
  const owned = t3Owned(thread);
  // Settle works for a Claude Code chat too (the board's own mark), wherever it lives; for another computer's T3 Code
  // session when that computer's sender can do it there. A tap on it greyed out says why.
  const settle = settleState([thread], s.data?.t3?.actions?.ok !== false, s.data?.machines);
  const canSettle = settle.ok;
  return html`
    <nav class="panel-dock" aria-label="Session actions">
      <button class=${cx('dock-btn', (!canSettle || busy) && 'is-disabled')} aria-disabled=${!canSettle || busy}
        onClick=${busy ? undefined : () => { if (!canSettle) { a.toast({ text: settle.why === 'T3 Code not reachable' ? 'T3 Code is not reachable' : settle.why ?? why }); return; } a.toggleSettle([thread.id]); }}>
        <${Icon} name=${settled ? 'undo' : 'check-circle'} size=${20} /><span>${busy ? '…' : settled ? 'Unsettle' : 'Settle'}</span>
      </button>
      <button class=${cx('dock-btn', onToday && 'is-on')} aria-pressed=${Boolean(onToday)}
        onClick=${() => (onToday ? a.removeTaskFromToday(onToday.item.id) : a.addSessionsToToday([thread.id]))}>
        <${Icon} name="layers" size=${20} /><span>${onToday ? (onToday.now ? 'Now' : 'On Today') : 'Today'}</span>
      </button>
      ${owned && html`<button class=${cx('dock-btn', !canAct && 'is-disabled')} aria-disabled=${!canAct}
        onClick=${guarded(() => a.openPopover({ kind: 'send', ids: [thread.id], key: 'dock-send' }))}>
        <${Icon} name="bot" size=${20} /><span>Send…</span>
      </button>`}
      <button class="dock-btn" aria-haspopup="menu" aria-label="More actions" onClick=${() => a.openPopover({ kind: 'thread-menu', id: thread.id, key: 'dock-more' })}>
        <${Icon} name="more" size=${20} /><span>More</span>
      </button>
    </nav>`;
}

/** No data yet: loading, locked (pair with a code from the Mac) or offline. Nothing else is drawn. */
export function LockedPage() {
  const { s } = useApp();
  return html`
    <div class="locked-page" role=${s.stateOk ? undefined : 'alert'}>
      ${s.stateOk
        ? html`<p class="empty-title">Loading sessions…</p>`
        : s.loadError === 'locked'
          ? html`<${PairBox} phone=${true} />`
          : html`
            <p class="empty-title">Cannot reach the board</p>
            <p>Check that the Mac is awake and Tailscale is on, here and on the Mac. It retries on its own.</p>
            ${s.loadError && html`<p class="hint">${s.loadError}</p>`}`}
    </div>`;
}
