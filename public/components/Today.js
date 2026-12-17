import { html, useEffect, useRef, useState } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { ClaudeMark, NameInput, StatusTag, TicketMark } from './bits.js';
import { dnd, useDropTarget } from './dnd.js';
import { projectTitle, t3Owned, ticketTone } from '../lib/threads.js';
import { foldTickets, poolMatches } from '../lib/stack.js';
import { longPress, pressJustFired } from './threadEvents.js';

// The Today stack: what to work on today, in order, one at a time. Left the stack, right the pool.
// Drag to reorder, drag from the pool (or from the list onto "Today" in the left bar) to add.

export function Today() {
  const { s, d, a } = useApp();
  const { open, done, pool, openCount, doneCount } = d.today;
  // The task the keys act on, and the one being renamed in place.
  const [focusId, setFocusId] = useState(null);
  const [editingId, setEditingId] = useState(null);
  // The task a new subtask is being written under (its input sits after the task's subtasks).
  const [addingUnder, setAddingUnder] = useState(null);
  // A phone: Stack or Pool on screen (one column), and Reorder mode (↑ ↓ ⇤ ⇥ on every row).
  const [tab, setTab] = useState('stack');
  const [reorder, setReorder] = useState(false);
  // Stack and Pool share one scroller: a switch starts the other list at its top (its head and search showing).
  const phoneRef = useRef(null);
  const switchTab = (next) => {
    if (next === tab) return;
    setTab(next);
    if (phoneRef.current) phoneRef.current.scrollTop = 0;
  };
  const current = open.find((row) => row.item.id === focusId) ?? open[0] ?? null;
  const listRef = useRef(null);
  const state = useRef({});
  state.current = { open, current, editingId, popover: s.popover, addingUnder };

  const rename = (row) => {
    if (!row) return;
    if (row.item.kind === 'todo') { setEditingId(row.item.id); return; }
    if (row.item.kind === 'thread' && row.thread) {
      if (!t3Owned(row.thread)) { a.toast({ text: 'A Claude Code session: its title comes from Claude Code' }); return; }
      if (row.thread.machine?.local === false) { a.toast({ text: 'That session lives on another computer: rename it in T3 Code there' }); return; }
      const el = listRef.current?.querySelector(`[data-task="${CSS.escape(row.item.id)}"]`);
      const box = el?.getBoundingClientRect();
      a.openPopover({ kind: 'rename', anchor: box ? { x: box.left + 40, y: box.bottom + 4, top: box.top - 4 } : {}, id: row.thread.id });
      return;
    }
    a.toast({ text: 'A ticket\'s title comes from Linear: rename it there' });
  };

  // ↑ ↓ (j k) move, Enter or F2 renames, ⌥↑ ⌥↓ reorder, Tab / ⇧Tab indent and outdent, → ← unfold and fold,
  // x or Space ticks off (or back on), o opens, Delete takes it off.
  useEffect(() => {
    const onKey = (event) => {
      const { open: rows, current: row, editingId: editing, popover, addingUnder: adding } = state.current;
      if (editing || adding || popover || event.metaKey || event.ctrlKey) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable) return;
      if (!row) return;
      const index = rows.indexOf(row);
      const go = (step) => { const next = rows[index + step]; if (next) setFocusId(next.item.id); };
      const keys = {
        ArrowDown: () => (event.altKey ? a.stepTask(row.item.id, 1) : go(1)),
        ArrowUp: () => (event.altKey ? a.stepTask(row.item.id, -1) : go(-1)),
        j: () => go(1),
        k: () => go(-1),
        Enter: () => rename(row),
        F2: () => rename(row),
        x: () => a.finishTask(row.item.id, row.open),
        ' ': () => a.finishTask(row.item.id, row.open),
        Tab: () => (event.shiftKey ? a.outdentTask(row.item.id) : a.indentTask(row.item.id)),
        ArrowRight: () => { if (row.folded) a.toggleTaskFold(row.item.id); else if (row.open) setAddingUnder(row.item.id); },
        ArrowLeft: () => { if (row.kids > 0 && !row.folded) a.toggleTaskFold(row.item.id); else if (row.item.parentId) setFocusId(row.item.parentId); },
        o: () => { if (row.thread) a.openInT3(row.thread); else if (row.ticket?.url) a.openOutside(row.ticket.url); },
        Delete: () => a.removeTaskFromToday(row.item.id),
        Backspace: () => a.removeTaskFromToday(row.item.id),
      };
      const run = keys[event.key];
      if (!run) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      run();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Keep the task the keys act on in sight.
  useEffect(() => {
    if (!current) return;
    listRef.current?.querySelector(`[data-task="${CSS.escape(current.item.id)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [current?.item.id]);

  if (s.phone) {
    const poolCount = pool.threads.length + pool.tickets.length;
    return html`
      <div class="today phone-today" ref=${phoneRef}>
        <div class="today-switch" role="tablist" aria-label="Stack or Pool">
          <button class=${cx('today-switch-btn', tab === 'stack' && 'is-on')} role="tab" aria-selected=${tab === 'stack'} onClick=${() => switchTab('stack')}>Stack <span class="count">${openCount}</span></button>
          <button class=${cx('today-switch-btn', tab === 'pool' && 'is-on')} role="tab" aria-selected=${tab === 'pool'} onClick=${() => switchTab('pool')}>Pool <span class="count">${poolCount}</span></button>
        </div>
        ${tab === 'stack' ? html`
          <section class="today-stack" aria-label="Today's tasks">
            <header class="today-head">
              <h2>Stack</h2>
              <span class="today-count">${openCount === 0 ? 'nothing yet' : `${openCount} to do${doneCount ? `, ${doneCount} done` : ''}`}</span>
              <span class="spacer"></span>
              ${open.length > 0 && html`<button class="link-btn today-reorder" aria-pressed=${reorder} onClick=${() => setReorder(!reorder)}>${reorder ? 'Done' : 'Reorder'}</button>`}
            </header>
            <ol class="today-list">
              ${withSubtaskInput(open, addingUnder, (row) => html`<${PhoneTaskRow} key=${row.item.id} row=${row} reorder=${reorder} place=${reorder ? siblingPlace(open, row) : null}
                onAddSubtask=${() => setAddingUnder(row.item.id)} />`,
                (row) => html`<${SubtaskInput} key=${`add-${row.item.id}`} parent=${row} onDone=${() => setAddingUnder(null)} />`)}
              ${open.length === 0 && html`<li class="task-end is-empty">Tap + on a session or ticket in Pool, or write a to-do.</li>`}
            </ol>
            <${AddTodo} />
            ${done.length > 0 && html`
              <div class="today-done">
                <div class="today-sub">Done today</div>
                <ol class="today-list">${done.map((row) => html`<${PhoneTaskRow} key=${row.item.id} row=${row} done=${true} />`)}</ol>
              </div>`}
          </section>` : html`<${Pool} pool=${pool} />`}
      </div>`;
  }

  return html`
    <div class="today">
      <section class="today-stack" aria-label="Today's tasks">
        <header class="today-head">
          <h2>Stack</h2>
          <span class="today-count">${openCount === 0 ? 'nothing yet' : `${openCount} to do${doneCount ? `, ${doneCount} done` : ''}`}</span>
          <span class="today-keys" title="↑ ↓ move · Enter rename · ⌥↑ ⌥↓ reorder · Tab / ⇧Tab make it a subtask or take it out · → add a subtask or unfold · ← fold · x done · o open · Delete take off">↑↓ Enter ⌥↑↓ Tab x</span>
        </header>
        <ol class="today-list" ref=${listRef}>
          ${withSubtaskInput(open, addingUnder, (row, index) => html`<${TaskRow} key=${row.item.id} row=${row} index=${index}
            focused=${current?.item.id === row.item.id} editing=${editingId === row.item.id}
            onFocus=${() => setFocusId(row.item.id)} onRename=${() => { setFocusId(row.item.id); rename(row); }}
            onEditDone=${() => setEditingId(null)} onAddSubtask=${() => setAddingUnder(row.item.id)} />`,
            (row) => html`<${SubtaskInput} key=${`add-${row.item.id}`} parent=${row} onDone=${() => { setAddingUnder(null); setFocusId(row.item.id); }} />`)}
          <${EndDrop} empty=${open.length === 0} />
        </ol>
        <${AddTodo} />
        ${done.length > 0 && html`
          <div class="today-done">
            <div class="today-sub">Done today</div>
            <ol class="today-list">${done.map((row) => html`<${TaskRow} key=${row.item.id} row=${row} done=${true} />`)}</ol>
          </div>`}
      </section>
      <${Pool} pool=${pool} />
    </div>`;
}

// The rows, numbered among the top-level open tasks, with the new-subtask input after the subtasks of `under`.
function withSubtaskInput(rows, under, row, input) {
  const at = under ? rows.findIndex((other) => other.item.id === under) : -1;
  let end = at;
  while (at !== -1 && rows[end + 1] && rows[end + 1].depth > rows[at].depth) end += 1;
  const out = [];
  let top = 0;
  rows.forEach((item, index) => {
    out.push(row(item, item.depth === 0 && item.open ? top++ : null));
    if (index === end) out.push(input(rows[at]));
  });
  return out;
}

// A new subtask under a task: Enter adds it and stays for the next one, Esc or an empty Enter closes.
function SubtaskInput({ parent, onDone }) {
  const { s, a } = useApp();
  const [text, setText] = useState('');
  const ref = useRef(null);
  useEffect(() => { ref.current?.focus(); }, []);
  const add = () => {
    if (!text.trim()) { onDone(); return; }
    a.addSubtask(parent.item.id, text);
    setText('');
  };
  return html`
    <li class="task-sub-add" style=${`--depth: ${parent.depth + 1}`}>
      <form onSubmit=${(event) => { event.preventDefault(); add(); }}>
        <${Icon} name="plus" size=${12} />
        <input ref=${ref} type="text" value=${text} maxLength=${300} enterkeyhint=${s.phone ? 'done' : undefined}
          placeholder=${s.phone ? `A subtask of “${String(parent.title ?? '').slice(0, 40)}”` : `A subtask of “${String(parent.title ?? '').slice(0, 40)}”, Enter adds, Esc closes`}
          aria-label="New subtask" onInput=${(event) => setText(event.currentTarget.value)}
          onKeyDown=${(event) => { event.stopPropagation(); if (event.key === 'Escape') { event.preventDefault(); onDone(); } }}
          onBlur=${() => { if (!text.trim() && !s.phone) onDone(); }} />
        ${s.phone && html`
          <button type="submit" class="btn btn-small" disabled=${!text.trim()} onPointerDown=${(event) => event.preventDefault()}>Add</button>
          <button type="button" class="icon-btn" aria-label="Close" onClick=${() => onDone()}><${Icon} name="close" size=${16} /></button>`}
      </form>
    </li>`;
}

// What a drop on a task does. On its top third: before it, as its sibling (a task, a pool ticket or sessions).
// Lower down: into it, as its last subtask; a single session dropped there on a to-do or ticket with no
// session yet ties it to that session instead. `zone` says which, while the drag is over the task.
const BEFORE_PART = 0.35;

function useTaskDrop(row) {
  const { a } = useApp();
  const [zone, setZone] = useState('before');
  const target = useDropTarget(
    (payload) => ['task', 'pool-ticket', 'threads'].includes(payload.type)
      && payload.id !== row?.item.id && !(payload.type === 'task' && row?.above?.includes(payload.id)),
    (payload, event) => {
      const into = row && zoneOf(event, row) === 'into';
      const beforeId = row?.item.id ?? null;
      if (payload.type === 'task') {
        if (into) a.nestTaskUnder(payload.id, row.item.id);
        else a.moveTaskTo(payload.id, beforeId);
      } else if (payload.type === 'pool-ticket') {
        if (into) a.addTicketToToday(payload.ticketId, null, { parentId: row.item.id });
        else a.addTicketToToday(payload.ticketId, beforeId);
      } else if (into && row.item.kind !== 'thread' && !row.thread && payload.ids.length === 1) {
        a.linkTaskTo(row.item.id, payload.ids[0]);
      } else if (into) {
        a.addSessionsToToday(payload.ids, null, { parentId: row.item.id });
      } else {
        a.addSessionsToToday(payload.ids, beforeId);
      }
    },
  );
  const props = row ? {
    ...target.props,
    onDragOver(event) {
      target.props.onDragOver(event);
      if (event.defaultPrevented) { const next = zoneOf(event, row); if (next !== zone) setZone(next); }
    },
  } : target.props;
  return { over: target.over, zone, props };
}

// A Claude Code session picked on Today, in the pool or in the Now strip: selected and shown in the panel (an overlay
// in a narrow window). A plain select would show nothing there, since the list with its highlighted row is not on screen.
function showClaude(a, thread) {
  a.select(thread.id, { open: false });
  a.openPanel();
}

function zoneOf(event, row) {
  const box = event.currentTarget?.getBoundingClientRect?.();
  if (!box || !row) return 'before';
  return (event.clientY - box.top) / box.height < BEFORE_PART ? 'before' : 'into';
}

function TaskRow({ row, index, done: inDone = false, focused = false, editing = false, onFocus, onRename, onEditDone, onAddSubtask }) {
  const { s, a } = useApp();
  const { item, thread, ticket } = row;
  // Ticked off: in "Done today", or a ticked subtask still shown under its open parent.
  const done = inDone || !row.open;
  const canStart = s.data?.t3?.actions?.ok !== false;
  const drop = useTaskDrop(done ? null : row);
  const ties = !done && item.kind !== 'thread' && !thread && dnd.current?.type === 'threads' && dnd.current.ids.length === 1;
  // The stack is a to-do list: a click on a session opens it in T3 Code, whatever "Click on a session" says
  // (with "panel only" and a narrow window a click here did nothing you could see).
  const open = () => {
    // A Claude Code session has no T3 Code link: the click shows it in the panel (o and the menu copy its resume command).
    if (thread && !t3Owned(thread)) showClaude(a, thread);
    else if (thread) { a.select(thread.id, { open: false }); a.openInT3(thread); }
    else if (ticket?.url) a.openOutside(ticket.url);
  };
  return html`
    <li class=${cx('task', row.now && 'is-now', done && 'is-done', focused && 'is-focused', row.depth > 0 && 'is-sub', drop.over && (drop.zone === 'into' ? (ties ? 'is-tie' : 'is-into') : 'is-drop'))} ...${done ? {} : drop.props}
      style=${`--depth: ${row.depth ?? 0}`}
      data-task=${item.id} onMouseDown=${() => onFocus?.()}
      draggable=${!done} onDragStart=${(event) => dnd.start(event, { type: 'task', id: item.id }, row.title)} onDragEnd=${() => dnd.end()}>
      ${row.kids > 0
        ? html`<button class="task-fold" title=${row.folded ? 'Show the subtasks (→)' : 'Hide the subtasks (←)'} aria-label=${row.folded ? 'Show the subtasks' : 'Hide the subtasks'}
            aria-expanded=${!row.folded} onClick=${(event) => { event.stopPropagation(); a.toggleTaskFold(item.id); }}><${Icon} name=${row.folded ? 'chevron' : 'chevron-down'} size=${12} /></button>`
        : !done ? html`<span class="task-grip" aria-hidden="true"><${Icon} name="grip" size=${12} /></span>` : html`<span class="task-grip"></span>`}
      <button class=${cx('task-check', done && 'is-on')} title=${done ? 'Not done after all' : 'Done'} aria-label=${done ? 'Mark as not done' : 'Mark as done'}
        onClick=${() => a.finishTask(item.id, !done)}>${done && html`<${Icon} name="check" size=${11} />`}</button>
      <span class="task-pos">${done ? '' : row.now ? 'Now' : index == null ? '' : index + 1}</span>
      <span class="task-kind" title=${item.kind === 'todo' ? 'A to-do' : item.kind === 'ticket' ? 'A Linear ticket' : thread && !t3Owned(thread) ? 'A Claude Code session' : 'A session'}>
        ${item.kind === 'ticket' ? html`<${TicketMark} tone=${ticketTone(ticket)} />` : item.kind === 'todo'
          ? html`<button class="task-edit" title="Rename (Enter)" aria-label="Rename this to-do" disabled=${done} onClick=${() => onRename?.()}><${Icon} name="edit" size=${12} /></button>`
          : thread && !t3Owned(thread) ? html`<span class="claude-mark"><${Icon} name="claude" size=${12} /></span>` : html`<${Icon} name="monitor" size=${12} />`}
      </span>
      ${editing ? html`
        <div class="task-main is-editing">
          <${NameInput} value=${item.text ?? ''} maxLength=${300} placeholder="What is the task?"
            onSave=${(text) => { a.renameTask(item.id, text); onEditDone?.(); }} onCancel=${() => onEditDone?.()} />
        </div>` : html`
      <button class="task-main" onClick=${open} onDblClick=${item.kind === 'todo' && !done ? (event) => { event.preventDefault(); onRename?.(); } : undefined}
        disabled=${!thread && !ticket?.url && item.kind !== 'todo'} title=${thread && !t3Owned(thread) ? 'Show the Claude Code session' : thread ? 'Open the session in T3 Code' : ticket?.url ? 'Open the ticket in Linear' : item.kind === 'todo' ? 'Double-click or Enter to rename' : ''}>
        <span class="task-title">${row.title}</span>
        <span class="task-meta">
          ${thread && html`<${StatusTag} thread=${thread} compact=${true} />`}
          ${thread && item.kind !== 'thread' && html`<span class="task-tied">${thread.title}</span>`}
          ${!done && !thread && item.kind !== 'thread' && html`<span class="task-hint">no session yet${item.kind === 'todo' || item.kind === 'ticket' ? ': start one, or drop one here' : ''}</span>`}
          ${row.fromYesterday && html`<span class="task-old" title="Still open from an earlier day">from yesterday</span>`}
          ${row.kids > 0 && html`<span class=${cx('task-kids', row.kidsDone === row.kids && 'is-all')} title=${`${row.kidsDone} of ${row.kids} subtasks done`}>${row.kidsDone}/${row.kids}</span>`}
        </span>
      </button>`}
      <span class="task-actions">
        ${!done && !thread && item.kind !== 'thread' && html`
          <button class="icon-btn task-start" title=${canStart ? 'Start a new session in T3 Code for this task' : 'T3 Code is not reachable'} aria-label="Start a session for this task"
            disabled=${!canStart} onClick=${(event) => a.openPopover({ kind: 'start', anchor: below(event.currentTarget), taskId: item.id, text: row.title, title: row.title })}>
            <${Icon} name="play" size=${12} /><span class="task-start-word">Start session</span>
          </button>`}
        ${thread && item.kind !== 'thread' && item.threadId && html`
          <button class="icon-btn" title="Untie the session" aria-label="Untie the session" onClick=${() => a.linkTaskTo(item.id, null)}><${Icon} name="close" size=${11} /></button>`}
        ${!done && onAddSubtask && html`<button class="icon-btn" title="Add a subtask (→)" aria-label="Add a subtask" onClick=${() => onAddSubtask()}><${Icon} name="plus" size=${12} /></button>`}
        <button class="icon-btn" title="Take off Today" aria-label="Take off Today" onClick=${() => a.removeTaskFromToday(item.id)}><${Icon} name="trash" size=${12} /></button>
      </span>
    </li>`;
}

// A task on a phone: the check, the title (in full) and the meta line (with ▶ Start), and ⋯ for everything
// else (the task menu sheet); in Reorder mode ↑ ↓ ⇤ ⇥ instead of ⋯. A long press opens the menu too.
// Where a task sits among the open tasks with the same parent (as TaskMenu counts it): Reorder mode greys out
// ↑ and ⇥ on the first one and ↓ on the last, since those moves do nothing.
function siblingPlace(open, row) {
  const parentId = row.item.parentId ?? null;
  const siblings = open.filter((other) => other.open && (other.item.parentId ?? null) === parentId);
  const at = siblings.findIndex((other) => other.item.id === row.item.id);
  return { first: at <= 0, last: at === -1 || at === siblings.length - 1 };
}

function PhoneTaskRow({ row, done: inDone = false, reorder = false, place = null, onAddSubtask }) {
  const { s, a } = useApp();
  const { item, thread, ticket } = row;
  const done = inDone || !row.open;
  const canStart = s.data?.t3?.actions?.ok !== false;
  const menu = () => a.openPopover({ kind: 'task-menu', id: item.id, title: row.title, key: `task-menu:${item.id}`, onAddSubtask });
  const hasMenu = !inDone;
  const open = () => {
    if (pressJustFired()) return;
    if (thread) { a.select(thread.id, { open: false }); a.openPanel(); }
    else if (ticket?.url) a.openOutside(ticket.url);
    else if (hasMenu) menu();
  };
  const press = hasMenu ? longPress(menu) : {};
  return html`
    <li class=${cx('task', 'phone-task', row.now && !done && 'is-now', done && 'is-done', row.depth > 0 && 'is-sub')}
      style=${`--depth: ${row.depth ?? 0}`} data-task=${item.id} draggable=${false} ...${press}
      onContextMenu=${(event) => event.preventDefault()}>
      ${row.kids > 0 && html`<button class="task-fold" aria-label=${row.folded ? 'Show the subtasks' : 'Hide the subtasks'} aria-expanded=${!row.folded}
        onClick=${(event) => { event.stopPropagation(); a.toggleTaskFold(item.id); }}><${Icon} name=${row.folded ? 'chevron' : 'chevron-down'} size=${14} /></button>`}
      <button class=${cx('task-check', done && 'is-on')} aria-label=${done ? 'Mark as not done' : 'Mark as done'}
        onClick=${() => a.finishTask(item.id, !done)}>${done && html`<${Icon} name="check" size=${13} />`}</button>
      <div class="task-main">
        <button class="task-title" onClick=${open} disabled=${inDone && !thread && !ticket?.url}>${row.title}</button>
        <span class="task-meta">
          ${row.now && !done && html`<span class="task-now">Now</span>`}
          ${item.kind === 'ticket' && html`<${TicketMark} tone=${ticketTone(ticket)} />`}
          <${ClaudeMark} thread=${thread} />
          ${thread && html`<${StatusTag} thread=${thread} compact=${true} />`}
          ${thread && item.kind !== 'thread' && html`<span class="task-tied">${thread.title}</span>`}
          ${!done && !thread && item.kind !== 'thread' && html`<span class="task-hint">no session yet</span>`}
          ${row.fromYesterday && html`<span class="task-old">from yesterday</span>`}
          ${row.kids > 0 && html`<button class=${cx('task-kids', row.kidsDone === row.kids && 'is-all')} aria-label=${`${row.kidsDone} of ${row.kids} subtasks done. ${row.folded ? 'Show' : 'Hide'} them.`}
            onClick=${(event) => { event.stopPropagation(); a.toggleTaskFold(item.id); }}>${row.kidsDone}/${row.kids}</button>`}
          ${!done && row.depth === 0 && !thread && item.kind !== 'thread' && html`
            <button class="chip task-start-chip" disabled=${!canStart}
              onClick=${(event) => { event.stopPropagation(); if (!canStart) { a.toast({ text: 'T3 Code is not reachable' }); return; } a.openPopover({ kind: 'start', taskId: item.id, text: row.title, title: row.title }); }}>
              <${Icon} name="play" size=${11} />Start
            </button>`}
        </span>
      </div>
      ${reorder && !done ? html`
        <span class="task-reorder">
          <button class="icon-btn" aria-label="Move up" disabled=${place?.first} onClick=${() => a.stepTask(item.id, -1)}><${Icon} name="arrow-up" size=${16} /></button>
          <button class="icon-btn" aria-label="Move down" disabled=${place?.last} onClick=${() => a.stepTask(item.id, 1)}><${Icon} name="arrow-down" size=${16} /></button>
          ${item.parentId && html`<button class="icon-btn" aria-label="Move out of its parent" onClick=${() => a.outdentTask(item.id)}><${Icon} name="arrow-left" size=${16} /></button>`}
          <button class="icon-btn" aria-label="Make it a subtask of the task above" disabled=${place?.first} onClick=${() => a.indentTask(item.id)}><${Icon} name="arrow-right" size=${16} /></button>
        </span>`
      : hasMenu && html`<button class="icon-btn task-more" aria-label="Task actions" aria-haspopup="dialog" onClick=${menu}><${Icon} name="more" size=${18} /></button>`}
    </li>`;
}

// The space under the last task: a drop there goes to the end.
function EndDrop({ empty }) {
  const drop = useTaskDrop(null);
  return html`
    <li class=${cx('task-end', drop.over && 'is-drop', empty && 'is-empty')} ...${drop.props}>
      ${empty ? 'Drag a ticket or session here, press w on a session in a list, or write a to-do below.' : ''}
    </li>`;
}

function AddTodo() {
  const { s, a } = useApp();
  const [text, setText] = useState('');
  const add = () => { a.addTodo(text); setText(''); };
  return html`
    <form class="today-add" onSubmit=${(event) => { event.preventDefault(); add(); }}>
      <${Icon} name="plus" size=${12} />
      <input type="text" value=${text} maxLength=${300} placeholder=${s.phone ? 'A to-do, or a ticket id' : 'Add a to-do, or a ticket id like ABC-123'} aria-label="Add a to-do" enterkeyhint=${s.phone ? 'done' : undefined}
        onInput=${(event) => setText(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />
      <button class="btn btn-small" type="submit" disabled=${!text.trim()}>Add</button>
    </form>`;
}

const POOL_SESSIONS = 12;
const POOL_TICKETS = 10;

function PoolTicket({ ticket }) {
  const { s, a } = useApp();
  return html`
    <li class="pool-item" draggable=${!s.phone}
      onDragStart=${(event) => dnd.start(event, { type: 'pool-ticket', ticketId: ticket.id }, `${ticket.id} ${ticket.title ?? ''}`)} onDragEnd=${() => dnd.end()}>
      <span class="task-kind"><${TicketMark} tone=${ticketTone(ticket)} /></span>
      <a class="pool-title" href=${ticket.url || undefined} target="_blank" rel="noopener noreferrer" title=${`${ticket.id} · ${ticket.stateName ?? ''}\n${ticket.title ?? ''}`}>
        <span class="pool-id">${ticket.id}</span> ${ticket.title}
      </a>
      <span class="pool-state">${ticket.stateName ?? ''}</span>
      <button class="icon-btn" title="Add to Today" aria-label=${`Add ${ticket.id} to Today`} onClick=${() => a.addTicketToToday(ticket.id)}><${Icon} name="plus" size=${12} /></button>
    </li>`;
}

// Several tickets with the same start of title, folded into one row that opens on click.
function TicketFold({ fold }) {
  const [open, setOpen] = useState(false);
  return html`
    <li class="pool-fold">
      <button class="pool-fold-head" aria-expanded=${open} onClick=${() => setOpen(!open)} title="Tickets with the same start of title">
        <${Icon} name=${open ? 'chevron-down' : 'chevron'} size=${11} />
        <span class="pool-fold-count">${fold.tickets.length} tickets</span>
        <span class="pool-title">${fold.title}…</span>
      </button>
      ${open && html`<ul class="pool-list">${fold.tickets.map((ticket) => html`<${PoolTicket} key=${ticket.id} ticket=${ticket} />`)}</ul>`}
    </li>`;
}

function Pool({ pool }) {
  // A double-click on a session opens it in T3 Code, unless the click before it already did ("Click on a session").
  const { s, a, d } = useApp();
  const [allSessions, setAllSessions] = useState(false);
  const [allTickets, setAllTickets] = useState(false);
  const [query, setQuery] = useState('');
  const sessions = pool.threads.filter((thread) => poolMatches(`${thread.title} ${projectTitle(thread, d.ctx)} ${thread.branch ?? ''}`, query));
  const tickets = pool.tickets.filter((ticket) => poolMatches(`${ticket.id} ${ticket.title} ${ticket.stateName ?? ''}`, query));
  const folds = foldTickets(tickets);
  const shownSessions = allSessions || query ? sessions : sessions.slice(0, POOL_SESSIONS);
  const shownFolds = allTickets || query ? folds : folds.slice(0, POOL_TICKETS);
  return html`
    <section class="today-pool" aria-label="Pool: sessions and tickets to pull from">
      <header class="today-head"><h2>Pool</h2><span class="today-count">${s.phone ? 'Tap + to add to the stack.' : 'drag onto the stack, or +'}</span></header>
      <input class="pool-search" type="search" value=${query} placeholder="Find a session or ticket" aria-label="Find in the pool" enterkeyhint=${s.phone ? 'search' : undefined}
        onInput=${(event) => setQuery(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />

      <div class="today-sub">Open sessions <span class="count">${sessions.length}</span></div>
      ${sessions.length === 0 && html`<p class="hint pool-empty">${query ? 'No session matches.' : 'Every open session is on the stack.'}</p>`}
      <ul class="pool-list">
        ${shownSessions.map((thread) => html`
          <li key=${thread.id} class="pool-item" draggable=${!s.phone}
            onDragStart=${(event) => dnd.start(event, { type: 'threads', ids: [thread.id] }, thread.title)} onDragEnd=${() => dnd.end()}>
            <span class="task-kind"><${StatusTag} thread=${thread} compact=${true} /></span>
            <button class="pool-title" title=${t3Owned(thread) ? 'Open the session (double-click: in T3 Code)' : 'Show the Claude Code session (double-click: copy its resume command)'} onClick=${() => (t3Owned(thread) ? a.clickSession(thread) : showClaude(a, thread))}
              onDblClick=${() => { if ((s.ui.clickAction ?? 'both') === 'panel' || !t3Owned(thread)) a.openInT3(thread); }}><${ClaudeMark} thread=${thread} />${thread.title || 'Untitled session'}</button>
            <button class="icon-btn" title="Add to Today (w)" aria-label=${`Add ${thread.title} to Today`} onClick=${() => a.addSessionsToToday([thread.id])}><${Icon} name="plus" size=${12} /></button>
          </li>`)}
      </ul>
      ${!query && sessions.length > POOL_SESSIONS && html`
        <button class="rail-more" onClick=${() => setAllSessions(!allSessions)}>${allSessions ? 'Show fewer' : `Show all ${sessions.length}`}</button>`}

      <div class="today-sub">My Linear tickets <span class="count">${tickets.length}</span></div>
      ${tickets.length === 0 && html`<p class="hint pool-empty">${query ? 'No ticket matches.' : 'No open tickets assigned to you (or Linear has not answered yet).'}</p>`}
      <ul class="pool-list">
        ${shownFolds.map((fold) => (fold.tickets.length > 1
          ? html`<${TicketFold} key=${fold.key} fold=${fold} />`
          : html`<${PoolTicket} key=${fold.key} ticket=${fold.tickets[0]} />`))}
      </ul>
      ${!query && folds.length > POOL_TICKETS && html`
        <button class="rail-more" onClick=${() => setAllTickets(!allTickets)}>${allTickets ? 'Show fewer' : `Show all ${tickets.length}`}</button>`}
    </section>`;
}

/** The strip at the top of the left bar: the task being worked on now, and how many are left. */
export function NowStrip() {
  const { d, a } = useApp();
  const { open } = d.today;
  if (open.length === 0) return null;
  const row = open[0];
  const go = () => {
    if (row.thread && !t3Owned(row.thread)) showClaude(a, row.thread);
    else if (row.thread) a.clickSession(row.thread);
    else a.setView({ type: 'smart', id: 'today' });
  };
  return html`
    <div class="now-strip">
      <button class="now-main" title=${row.thread ? `Now: ${row.title}. Click to open it.` : `Now: ${row.title}`} onClick=${go}>
        <span class="now-label">Now</span>
        <span class="now-title"><${ClaudeMark} thread=${row.thread} />${row.title}</span>
      </button>
      <button class="now-count" title="Today's stack" onClick=${() => a.setView({ type: 'smart', id: 'today' })}>1/${open.length}</button>
      <button class="icon-btn" title="Done: on to the next one" aria-label="Done" onClick=${() => a.finishTask(row.item.id)}><${Icon} name="check" size=${12} /></button>
    </div>`;
}
