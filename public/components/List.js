import { html, useRef } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { ClaudeMark, ElsewhereMarks, LinkChips, NotesCount, TagsInline, noteLine, PriorityChip, ReminderChip, StatusTag, TimeAgo } from './bits.js';
import { emptyWords, threadHandlers, useReveal } from './threadEvents.js';
import { notesFor } from '../lib/optimistic.js';
import { folderLabels, projectTitle, reasonLine, sortDirection, sortDirectionLabel } from '../lib/threads.js';

export function Row({ thread, forkOf }) {
  const { s, d, a } = useApp();
  // A phone draws its own two-line card (useApp is the only hook above, so the order of hooks never changes).
  if (s.phone) return html`<${PhoneRow} thread=${thread} forkOf=${forkOf} />`;
  const meta = d.metaOf(thread);
  const reason = reasonLine(thread);
  const tags = folderLabels(thread, d.ctx);
  const tagLook = d.ctx.looks.get(d.ctx.folderOf.get(thread.id));
  const project = projectTitle(thread, d.ctx);
  const selected = d.selectionSet.has(thread.id);
  const focused = s.selectedId === thread.id;
  // The newest open note, else the newest one: shown as a line under the title.
  const notes = notesFor(d.ctx.board, thread.id);
  const note = notes.find((item) => !item.done) ?? notes[0] ?? null;
  return html`
    <div class=${cx('row', `lane-${thread.lane ?? 'idle'}`, selected && 'is-selected', focused && 'is-focused', thread.unread && 'is-unread', d.organizing.has(thread.id) && 'is-busy', d.dueIds.has(thread.id) && 'is-due')}
      role="option" aria-selected=${selected} data-thread=${thread.id} draggable=${true} ...${threadHandlers(thread, a)}>
      <div class="row-status"><${StatusTag} thread=${thread} /></div>
      <div class="row-main">
        <div class="row-title-line">
          ${forkOf && html`<span class="fork-mark" title=${`Fork of “${forkOf}”`}><${Icon} name="fork" size=${12} /><span class="sr-only">fork</span></span>`}
          ${thread.unread && html`<span class="unread-dot" title="Finished since you last looked"><span class="sr-only">unread</span></span>`}
          <${ClaudeMark} thread=${thread} />
          <span class="row-title" title=${thread.title}>${thread.title || 'Untitled session'}</span>
          <${ElsewhereMarks} thread=${thread} now=${s.now} chip=${d.listGroup !== 'machine' || !d.showGroupHeads} />
          ${thread.pinned && html`<button class="mark pin-mark" title="Pinned in T3 Code. Click to unpin." aria-label="Unpin in T3 Code" disabled=${thread.machine?.local === false || thread.source === 'claude'}
            onClick=${(event) => { event.stopPropagation(); a.setPinned([thread.id], false); }} onDblClick=${(event) => event.stopPropagation()}>
            <${Icon} name="pin" size=${12} /><span class="pin-word">Unpin</span>
          </button>`}
          ${d.isStarred(thread) && html`<button class="mark star-mark" title="Starred: kept at the top. Click to take the star off (s)." aria-label="Take the star off"
            onClick=${(event) => { event.stopPropagation(); a.setStarred([thread.id], false); }} onDblClick=${(event) => event.stopPropagation()}>
            <${Icon} name="star" size=${12} />
          </button>`}
          <${PriorityChip} priority=${d.priority(thread)} now=${s.now}
            onOpen=${(el) => a.openPopover({ kind: 'priority', anchor: below(el), ids: [thread.id], key: `priority:${thread.id}` })} />
          <${ReminderChip} at=${d.remindAt(thread)} now=${s.now}
            onOpen=${(el) => a.openPopover({ kind: 'remind', anchor: below(el), ids: [thread.id], key: `remind:${thread.id}` })} />
          ${tags.length === 0 && html`<span class="row-project-inline">${project}</span>`}
          <span class="row-tags-inline"><${TagsInline} threadId=${thread.id} /></span>
        </div>
        ${(reason || meta.nextAction || note) && html`
          <div class="row-sub">
            ${reason && html`<span class="reason" title=${reason}>${reason}</span>`}
            ${meta.nextAction && html`<span class="next" title=${`Next action: ${meta.nextAction}`}><span class="next-label">Next</span>${meta.nextAction}</span>`}
            ${note && html`<span class="row-note" title=${note.text}><${Icon} name="note" size=${11} /><span>${noteLine(note.text)}</span></span>`}
          </div>`}
      </div>
      <div class="row-right">
        <span class="row-chips"><${LinkChips} thread=${thread} compact=${true} /></span>
        <span class="row-where" title=${tags.length ? `${project} · ${tags.join(', ')}` : project}>
          ${tags.length === 0 && html`<span class="where-project">${project}</span>`}
          <span class="row-tags-all"><${TagsInline} threadId=${thread.id} /></span>
        </span>
        <${NotesCount} count=${d.ctx.notesByThread.get(thread.id)} threadId=${thread.id} />
      </div>
      <${TimeAgo} iso=${thread.lastActivityAt} now=${s.now} class="row-time" />
    </div>`;
}

