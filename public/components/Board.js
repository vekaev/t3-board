import { html, useEffect, useRef, useState } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { ClaudeMark, ElsewhereMarks, FolderIcon, LinkChips, MachineMark, NameInput, NotesCount, PriorityChip, ReminderChip, StatusTag, TagsWhere, TimeAgo } from './bits.js';
import { dnd } from './dnd.js';
import { emptyWords, threadHandlers, useReveal } from './threadEvents.js';
import { folderLabels, projectTitle, reasonLine } from '../lib/threads.js';

function Card({ thread, groupBy, column }) {
  const { s, d, a } = useApp();
  const meta = d.metaOf(thread);
  const reason = reasonLine(thread);
  const tags = folderLabels(thread, d.ctx);
  const selected = d.selectionSet.has(thread.id);
  // A phone: a long press on a card of a stage column brings the column's order (Move up / Move down).
  const order = s.phone && groupBy === 'stages' && column?.kind === 'stage'
    ? { stageId: column.target, ids: column.threads.map((other) => other.id), threads: column.threads } : null;
  const ticked = s.phone && s.selecting && selected;
  return html`
    <article class=${cx('card', `lane-${thread.lane ?? 'idle'}`, (s.phone && s.selecting ? ticked : selected) && 'is-selected', s.selectedId === thread.id && !(s.phone && s.selecting) && 'is-focused', d.organizing.has(thread.id) && 'is-busy', d.dueIds.has(thread.id) && 'is-due', s.phone && s.selecting && 'is-selecting')}
      data-thread=${thread.id} draggable=${!s.phone} aria-selected=${selected} ...${threadHandlers(thread, a, column?.kind === 'folder' ? { fromFolder: column.target } : {}, { column: order })}>
      ${s.phone && s.selecting && html`<span class=${cx('row-check', 'card-check', ticked && 'is-on')} aria-hidden="true">${ticked && html`<${Icon} name="check" size=${14} />`}</span>`}
      <div class="card-top">
        <${StatusTag} thread=${thread} />
        ${thread.unread && html`<span class="unread-dot" title="Finished since you last looked"><span class="sr-only">unread</span></span>`}
        ${d.isStarred(thread) && html`<span class="mark star-mark is-static" title="Starred: kept at the top"><${Icon} name="star" size=${12} /></span>`}
        <span class="spacer"></span>
        <${PriorityChip} priority=${d.priority(thread)} now=${s.now}
          onOpen=${(el) => a.openPopover({ kind: 'priority', anchor: below(el), ids: [thread.id], key: `priority:${thread.id}` })} />
        <${ReminderChip} at=${d.remindAt(thread)} now=${s.now}
          onOpen=${(el) => a.openPopover({ kind: 'remind', anchor: below(el), ids: [thread.id], key: `remind:${thread.id}` })} />
        <${NotesCount} count=${d.ctx.notesByThread.get(thread.id)} threadId=${thread.id} />
        <${TimeAgo} iso=${thread.lastActivityAt} now=${s.now} />
      </div>
      <div class="card-title" title=${thread.title}>
        ${thread.isFork && html`<span class="fork-mark" title="Fork"><${Icon} name="fork" size=${12} /></span>`}<${ClaudeMark} thread=${thread} />${thread.title || 'Untitled session'}
        <${ElsewhereMarks} thread=${thread} now=${s.now} chip=${false} />
      </div>
      ${reason && html`<div class="reason" title=${reason}>${reason}</div>`}
      ${meta.nextAction && html`<div class="next" title=${`Next action: ${meta.nextAction}`}><span class="next-label">Next</span>${meta.nextAction}</div>`}
      <div class="card-foot">
        <span class="card-where" title=${tags.length ? `${projectTitle(thread, d.ctx)} · ${tags.join(', ')}` : projectTitle(thread, d.ctx)}>
          ${groupBy !== 'project' && html`<span>${projectTitle(thread, d.ctx)}</span>`}
          ${d.manyMachines && groupBy !== 'machine' && html`<${MachineMark} thread=${thread} />`}
          <${TagsWhere} labels=${tags} look=${d.ctx.looks.get(d.ctx.folderOf.get(thread.id))} threadId=${thread.id} />
        </span>
        <span class="card-chips"><${LinkChips} thread=${thread} /></span>
      </div>
    </article>`;
}

// Which card a drop would land before: the first one whose middle is below the pointer.
function dropBefore(body, clientY, movingIds) {
  for (const card of body.querySelectorAll('.card')) {
    if (movingIds.includes(card.dataset.thread)) continue;
    const rect = card.getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) return card.dataset.thread;
  }
  return null;
}

const COLUMN_HINTS = {
  lane: 'Nothing here',
  stage: 'Drag sessions here',
  folder: 'Drag sessions here',
  quadrant: 'Drag sessions here',
  project: 'No sessions',
};

// The same hints in phone words (a phone has no drag).
const PHONE_COLUMN_HINTS = {
  lane: 'Nothing here',
  stage: 'Move sessions here with Set stage…',
  folder: 'Use Tags… on a session to add it here.',
  quadrant: 'Use Priority and deadline… on a session.',
  project: 'No sessions',
};