// A session as a phone card: the title (2 lines) and the time; the status, the computer chip and "as of" of a Claude
// Code chat from another Mac, priority, reminder, at most two
// link chips, the notes count and the tags (or the project); then the reason, next step or note. Every chip
// is display only: the whole card is the tap target (a tap opens the session page, a long press its menu).
function PhoneRow({ thread, forkOf }) {
  const { s, d, a } = useApp();
  const meta = d.metaOf(thread);
  const reason = reasonLine(thread);
  const tags = folderLabels(thread, d.ctx);
  const project = projectTitle(thread, d.ctx);
  const selected = d.selectionSet.has(thread.id);
  const focused = s.selectedId === thread.id;
  const notes = notesFor(d.ctx.board, thread.id);
  const note = notes.find((item) => !item.done) ?? notes[0] ?? null;
  const sub = reason || meta.nextAction || (note && noteLine(note.text));
  const ticked = s.selecting && selected;
  return html`
    <div class=${cx('row', 'phone-row', `lane-${thread.lane ?? 'idle'}`, (s.selecting ? ticked : selected) && 'is-selected', focused && !s.selecting && 'is-focused', s.selecting && 'is-selecting', thread.unread && 'is-unread', d.organizing.has(thread.id) && 'is-busy', d.dueIds.has(thread.id) && 'is-due')}
      role="option" aria-selected=${s.selecting ? ticked : selected} data-thread=${thread.id} draggable=${false} ...${threadHandlers(thread, a)}>
      ${s.selecting && html`<span class=${cx('row-check', ticked && 'is-on')} aria-hidden="true">${ticked && html`<${Icon} name="check" size=${14} />`}</span>`}
      <div class="row-main">
        ${forkOf && html`<span class="fork-mark"><${Icon} name="fork" size=${12} /><span class="sr-only">fork</span></span>`}
        ${thread.unread && html`<span class="unread-dot"><span class="sr-only">unread</span></span>`}
        <${ClaudeMark} thread=${thread} />
        <span class="row-title">${thread.title || 'Untitled session'}</span>
        ${thread.pinned && html`<span class="mark pin-mark is-static" aria-label="Pinned in T3 Code"><${Icon} name="pin" size=${12} /></span>`}
        ${d.isStarred(thread) && html`<span class="mark star-mark is-static" aria-label="Starred"><${Icon} name="star" size=${12} /></span>`}
      </div>
      <${TimeAgo} iso=${thread.lastActivityAt} now=${s.now} class="row-time" />
      <div class="row-status"><${StatusTag} thread=${thread} /></div>
      <div class="row-right">
        <${ElsewhereMarks} thread=${thread} now=${s.now} />
        <${PriorityChip} priority=${d.priority(thread)} now=${s.now} onOpen=${() => {}} />
        <${ReminderChip} at=${d.remindAt(thread)} now=${s.now} onOpen=${() => {}} />
        <span class="row-chips"><${LinkChips} thread=${thread} compact=${true} max=${2} /></span>
        <${NotesCount} count=${d.ctx.notesByThread.get(thread.id)} />
        ${tags.length === 0
          ? html`<span class="where-project">${project}</span>`
          : html`<span class="phone-tags"><${TagsInline} threadId=${thread.id} /></span>`}
      </div>
      ${sub && html`
        <div class="row-sub">
          ${reason ? html`<span class="reason">${reason}</span>`
            : meta.nextAction ? html`<span class="next"><span class="next-label">Next</span>${meta.nextAction}</span>`
              : html`<span class="row-note"><${Icon} name="note" size=${11} /><span>${noteLine(note.text)}</span></span>`}
        </div>`}
    </div>`;
}

// A column title that sorts the list; a second click turns the order around.
function HeadSort({ sort, label, class: className }) {
  const { s, d, a } = useApp();
  const on = d.sort === sort;
  const dir = sortDirection(sort, s.ui.sortDir);
  return html`
    <button class=${cx('head-sort', className, on && 'is-on')} title=${on ? `${sortDirectionLabel(sort, s.ui.sortDir)}. Click to turn the order around.` : `Sort by ${label.toLowerCase()}`}
      aria-pressed=${on} onClick=${() => a.sortBy(sort)}>
      <span>${label}</span><${Icon} name=${on && dir === 'asc' ? 'arrow-up' : 'arrow-down'} size=${11} class="head-sort-mark" />
    </button>`;
}

export function List() {
  const { s, d, a } = useApp();
  const ref = useRef(null);
  useReveal(ref, s.selectedId, s.revealTick);
  if (d.groups.length === 0) {
    const [title, hint] = emptyWords(s.ui.view, s.query, s.phone);
    return html`<div class="empty"><p class="empty-title">${title}</p><p>${hint}</p></div>`;
  }
  return html`
    <div class="list" ref=${ref} role="listbox" aria-multiselectable="true" aria-label="Sessions">
      <div class="list-head">
        <${HeadSort} sort="status" label="Status" /><${HeadSort} sort="title" label="Session" /><${HeadSort} sort="project" label="Links · tags or project" class="row-right" /><${HeadSort} sort="activity" label="Last" class="row-time" />
      </div>
      ${d.groups.map((group) => html`
        ${d.showGroupHeads && html`
          <button key=${`group:${group.key}`} class=${cx('list-group', group.collapsed && 'is-collapsed')} aria-expanded=${!group.collapsed}
            title=${group.collapsed ? `Show ${group.title}` : `Hide ${group.title}`} onClick=${() => a.toggleGroup(group.key)}>
            <${Icon} name=${group.collapsed ? 'chevron' : 'chevron-down'} size=${12} />
            ${d.listGroup === 'machine' && html`<${Icon} name="monitor" size=${13} />`}
            ${d.listGroup === 'folder' && html`<${Icon} name="tag" size=${13} />`}
            <span class="list-group-title">${group.title}</span>
            <span class="count">${group.threads.length}</span>
          </button>`}
        ${!(group.collapsed && d.showGroupHeads) && group.rows.map(({ thread, forkOf }) => html`<${Row} key=${thread.id} thread=${thread} forkOf=${forkOf} />`)}`)}
    </div>`;
}