const LANE_HINTS = {
  'needs-me': 'No sessions need you', stuck: 'Nothing is stuck', working: 'Nothing is running',
  review: 'No open pull requests', idle: 'Nothing idle', done: 'Turn on Settled to list these',
};

function Column({ column, groupBy }) {
  const { s, d, a } = useApp();
  const key = `${groupBy}:${column.id}`;
  // A phone shows every column open (one column per screen; nothing to fold away).
  const collapsed = !s.phone && Boolean(s.ui.collapsedColumns[key]);
  const ordered = column.kind === 'stage';
  const movableStage = ordered && !column.fixed;
  const hints = s.phone ? PHONE_COLUMN_HINTS : COLUMN_HINTS;
  const renaming = s.stageEdit?.mode === 'rename' && s.stageEdit.id === column.target;
  // undefined = nothing over the column; null = a drop goes to the end; an id = before that card.
  const [target, setTarget] = useState(undefined);
  const [stageOver, setStageOver] = useState(false);
  const bodyRef = useRef(null);
  const depth = useRef(0);

  const takesCards = () => column.canDrop && dnd.current?.type === 'threads';
  const takesStage = () => ordered && dnd.current?.type === 'stage' && dnd.current.id !== column.target;
  const clear = () => { depth.current = 0; setTarget(undefined); setStageOver(false); };

  const handlers = {
    onDragEnter(event) {
      if (!takesCards() && !takesStage()) return;
      event.preventDefault();
      depth.current += 1;
      if (takesStage()) setStageOver(true);
    },
    onDragOver(event) {
      if (takesStage()) { event.preventDefault(); return; }
      if (!takesCards()) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const next = ordered && !collapsed && bodyRef.current ? dropBefore(bodyRef.current, event.clientY, dnd.current.ids) : null;
      if (next !== target) setTarget(next);
    },
    onDragLeave() {
      if (!takesCards() && !takesStage()) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) clear();
    },
    onDrop(event) {
      const payload = dnd.current;
      const before = target ?? null;
      const stage = takesStage();
      const cards = takesCards();
      clear();
      if (!stage && !cards) return;
      event.preventDefault();
      // A stage dropped on a column takes that column's place; on Inbox it becomes the first stage.
      if (stage) a.moveStage(payload.id, column.fixed ? a.firstStageId() : column.target);
      else if (ordered) a.dropOnStage(payload.ids, column.target, before, column.threads);
      else if (column.kind === 'quadrant') a.dropOnQuadrant(payload.ids, column.target);
      else a.moveTag(payload.ids, payload.fromFolder, column.target);
    },
  };

  const count = column.threads.length;
  const classes = cx('column', `column-${column.kind}`, column.kind === 'lane' && `lane-${column.id}`,
    collapsed && 'is-collapsed', target !== undefined && 'is-drop', stageOver && 'is-stage-drop');

  if (collapsed) {
    return html`
      <section class=${classes} aria-label=${`${column.title}, ${count} sessions, collapsed`} ...${handlers}>
        <button class="column-expand" title=${`Show ${column.title}`} onClick=${() => a.toggleColumn(key)}>
          <${Icon} name="chevron" size=${12} />
          <span class="column-count">${count}</span>
          <span class="column-title-vertical">${column.title}</span>
        </button>
      </section>`;
  }

  // One flat keyed list, so a refresh moves cards instead of rebuilding them.
  const cards = [];
  for (const thread of column.threads) {
    if (target === thread.id) cards.push(html`<div class="drop-line" key="drop-line"></div>`);
    cards.push(html`<${Card} key=${thread.id} thread=${thread} groupBy=${groupBy} column=${column} />`);
  }

  return html`
    <section class=${classes} aria-label=${`${column.title}, ${count} sessions`} data-column=${column.id} ...${handlers}>
      <header class="column-head" draggable=${movableStage && !renaming && !s.phone}
        onDragStart=${movableStage ? (event) => dnd.start(event, { type: 'stage', id: column.target }, column.title) : undefined}
        onDragEnd=${movableStage ? () => dnd.end() : undefined}>
        ${column.kind === 'lane' && html`<span class="dot" aria-hidden="true"></span>`}
        ${column.kind === 'folder' && column.target !== null && html`<${FolderIcon} look=${d.ctx.looks.get(column.target)} />`}
        ${renaming
          ? html`<${NameInput} value=${column.title} maxLength=${40} onSave=${(name) => { a.renameStage(column.target, name); a.editStage(null); }} onCancel=${() => a.editStage(null)} />`
          : html`<h2 class="column-title" title=${column.title}>${column.title}</h2>`}
        <span class="column-count">${count}</span>
        ${column.hint && html`<span class="column-hint">${column.hint}</span>`}
        ${column.automatic && html`<span class="auto-tag" title="T3 Board files sessions here by itself; cards cannot be moved between these columns">automatic</span>`}
        <span class="spacer"></span>
        ${movableStage && html`
          <button class="icon-btn" title="Column actions" aria-label=${`Actions for column ${column.title}`} aria-haspopup="menu"
            onClick=${(event) => a.openPopover({ kind: 'stage-menu', anchor: below(event.currentTarget), id: column.target, key: `stage-menu:${column.target}` })}>
            <${Icon} name="more" size=${12} />
          </button>`}
        ${!s.phone && html`<button class="icon-btn" title="Collapse column" aria-label=${`Collapse column ${column.title}`} onClick=${() => a.toggleColumn(key)}>
          <${Icon} name="chevron-down" size=${12} />
        </button>`}
      </header>
      <div class="column-body" ref=${bodyRef}>
        ${cards}
        ${target === null && ordered && count > 0 && html`<div class="drop-line" key="drop-line"></div>`}
        ${count === 0 && html`<p class="column-empty">${column.kind === 'lane' ? LANE_HINTS[column.id] ?? hints.lane : hints[column.kind]}</p>`}
      </div>
    </section>`;
}

function AddColumn() {
  const { s, a } = useApp();
  const adding = s.stageEdit?.mode === 'new';
  const [over, setOver] = useState(false);
  const takes = () => dnd.current?.type === 'stage';
  // A stage dropped here becomes the last column.
  const handlers = {
    onDragOver(event) { if (takes()) { event.preventDefault(); if (!over) setOver(true); } },
    onDragLeave() { setOver(false); },
    onDrop(event) { setOver(false); if (takes()) { event.preventDefault(); a.moveStage(dnd.current.id, null); } },
  };
  return html`
    <section class=${cx('column', 'column-add', over && 'is-stage-drop')} ...${handlers}>
      ${adding
        ? html`<${NameInput} placeholder="Column name" maxLength=${40} onSave=${(name) => { a.addStage(name); a.editStage(null); }} onCancel=${() => a.editStage(null)} />`
        : html`<button class="btn btn-quiet" onClick=${() => a.editStage({ mode: 'new' })}><${Icon} name="plus" />Add column</button>`}
    </section>`;
}

// A phone: the column names above the columns (one column per screen, swiped sideways). A tap scrolls to
// that column; the one on screen is lit. Grouped by My stages, "+ Column" adds one (no "Add column" column).
function ColumnStrip({ columnsRef, groupBy }) {
  const { s, d, a } = useApp();
  const [current, setCurrent] = useState(0);
  const stripRef = useRef(null);
  useEffect(() => {
    const el = columnsRef.current;
    if (!el) return undefined;
    let frame = 0;
    const onScroll = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setCurrent(el.clientWidth ? Math.round(el.scrollLeft / el.clientWidth) : 0));
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => { el.removeEventListener('scroll', onScroll); cancelAnimationFrame(frame); };
  }, [columnsRef.current]);
  useEffect(() => {
    stripRef.current?.querySelectorAll('.col-tab')[current]?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [current]);
  const go = (index) => columnsRef.current?.children[index]?.scrollIntoView({ inline: 'start', block: 'nearest', behavior: 'smooth' });
  const adding = s.stageEdit?.mode === 'new';
  return html`
    <nav class="column-strip" ref=${stripRef} aria-label="Columns">
      ${d.columns.map((column, index) => html`
        <button key=${column.id} class=${cx('col-tab', column.kind === 'lane' && `lane-${column.id}`, index === current && 'is-current')}
          aria-current=${index === current ? 'true' : undefined} onClick=${() => go(index)}>
          ${column.kind === 'lane' && html`<span class="dot" aria-hidden="true"></span>`}
          <span class="col-tab-name">${column.title}</span><span class="col-tab-count">${column.threads.length}</span>
        </button>`)}
      ${groupBy === 'stages' && (adding
        ? html`<span class="col-tab col-tab-new"><${NameInput} placeholder="Column name" maxLength=${40} onSave=${(name) => { a.addStage(name); a.editStage(null); }} onCancel=${() => a.editStage(null)} /></span>`
        : html`<button class="col-tab col-tab-add" onClick=${() => a.editStage({ mode: 'new' })}><${Icon} name="plus" size=${14} />Column</button>`)}
    </nav>`;
}

export function Board() {
  const { s, d } = useApp();
  const ref = useRef(null);
  const columnsRef = useRef(null);
  const { groupBy } = s.ui;
  useReveal(ref, s.selectedId, s.revealTick);
  const total = d.columns.reduce((sum, column) => sum + column.threads.length, 0);
  const [title, hint] = emptyWords(s.ui.view, s.query, s.phone);
  return html`
    <div class="board" ref=${ref}>
      ${total === 0 && html`<div class="board-note"><strong>${title}.</strong> ${hint}</div>`}
      ${s.phone && html`<${ColumnStrip} columnsRef=${columnsRef} groupBy=${groupBy} />`}
      <div class="columns" ref=${columnsRef}>
        ${d.columns.map((column) => html`<${Column} key=${column.id} column=${column} groupBy=${groupBy} />`)}
        ${groupBy === 'stages' && !s.phone && html`<${AddColumn} />`}
      </div>
    </div>`;
}
