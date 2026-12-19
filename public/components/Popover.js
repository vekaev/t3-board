import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { api } from '../api.js';
import { CopyForAgent, FolderIcon, Markdown, TicketMark, folderColor, tagStyle } from './bits.js';
import { notesFor } from '../lib/optimistic.js';
import { promptList, promptPreview } from '../lib/prompts.js';
import { FOLDER_COLORS, canCreateIn, flattenTree, folderPathLabel, placeFolder } from '../lib/folders.js';
import { DEFAULT_RAIL_VIEWS, SMART_VIEWS, isSettled, livesOn, moveRailView, prStatusLines, prTone, prWords, previewWords, projectTitle, settleState, stageOf, t3Owned, ticketTone } from '../lib/threads.js';
import { nestTargets, phoneKind, sheetCloseWord, sheetTitle, stepBefore, tagNeighbours } from '../lib/phone.js';
import { poolMatches } from '../lib/stack.js';
import { EMOJI_CHOICES, NO_EMOJI, cleanEmoji, guessEmoji, tagLooks } from '../lib/tagLook.js';
import { agoLabel, fullTime, reminderPresets, timeLabel, toLocalInput, whenLabel } from '../lib/time.js';
import { boardStatus } from '../lib/status.js';
import { appVersion, bugContext, imageFiles, readScreenshot } from '../lib/bugReport.js';
import { installState, onInstallChange, promptInstall } from '../lib/install.js';
import { ProjectFilter, ViewOptions } from './Toolbar.js';
import { IMPORTANCE, QUADRANTS, deadlinePresets, dueLabel, priorityOf } from '../lib/priority.js';

// ---------- generic menu ----------

// A list that opens beside a menu item on hover (or →), and turns to the left when there is no room on the right.
function SubMenu({ children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const margin = 8;
    const item = el.parentElement.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    if (item.right + box.width > window.innerWidth - margin) el.classList.add('to-left');
    const overBottom = item.top + box.height - (window.innerHeight - margin);
    if (overBottom > 0) el.style.top = `${-Math.min(overBottom, item.top - margin)}px`;
  }, []);
  return html`<div class="popover menu-flyout" ref=${ref}>${children}</div>`;
}

function Menu({ items, label }) {
  const { s, a } = useApp();
  const ref = useRef(null);
  const [open, setOpen] = useState(null);
  // A phone: no focus ring on the first item, and no list beside an item (a tap opens it as a sheet).
  useEffect(() => { if (!s.phone) ref.current?.querySelector('.menu-item:not([disabled])')?.focus(); }, []);
  const onKeyDown = (event) => {
    if (event.target.closest('.menu-flyout')) {
      if (event.key === 'ArrowLeft') { event.preventDefault(); const at = open; setOpen(null); ref.current.querySelectorAll('.menu-item')[at]?.focus(); }
      return;
    }
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
    if (event.key === 'ArrowRight' && event.target.dataset.sub) {
      event.preventDefault();
      setOpen(Number(event.target.dataset.index));
      setTimeout(() => ref.current?.querySelector('.menu-flyout button:not([disabled])')?.focus(), 0);
      return;
    }
    if (!step) return;
    event.preventDefault();
    const buttons = [...ref.current.querySelectorAll('.menu-item:not([disabled])')];
    const index = buttons.indexOf(document.activeElement);
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
  };
  let at = -1;
  return html`
    <div class="menu" role="menu" aria-label=${label} ref=${ref} onKeyDown=${onKeyDown}>
      ${items.filter(Boolean).map((item, index) => {
        if (item.separator) return html`<div class="menu-sep" key=${index} role="separator"></div>`;
        at += 1;
        const mine = at;
        const sub = item.submenu && !item.disabled && !s.phone;
        const button = html`
          <button key=${index} class=${cx('menu-item', item.danger && 'is-danger', sub && open === mine && 'is-open')} role="menuitem" disabled=${item.disabled} title=${item.title}
            data-index=${mine} data-sub=${sub ? '1' : undefined} aria-haspopup=${sub ? 'menu' : undefined} aria-expanded=${sub ? open === mine : undefined}
            onMouseEnter=${() => setOpen(sub ? mine : null)}
            onClick=${() => { if (!item.keepOpen) a.closePopover(); item.run(); }}>
            ${item.icon ? html`<${Icon} name=${item.icon} />` : html`<span class="menu-gap"></span>`}
            <span class="menu-label">${item.label}</span>
            ${item.note && html`<span class="menu-note">${item.note}</span>`}
            ${item.checked && html`<${Icon} name="check" size=${12} />`}
            ${item.hint && html`<kbd>${item.hint}</kbd>`}
            ${sub && html`<${Icon} name="chevron" size=${12} class="menu-more" />`}
          </button>`;
        return sub
          ? html`<div class="menu-sub" key=${index}>${button}${open === mine && html`<${SubMenu}>${item.submenu()}<//>`}</div>`
          : button;
      })}
    </div>`;
}

// ---------- what each popover shows ----------

function ThreadMenu({ spec }) {
  const { s, d, a } = useApp();
  const thread = d.ctx.threadsById.get(spec.id);
  if (!thread) return null;
  const ids = a.actingIds(thread.id);
  const many = ids.length > 1;
  const hidden = ids.every((id) => d.ctx.board.threads[id]?.hidden);
  const settled = ids.every((id) => { const t = d.ctx.threadsById.get(id); return t && isSettled(t); });
  const elsewhere = ids.some((id) => d.ctx.threadsById.get(id)?.machine?.local === false);
  const canAct = s.data?.t3?.actions?.ok !== false && !elsewhere;
  // Claude Code sessions are only read: T3 Code's own actions (send, rename, pin, open) are left out for them.
  // Settle works for them too: the board keeps that mark in its own data (settleState / settleBy).
  const t3 = ids.every((id) => t3Owned(d.ctx.threadsById.get(id)));
  // Another computer's T3 Code sessions settle there, through its sender (`machines[].settle`); the note says why not.
  const settle = settleState(ids.map((id) => d.ctx.threadsById.get(id)), s.data?.t3?.actions?.ok !== false, s.data?.machines);
  const settleWord = settled ? 'Unsettle' : 'Settle';
  // Pinned in T3 Code: all of them are, so the item unpins; otherwise it pins.
  const pinned = ids.every((id) => d.ctx.threadsById.get(id)?.pinned);
  const starred = ids.every((id) => d.ctx.board.threads[id]?.starredAt);
  // In a tag's view, offer to take that tag away from sessions that carry it itself.
  const viewNode = s.ui.view.type === 'folder' ? d.ctx.tree.byId.get(s.ui.view.id) : null;
  const viewTag = viewNode && ids.every((id) => (d.ctx.foldersOf.get(id) ?? []).includes(viewNode.id)) ? viewNode : null;
  const reopen = (kind) => () => a.openPopover({ kind, anchor: spec.anchor, ids });
  const why = canAct ? null : elsewhere ? 'on another computer' : 'T3 Code not reachable';
  // A phone: a long press on a card of a stage column brings the card's order with it, for Move up / Move down.
  const column = s.phone && !many ? spec.column : null;
  const up = column ? stepBefore(column.ids, thread.id, -1) : undefined;
  const down = column ? stepBefore(column.ids, thread.id, 1) : undefined;
  const onPage = s.phone && spec.key === 'dock-more';
  const farMac = many ? null : livesOn(thread, d.viewer, s.phone);
  return html`<${Menu} label="Session actions" items=${[
    // A phone has no ⌥-click: select mode starts here, with this session ticked.
    // On the session page itself (its More button) neither Select nor Show details makes sense: the page covers the list.
    s.phone && !onPage && { label: 'Select', icon: 'check', run: () => a.startSelecting(ids) },
    // Settle first (asked for on 2026-11-25): the most used action.
    {
      label: many ? `${settleWord} ${ids.length} sessions` : settleWord, icon: settled ? 'undo' : 'check-circle', hint: 'e',
      disabled: !settle.ok, note: settle.why, title: settle.ok ? undefined : settle.why, run: () => a.toggleSettle(ids),
    },
    { label: starred ? (many ? `Take the star off ${ids.length}` : 'Take the star off') : (many ? `Star ${ids.length} sessions` : 'Star: keep at the top'), icon: 'star', hint: 's', run: () => a.setStarred(ids, !starred) },
    t3 && { label: many ? `Send to ${ids.length} agents…` : 'Send to the agent…', icon: 'bot', hint: 'a', disabled: !canAct, note: why, run: () => a.openPopover({ kind: 'send', anchor: spec.anchor, ids }),
      // On hover the ready commands open beside the item, so a click on one sends it straight away.
      submenu: () => html`<${SendBox} spec=${{ ids }} />` },
    t3 && !many && { label: 'Rename…', icon: 'edit', hint: 'F2', disabled: !canAct, note: why, run: () => a.openPopover({ kind: 'rename', anchor: spec.anchor, id: thread.id }) },
    t3 && { label: many ? `New titles from T3 Code for ${ids.length}` : 'New title from T3 Code', icon: 'refresh', disabled: !canAct, note: why, run: () => a.retitleSessions(ids) },
    t3 && { label: pinned ? (many ? `Unpin ${ids.length} in T3 Code` : 'Unpin in T3 Code') : (many ? `Pin ${ids.length} in T3 Code` : 'Pin in T3 Code'), icon: 'pin', disabled: !canAct, note: why, run: () => a.setPinned(ids, !pinned) },
    { separator: true },
    t3 && !many && !s.phone && { label: 'Open in T3 Code', icon: 'open', hint: 'o', run: () => a.openInT3(thread) },
    // A Claude Code chat opens only on the Mac it lives on (canOpenHere); seen from another Mac, the menu says where,
    // and copying the resume command (for Terminal there) comes first.
    !t3Owned(thread) && !many && !s.phone && !farMac && { label: 'Open in Claude', icon: 'open', hint: 'o', disabled: !thread.openUrl, run: () => a.openInT3(thread) },
    !t3Owned(thread) && !many && farMac && { label: `On ${farMac}`, icon: 'monitor', disabled: true, note: 'open it there' },
    !t3Owned(thread) && !many && { label: 'Copy resume command', icon: 'copy', run: () => a.copyResume(thread) },
    !many && !onPage && { label: 'Show details', icon: 'note', hint: '↵', run: () => { a.select(thread.id); a.openPanel(); } },
    !many && !onPage && { separator: true },
    { label: many ? `Tag ${ids.length} sessions…` : 'Tags…', icon: 'tag', hint: 't', run: reopen('folders') },
    viewTag && { label: many ? `Remove ${ids.length} from “${viewTag.folder.name}”` : `Remove from “${viewTag.folder.name}”`, icon: 'close', run: () => a.removeTag(ids, viewTag.id) },
    { label: many ? `Set stage for ${ids.length} sessions…` : 'Set stage…', icon: 'layers', run: reopen('stages') },
    up !== undefined && { label: 'Move up', icon: 'arrow-up', run: () => a.dropOnStage([thread.id], column.stageId, up, column.threads) },
    down !== undefined && { label: 'Move down', icon: 'arrow-down', run: () => a.dropOnStage([thread.id], column.stageId, down, column.threads) },
    { label: many ? `Add ${ids.length} sessions to Today` : 'Add to Today', icon: 'layers', hint: 'w', run: () => a.addSessionsToToday(ids) },
    !many && { label: 'Add a note', icon: 'edit', hint: 'n', run: () => { a.select(thread.id); a.focusNote(); } },
    { label: many ? `Priority for ${ids.length} sessions…` : 'Priority and deadline…', icon: 'flag', hint: 'p', run: reopen('priority') },
    { label: many ? `Remind me about ${ids.length} sessions…` : 'Remind me…', icon: 'bell', hint: 'r', run: reopen('remind') },
    { separator: true },
    { label: hidden ? (many ? `Unhide ${ids.length} sessions` : 'Unhide') : (many ? `Hide ${ids.length} sessions` : 'Hide'), icon: hidden ? 'eye' : 'eye-off', run: () => a.setHidden(ids, !hidden) },
  ]} />`;
}

function FolderMenu({ spec }) {
  const { s, d, a } = useApp();
  const node = d.ctx.tree.byId.get(spec.id);
  if (!node) return null;
  // A phone cannot drag tags: Move into…, Move up and Move down stand in for it.
  const near = s.phone ? tagNeighbours(d.ctx.tree, node.id) : { prev: null, next: null };
  const into = s.phone && flattenTree(d.ctx.tree).some((other) => other.id !== node.parentId && placeFolder(d.ctx.tree, node.id, other.id, 'inside').ok);
  const newSub = () => { if (s.ui.collapsedFolders.includes(node.id)) a.toggleFolderCollapsed(node.id); a.editFolder({ mode: 'new', parentId: node.id }); };
  return html`<${Menu} label=${`Actions for tag ${node.folder.name}`} items=${[
    { label: 'New subtag', icon: 'plus', disabled: !canCreateIn(d.ctx.tree, node.id), run: s.phone ? newSub : () => a.editFolder({ mode: 'new', parentId: node.id }) },
    { label: 'Rename', icon: 'edit', run: () => a.editFolder({ mode: 'rename', id: node.id }) },
    { label: 'Colour and emoji…', icon: 'sun', run: () => a.openPopover({ kind: 'look', anchor: spec.anchor, id: node.id }) },
    into && { label: 'Move into…', icon: 'arrow-right', run: () => a.openPopover({ kind: 'tag-into', id: node.id }) },
    near.prev && { label: 'Move up', icon: 'arrow-up', run: () => a.placeTag(node.id, near.prev, 'before') },
    near.next && { label: 'Move down', icon: 'arrow-down', run: () => a.placeTag(node.id, near.next, 'after') },
    node.parentId !== null && { label: 'Move to top level', icon: 'arrow-left', run: () => a.moveFolder(node.id, null) },
    { separator: true },
    { label: 'Delete tag', icon: 'trash', danger: true, run: () => a.deleteFolder(node.id) },
  ]} />`;
}

function StageMenu({ spec }) {
  const { d, a } = useApp();
  const stages = d.ctx.board.stages;
  const index = stages.findIndex((stage) => stage.id === spec.id);
  if (index === -1) return null;
  return html`<${Menu} label="Column actions" items=${[
    { label: 'Rename', icon: 'edit', run: () => a.editStage({ mode: 'rename', id: spec.id }) },
    { label: 'Move left', icon: 'arrow-left', disabled: index === 0, run: () => a.stepStage(spec.id, -1) },
    { label: 'Move right', icon: 'arrow-right', disabled: index === stages.length - 1, run: () => a.stepStage(spec.id, 1) },
    { separator: true },
    { label: 'Remove column', icon: 'trash', danger: true, run: () => a.removeStage(spec.id) },
  ]} />`;
}

function StagePicker({ spec }) {
  const { d, a } = useApp();
  const ids = spec.ids ?? [];
  const current = new Set(ids.map((id) => {
    const thread = d.ctx.threadsById.get(id);
    return thread ? stageOf(thread, d.ctx) : null;
  }));
  const only = current.size === 1 ? [...current][0] : undefined;
  const stages = [{ id: null, name: 'Inbox' }, ...d.ctx.board.stages];
  return html`<${Menu} label="Set stage" items=${stages.map((stage) => ({
    label: stage.name, icon: stage.id === null ? 'inbox' : 'layers', checked: only === stage.id, run: () => a.setStage(ids, stage.id),
  }))} />`;
}

function RemindPicker({ spec }) {
  const { s, a } = useApp();
  const ids = spec.ids ?? [];
  const now = Date.now();
  const current = ids.map((id) => a.remindAtOf(id)).filter(Boolean);
  const [custom, setCustom] = useState(false);
  const [value, setValue] = useState(toLocalInput(now + 24 * 3600000));
  const pick = (at) => { a.closePopover(); a.setReminder(ids, at); };
  const customMs = Date.parse(value);
  const customOk = Number.isFinite(customMs) && customMs > now;
  return html`
    <div class="remind-picker" role="dialog" aria-label="Remind me">
      <div class="picker-head">${ids.length > 1 ? `Remind me about ${ids.length} sessions` : 'Remind me to check'}</div>
      ${current.length > 0 && html`<p class="hint remind-now">Set for ${whenLabel(current[0], s.now)}${current.length > 1 ? ' (and others)' : ''}</p>`}
      ${!custom && html`
        <div class="picker-list">
          ${reminderPresets(now).map((preset) => html`
            <button key=${preset.id} class="menu-item" onClick=${() => pick(preset.at)}>
              <${Icon} name="clock" /><span class="menu-label">${preset.label}</span><span class="menu-note">${whenLabel(preset.at, now)}</span>
            </button>`)}
          <button class="menu-item" onClick=${() => setCustom(true)}>
            <${Icon} name="edit" /><span class="menu-label">Pick a day and time…</span>
          </button>
          ${current.length > 0 && html`
            <div class="menu-sep" role="separator"></div>
            <button class="menu-item" onClick=${() => pick(null)}>
              <${Icon} name="close" /><span class="menu-label">${current.length > 1 ? 'Clear reminders' : 'Clear reminder'}</span>
            </button>`}
        </div>`}
      ${custom && html`
        <div class="remind-custom">
          <input type="datetime-local" value=${value} min=${toLocalInput(now)} aria-label="Day and time"
            ref=${(el) => el && !el.dataset.focused && (el.dataset.focused = '1', el.focus())}
            onInput=${(event) => setValue(event.currentTarget.value)}
            onKeyDown=${(event) => { if (event.key === 'Enter' && customOk) { event.preventDefault(); pick(customMs); } }} />
          <div class="picker-foot">
            <button class="btn btn-small btn-primary" disabled=${!customOk} onClick=${() => pick(customMs)}>Set reminder</button>
            <button class="btn btn-small btn-quiet" onClick=${() => setCustom(false)}>Back</button>
          </div>
        </div>`}
    </div>`;
}

// The notes of a session, newest first, from the note count on a row or card.
function NotesCard({ spec }) {
  const { d, a } = useApp();
  const notes = notesFor(d.ctx.board, spec.threadId);
  if (notes.length === 0) return null;
  return html`
    <div class="notes-card" role="dialog" aria-label="Notes">
      <div class="picker-head">Notes</div>
      <ul>
        ${notes.slice(0, 5).map((note) => html`
          <li key=${note.id} class=${cx('notes-card-item', note.done && 'is-done')}>
            <${Markdown} text=${note.text.length > 600 ? `${note.text.slice(0, 600)}…` : note.text} />
            <span class="notes-card-time">${note.done ? 'done · ' : ''}${timeLabel(note.updatedAt ?? note.createdAt)}</span>
          </li>`)}
      </ul>
      <div class="picker-foot">
        ${notes.length > 5 && html`<span class="hint">${notes.length - 5} more</span>`}
        <span class="spacer"></span>
        <button class="btn btn-small" onClick=${() => { a.closePopover(); a.select(spec.threadId); a.openPanel(); }}>Open the notes</button>
      </div>
    </div>`;
}

// "Send to the agent…": the owner's ready commands (a click sends at once; hovering shows what is sent),
// and a line for a message of their own. Goes through T3 Code's own `t3 thread send`; a busy session gets
// it as its next turn. A Codex session gets `$command` for `/command` (see commandFor).
function SendBox({ spec }) {
  const { s, d, a } = useApp();
  const ids = spec.ids ?? [];
  const list = promptList(d.ctx.board);
  const [text, setText] = useState('');
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [sending, setSending] = useState(false);
  const plain = (items) => items.map(({ id, title, text: body }) => ({ id, title, text: body }));
  const send = async (message) => {
    if (!message.trim() || sending) return;
    setSending(true);
    const ok = await a.sendToAgents(ids, message);
    setSending(false);
    if (ok) a.closePopover();
  };
  const saveNew = () => {
    const title = name.replace(/\s+/g, ' ').trim();
    if (!title || !text.trim()) return;
    a.savePrompts([...plain(list), { id: `p_${Math.random().toString(36).slice(2, 10)}`, title: title.slice(0, 60), text: text.trim() }]);
    setNaming(false); setName('');
  };
  const remove = (id) => a.savePrompts(plain(list).filter((item) => item.id !== id));
  return html`
    <div class="send-box" role="dialog" aria-label="Send to the agent">
      <div class="picker-head">${ids.length > 1 ? `Send to ${ids.length} agents` : 'Send to the agent'}</div>
      <ul class="send-list">
        ${list.map((item) => html`
          <li key=${item.id} class="send-item">
            <button class="send-pick" disabled=${sending} title=${`Sends: ${item.text}`} onClick=${() => send(item.text)}>
              <span class="send-title">${item.title}</span><span class="send-preview">${promptPreview(item.text)}</span>
            </button>
            <button class="icon-btn" title="Take off the list" aria-label=${`Take ${item.title} off the list`} onClick=${() => remove(item.id)}><${Icon} name="close" size=${11} /></button>
          </li>`)}
      </ul>
      <form class="send-own" onSubmit=${(event) => { event.preventDefault(); send(text); }}>
        <textarea class="send-text" rows=${s.phone ? 3 : 1} value=${text} maxLength=${8000} aria-label="Your own message"
          placeholder=${s.phone ? 'Or your own message' : 'Or your own message, Enter sends'} enterkeyhint=${s.phone ? 'enter' : undefined}
          onInput=${(event) => setText(event.currentTarget.value)}
          onKeyDown=${(event) => { event.stopPropagation(); if (s.phone) return; if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(text); } }}></textarea>
      </form>
      ${naming && html`
        <form class="send-name" onSubmit=${(event) => { event.preventDefault(); saveNew(); }}>
          <input type="text" value=${name} maxLength=${60} placeholder="Name for the list" aria-label="Name for the list"
            ref=${(el) => el && !el.dataset.focused && (el.dataset.focused = '1', el.focus())}
            onInput=${(event) => setName(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />
          <button class="btn btn-small" type="submit" disabled=${!name.trim() || !text.trim()}>Save</button>
        </form>`}
      ${text.trim() && !s.phone && html`
        <div class="picker-foot">
          ${!naming && html`<button class="btn btn-small btn-quiet" onClick=${() => setNaming(true)}><${Icon} name="plus" />Save to the list</button>`}
          <span class="spacer"></span>
          <button class="btn btn-small btn-primary" disabled=${sending} onClick=${() => send(text)}>${sending ? 'Sending…' : 'Send'}</button>
        </div>`}
      ${s.phone && html`
        <div class="phone-foot">
          ${text.trim() && !naming && html`<button class="btn btn-quiet" onClick=${() => setNaming(true)}><${Icon} name="plus" />Save to the list</button>`}
          <button class="btn btn-primary phone-wide" disabled=${sending || !text.trim()} onClick=${() => send(text)}>${sending ? 'Sending…' : 'Send'}</button>
        </div>`}
    </div>`;
}

/** "claude-opus-5-5" -> "Opus 5.5 · Claude"; anything else as T3 Code names it, with its provider. */
export function modelName({ provider = '', model = '' } = {}) {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(model);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''} · Claude`;
  const who = provider === 'codex' ? 'Codex' : provider === 'claudeAgent' ? 'Claude' : provider;
  return who ? `${model} · ${who}` : model;
}

// A new T3 Code session for a task on Today: which project (one on this computer), the first message (the
// task's text to start with), and, if asked, a new git worktree from a branch. It is tied to the task at once.
function StartBox({ spec }) {
  const { s, a } = useApp();
  const here = (s.data?.machines ?? []).find((machine) => machine.local)?.id;
  // T3 Code projects only: a Claude Code folder (source 'claude') cannot start a T3 Code session.
  const projects = (s.data?.projects ?? []).filter((project) => project.machineId === here && project.source !== 'claude')
    .sort((x, y) => (y.id === s.ui.startProject) - (x.id === s.ui.startProject) || y.pinned - x.pinned || x.title.localeCompare(y.title));
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '');
  // Models: the project's default, or one this computer's sessions used lately (most used first).
  const models = s.data?.models ?? [];
  const modelKey = (item) => `${item.provider}/${item.model}`;
  const [modelChoice, setModelChoice] = useState(models.some((item) => modelKey(item) === s.ui.startModel) ? s.ui.startModel : '');
  // The project and model are remembered as soon as they are picked, not only when a session starts.
  const pickProject = (id) => { setProjectId(id); a.setUi({ startProject: id }); };
  const pickModel = (key) => { setModelChoice(key); a.setUi({ startModel: key }); };
  const [text, setText] = useState(spec.text ?? '');
  const [inWorktree, setInWorktree] = useState(s.ui.startWorktree === true);
  const [base, setBase] = useState(s.ui.startBase || 'main');
  const [starting, setStarting] = useState(false);
  const textRef = useRef(null);
  // A phone: the keyboard comes when the field is tapped, not over the whole box at once.
  useEffect(() => { if (s.phone) return; textRef.current?.focus(); textRef.current?.select(); }, []);
  const cleanBase = base.trim();
  const reachable = s.data?.t3?.actions?.ok !== false;
  const ready = projectId && text.trim() && (!inWorktree || cleanBase) && !starting && (!s.phone || reachable);
  const start = async () => {
    if (!ready) return;
    setStarting(true);
    a.setUi({ startProject: projectId, startModel: modelChoice, startWorktree: inWorktree, startBase: cleanBase || 'main' });
    const title = (spec.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const chosen = models.find((item) => modelKey(item) === modelChoice);
    const ok = await a.startSessionForTask(spec.taskId, { projectId, message: text.trim(), title, base: inWorktree ? cleanBase : '', provider: chosen?.provider, model: chosen?.model });
    setStarting(false);
    if (ok) a.closePopover();
  };
  const keys = (event) => {
    event.stopPropagation();
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); start(); }
  };
  return html`
    <form class="start-box" role="dialog" aria-label="Start a session" onSubmit=${(event) => { event.preventDefault(); start(); }}>
      <div class="picker-head">Start a session in T3 Code</div>
      ${projects.length === 0 ? html`<p class="start-empty">No project on this computer.</p>` : html`
        <label class="start-field"><span>Project</span>
          <select value=${projectId} onChange=${(event) => pickProject(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()}>
            ${projects.map((project) => html`<option key=${project.id} value=${project.id}>${project.title}</option>`)}
          </select>
        </label>
        <label class="start-field"><span>Model</span>
          <select value=${modelChoice} onChange=${(event) => pickModel(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()}>
            <option value="">The project's default</option>
            ${models.map((item) => html`<option key=${modelKey(item)} value=${modelKey(item)}>${modelName(item)}</option>`)}
          </select>
        </label>
        <label class="start-field"><span>First message</span>
          <textarea ref=${textRef} class="start-text" rows="4" value=${text} maxLength=${8000}
            onInput=${(event) => setText(event.currentTarget.value)} onKeyDown=${keys}></textarea>
        </label>
        <div class="start-tree">
          <label class="start-check"><input type="checkbox" checked=${inWorktree} onChange=${(event) => setInWorktree(event.currentTarget.checked)} />In a new worktree from</label>
          <input type="text" class="start-base" value=${base} maxLength=${200} disabled=${!inWorktree} aria-label="Branch to start the worktree from"
            onInput=${(event) => setBase(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />
        </div>`}
      ${s.phone ? html`
        <div class="phone-foot">
          ${!reachable && html`<p class="hint is-error">T3 Code is not reachable, so a session cannot start now.</p>`}
          <button class="btn btn-primary phone-wide" type="submit" disabled=${!ready}>${starting ? 'Starting…' : 'Start'}</button>
        </div>` : html`
      <div class="picker-foot">
        <span class="start-note">${projects.length ? '⌘Enter starts' : ''}</span>
        <span class="spacer"></span>
        <button class="btn btn-small btn-primary" type="submit" disabled=${!ready}>${starting ? 'Starting…' : 'Start'}</button>
      </div>`}
    </form>`;
}

// A new name for a session, saved in T3 Code itself. Enter saves, Esc leaves it as it was.
function RenameBox({ spec }) {
  const { d, a } = useApp();
  const thread = d.ctx.threadsById.get(spec.id);
  const [text, setText] = useState(thread?.title ?? '');
  const inputRef = useRef(null);
  useEffect(() => { inputRef.current?.focus(); inputRef.current?.select(); }, []);
  if (!thread) return null;
  const clean = text.replace(/\s+/g, ' ').trim();
  const save = () => { if (!clean || clean === thread.title) { a.closePopover(); return; } a.closePopover(); a.renameSession(thread.id, clean); };
  return html`
    <form class="rename-box" onSubmit=${(event) => { event.preventDefault(); save(); }}>
      <div class="picker-head">Rename in T3 Code</div>
      <input ref=${inputRef} type="text" value=${text} maxLength=${200} aria-label="New name"
        onInput=${(event) => setText(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />
      <div class="picker-foot">
        <button class="btn btn-small btn-quiet" type="button" onClick=${() => { a.closePopover(); a.retitleSessions([thread.id]); }}><${Icon} name="refresh" />Let T3 Code write one</button>
        <span class="spacer"></span>
        <button class="btn btn-small btn-primary" type="submit" disabled=${!clean}>Save</button>
      </div>
    </form>`;
}

// What "+N" on a row stands for: the pull requests and tickets that did not fit, each a link.
function MoreLinks({ spec }) {
  const { a } = useApp();
  const prs = spec.prs ?? [];
  const tickets = spec.tickets ?? [];
  const what = spec.heading ?? [prs.length && `${prs.length} more pull request${prs.length === 1 ? '' : 's'}`, tickets.length && `${tickets.length} more ticket${tickets.length === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
  return html`
    <div class="menu more-links" role="menu" aria-label=${what}>
      <div class="picker-head">${what}</div>
      ${prs.map((pr) => html`
        <a key=${`pr-${pr.repo}-${pr.number}`} class="menu-item more-link" role="menuitem" href=${pr.url || undefined} target="_blank" rel="noopener noreferrer" onClick=${() => a.closePopover()}>
          <span class=${cx('more-mark', `pr-${prTone(pr)}`)}><${Icon} name=${pr.state === 'merged' ? 'merged' : 'pr'} size=${12} /></span>
          <span class="more-id">${pr.repo ? `${pr.repo.split('/').at(-1)} ` : ''}#${pr.number ?? '?'}</span>
          <span class="more-text">${prWords(pr).join(' · ')}</span>
        </a>`)}
      ${tickets.map((ticket) => html`
        <a key=${`t-${ticket.id}`} class="menu-item more-link" role="menuitem" href=${ticket.url || undefined} target="_blank" rel="noopener noreferrer" onClick=${() => a.closePopover()}>
          <span class=${cx('more-mark', `ticket-${ticketTone(ticket)}`)}><${TicketMark} tone=${ticketTone(ticket)} /></span>
          <span class="more-id">${ticket.id}</span>
          <span class="more-text">${[ticket.stateName, ticket.title].filter(Boolean).join(' · ') || 'state unknown'}</span>
        </a>`)}
    </div>`;
}

// All tags of a session, opened by resting the pointer on its tags. A click on one shows that tag's sessions.
function TagsCard({ spec }) {
  const { d, a } = useApp();
  const ids = d.ctx.foldersOf.get(spec.threadId) ?? [];
  if (ids.length === 0) return null;
  return html`
    <div class="menu tags-card" role="menu" aria-label="Tags">
      <div class="picker-head">${ids.length} tags</div>
      ${ids.map((id) => {
        const label = folderPathLabel(id, d.ctx.tree);
        if (!label) return null;
        const parts = label.split(' / ');
        return html`
          <button key=${id} class="menu-item" role="menuitem" title=${`Show the sessions tagged ${label}`}
            onClick=${() => { a.closePopover(); a.setView({ type: 'folder', id }); }}>
            <${FolderIcon} look=${d.ctx.looks.get(id)} size=${13} />
            <span class="menu-label">${parts.length > 1 && html`<span class="tags-card-path">${parts.slice(0, -1).join(' / ')} / </span>`}${parts.at(-1)}</span>
          </button>`;
      })}
      <div class="menu-sep" role="separator"></div>
      <button class="menu-item" role="menuitem" onClick=${() => a.openPopover({ kind: 'folders', anchor: spec.anchor, ids: [spec.threadId] })}>
        <${Icon} name="tag" /><span class="menu-label">Change tags…</span><kbd>t</kbd>
      </button>
    </div>`;
}

// A pull request's state at a glance, with its link to open or copy. Opens when the pointer rests on a PR chip.
function PrCard({ spec }) {
  const { a } = useApp();
  const pr = spec.pr ?? {};
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pr.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      a.toast({ text: 'Could not copy: the browser did not allow it' });
    }
  };
  return html`
    <div class="pr-card" role="dialog" aria-label=${`Pull request ${pr.number ?? ''}`}>
      <div class="pr-card-head">
        <span class=${cx('pr-card-num', `pr-${prTone(pr)}`)}>${pr.repo ? `${pr.repo.split('/').at(-1)} ` : ''}#${pr.number ?? '?'}</span>
        ${pr.title && html`<span class="pr-card-title">${pr.title}</span>`}
      </div>
      <div class="pr-card-lines">
        ${prStatusLines(pr).map((line) => html`
          <span key=${line.label} class="pr-card-label">${line.label}</span>
          <span class=${cx('pr-card-value', `is-${line.tone}`)}>${line.text}</span>`)}
      </div>
      ${pr.url && html`
        <div class="picker-foot">
          <a class="btn btn-small" href=${pr.url} target="_blank" rel="noopener noreferrer" onClick=${() => a.closePopover()}><${Icon} name="open" />Open on GitHub</a>
          <button class="btn btn-small" onClick=${copy}><${Icon} name=${copied ? 'check' : 'copy'} />${copied ? 'Copied' : 'Copy link'}</button>
        </div>`}
    </div>`;
}

const CLICK_OPTIONS = [
  ['both', 'Open in T3 Code and show here', 'Opens the session in T3 Code and shows it in the panel on the right'],
  ['t3', 'Open in T3 Code only', 'Opens the session in T3 Code; the panel on the right stays closed'],
  ['panel', 'Show here only', 'Shows the session in the panel on the right; T3 Code is left alone'],
];

const THEME_OPTIONS = [['system', 'monitor', 'System'], ['light', 'sun', 'Light'], ['dark', 'moon', 'Dark']];

// The board's own settings, opened from the bottom of the left bar. All of them are kept in this browser.
// Settings → "App in the Dock": the board as its own app, with what this browser can do about it.
// Three ways to open the board: the Mac app (its own, updates itself), this page in any browser, or the page
// installed from Chrome or Safari. In the Mac app this says so; elsewhere it offers the app's download too.
const MAC_APP_ZIP = 'https://github.com/vekaev/t3-board/releases/latest/download/T3-Board.zip';

// On a phone: "App on the Home Screen", in the words of the phone it is (phoneKind).
function HomeScreenSetting() {
  const [state, setState] = useState(() => installState({ phone: true }));
  useEffect(() => onInstallChange(() => setState(installState({ phone: true }))), []);
  return html`
    <div class="look-title">App on the Home Screen</div>
    ${state.view === 'phone-installed' ? html`
      <p class="hint look-hint install-done"><${Icon} name="check" size=${12} />This is T3 Board on your Home Screen.</p>`
    : state.view === 'phone-ios' ? html`
      <p class="hint look-hint">In Safari: Share → Add to Home Screen. The Home Screen app keeps its own sign-in, so it asks for a pairing code once.</p>`
    : state.view === 'phone-ready' ? html`
      <div class="settings-row">
        <span class="hint">Its own icon on the Home Screen, without the browser around it.</span>
        <button class="btn btn-small btn-primary" onClick=${() => promptInstall()}><${Icon} name="plus" />Add to Home Screen</button>
      </div>
      ${state.justInstalled && html`<p class="hint look-hint">Added to the Home Screen.</p>`}`
    : html`
      <p class="hint look-hint">This browser cannot add the board to the Home Screen. Open it in Safari (Share → Add to Home Screen) or Chrome.</p>`}`;
}

function InstallSetting() {
  const [state, setState] = useState(installState);
  useEffect(() => onInstallChange(() => setState(installState())), []);
  const keep = 'Then right-click its Dock icon → Options → Keep in Dock.';
  const inMacApp = appVersion(navigator.userAgent);
  if (inMacApp) {
    return html`
      <div class="look-title">App in the Dock</div>
      <p class="hint look-hint install-done"><${Icon} name="check" size=${12} />This is the T3 Board Mac app, version ${inMacApp}. New versions: T3 Board menu → Check for Updates…</p>`;
  }
  return html`
    <div class="look-title">App in the Dock</div>
    <div class="settings-row">
      <span class="hint">The Mac app: its own window, no browser, no pairing, updates itself.</span>
      <a class="btn btn-small" href=${MAC_APP_ZIP} target="_blank" rel="noopener noreferrer"><${Icon} name="open" />Get the Mac app</a>
    </div>
    <p class="hint look-hint">Unzip it into Applications; the first time, right-click it → Open. Or keep using the board in this browser, or install the page as an app:</p>
    ${state.view === 'installed' ? html`
      <p class="hint look-hint install-done"><${Icon} name="check" size=${12} />This window is the T3 Board app. Keep it in the Dock: right-click its icon → Options → Keep in Dock.</p>`
    : state.view === 'ready' ? html`
      <div class="settings-row">
        <span class="hint">Its own window and Dock icon, next to T3 Code.</span>
        <button class="btn btn-small btn-primary" onClick=${() => promptInstall()}><${Icon} name="plus" />Install T3 Board</button>
      </div>
      <p class="hint look-hint">${state.justInstalled ? `Installed. ${keep}` : keep}</p>`
    : state.view === 'safari' ? html`
      <p class="hint look-hint">In Safari: File → Add to Dock. The app keeps its own sign-in, so it may ask for a pairing code once.</p>`
    : html`
      <p class="hint look-hint">${state.justInstalled ? `Installed. ${keep}` : 'This browser cannot install it. Open the board in Chrome (install icon at the right of the address bar) or in Safari (File → Add to Dock).'}</p>`}`;
}

// Settings → "Another browser": a one-time code for a browser or app that has no key yet (the installed app keeps its own).
function PairSetting() {
  const [made, setMade] = useState(null);
  const [error, setError] = useState('');
  const make = async () => {
    setError('');
    try {
      const { code, minutes } = await api.newPairCode();
      setMade({ code, minutes, link: `${location.origin}/unlock?code=${encodeURIComponent(code)}` });
    } catch (err) { setError(err.message || 'could not make a code'); }
  };
  return html`
    <div class="look-title">Another browser</div>
    <div class="settings-row">
      <span class="hint">A browser or the installed app asks for a code? Make one here.</span>
      <button class="btn btn-small" onClick=${make}>${made ? 'New code' : 'Make a code'}</button>
    </div>
    ${made && html`
      <div class="settings-row pair-made">
        <code class="pair-code" aria-label="Pairing code">${made.code}</code>
        <button class="btn btn-small" onClick=${() => navigator.clipboard?.writeText(made.code)}>Copy</button>
      </div>
      <p class="hint look-hint">Type it into the other browser within ${made.minutes} minutes; it works once. Or open this link there: <code class="pair-link">${made.link}</code></p>`}
    ${error && html`<p class="hint look-hint pair-error">${error}</p>`}`;
}

// The one-time command that lets another Mac send its Claude Code chats (and settle its T3 Code sessions) here:
// POST /api/senders/code, then the line with a Copy button. In Settings → Other computers and in the status list.
function JoinCommand({ label = 'Show another Mac\'s Claude Code chats', small = false }) {
  const [made, setMade] = useState(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const make = async () => {
    setError('');
    setCopied(false);
    try {
      setMade(await api.newSenderCode());
    } catch (err) { setError(err.message || 'could not make a command'); }
  };
  const copy = async () => {
    try { await navigator.clipboard.writeText(made.command); setCopied(true); } catch { setError('Could not copy: select the command and copy it by hand'); }
  };
  return html`
    <span class=${cx('join-command', small && 'is-small')}>
      <button class="btn btn-small" onClick=${make}>${made ? 'New command' : label}</button>
      ${made && html`
        <span class="settings-row sender-made">
          <code class="sender-command" aria-label="Command for the other Mac">${made.command}</code>
          <button class="btn btn-small" onClick=${copy}><${Icon} name=${copied ? 'check' : 'copy'} />${copied ? 'Copied' : 'Copy'}</button>
        </span>
        <span class="hint look-hint">Run this in Terminal on the other Mac. Valid ${made.minutes} minutes, once.</span>`}
      ${error && html`<span class="hint look-hint pair-error">${error}</span>`}
    </span>`;
}

// Settings → "Other computers": another Mac's Claude Code chats. A one-time command to paste in Terminal on that Mac
// (JoinCommand), and the Macs that send theirs, each with when it was last heard and "Stop showing".
// A phone only lists them: the command is run on the other Mac, so it is copied from that Mac's browser.
function SendersSetting() {
  const { s, a } = useApp();
  const [asking, setAsking] = useState(null);
  // Macs whose sender joined (sending, or quiet now); not a computer whose chats do not come in ('none').
  const senders = (s.data?.machines ?? []).filter((machine) => !machine.local && machine.claude && ['sending', 'stale', undefined].includes(machine.claude.state));
  return html`
    <div class="look-title">Other computers</div>
    ${!s.phone && html`
      <div class="settings-row">
        <span class="hint">Show another Mac's Claude Code chats here too, and settle its T3 Code sessions from here.</span>
      </div>
      <${JoinCommand} />`}
    ${senders.map((machine) => html`
      <div key=${machine.id} class=${cx('settings-row', 'sender-row', machine.claude.ok === false && 'is-stale')}>
        <${Icon} name=${machine.claude.ok === false ? 'alert' : 'monitor'} size=${14} />
        <span class="hint"><strong>${machine.name}</strong>: Claude Code chats, last heard ${machine.claude.lastSeenAt ? agoLabel(machine.claude.lastSeenAt, s.now) : 'never'}</span>
        ${asking === machine.id
          ? html`<button class="btn btn-small btn-danger" onClick=${() => { setAsking(null); a.stopSender(machine); }}>Stop showing them</button>
            <button class="btn btn-small btn-quiet" onClick=${() => setAsking(null)}>Keep</button>`
          : html`<button class="btn btn-small" title="The board forgets this Mac's Claude Code chats and lets it in no more" onClick=${() => setAsking(machine.id)}>Stop showing</button>`}
      </div>`)}
    ${s.phone && html`<p class="hint look-hint">To show another Mac's Claude Code chats here: do this from the other Mac's browser (Settings → Other computers).</p>`}`;
}

// Settings → "Views in More" on a phone: the chosen views in their order, each with ↑ and ↓ (dragging
// them in the left bar is the desktop's way), then the others to tick.
function PhoneViews() {
  const { s, a } = useApp();
  const chosen = Array.isArray(s.ui.railViews) ? s.ui.railViews : DEFAULT_RAIL_VIEWS;
  const byId = new Map(SMART_VIEWS.map((view) => [view.id, view]));
  const ticked = chosen.filter((id) => byId.has(id)).map((id) => byId.get(id));
  const rest = SMART_VIEWS.filter((view) => !chosen.includes(view.id));
  const flip = (id, on) => a.setUi({ railViews: on ? chosen.filter((other) => other !== id) : [...chosen, id] });
  const move = (id, step) => {
    const before = stepBefore(ticked.map((view) => view.id), id, step);
    if (before !== undefined) a.setUi({ railViews: moveRailView(chosen, id, before) });
  };
  return html`
    <div class="look-title">Views in More</div>
    <div class="phone-views">
      ${ticked.map((view, index) => html`
        <div key=${view.id} class="phone-view-row">
          <label class="check settings-check"><input type="checkbox" checked=${true} onChange=${() => flip(view.id, true)} /><span>${view.label}</span></label>
          <button class="icon-btn" aria-label=${`Move ${view.label} up`} disabled=${index === 0} onClick=${() => move(view.id, -1)}><${Icon} name="arrow-up" size=${16} /></button>
          <button class="icon-btn" aria-label=${`Move ${view.label} down`} disabled=${index === ticked.length - 1} onClick=${() => move(view.id, 1)}><${Icon} name="arrow-down" size=${16} /></button>
        </div>`)}
      ${rest.map((view) => html`
        <div key=${view.id} class="phone-view-row">
          <label class="check settings-check"><input type="checkbox" checked=${false} onChange=${() => flip(view.id, false)} /><span>${view.label}</span></label>
        </div>`)}
    </div>
    <p class="hint look-hint">The others sit under "Other".</p>`;
}

function Settings() {
  const { s, a } = useApp();
  if (s.phone) {
    // What is about T3 Code on the Mac (clicks, double-clicks, the Mac app) or about keys is left out.
    return html`
      <div class="settings" role="dialog" aria-label="Settings">
        <div class="look-title">Theme</div>
        <div class="seg settings-theme" role="radiogroup" aria-label="Theme">
          ${THEME_OPTIONS.map(([id, icon, label]) => html`
            <button key=${id} class=${cx('seg-btn', s.theme === id && 'is-on')} role="radio" aria-checked=${s.theme === id} onClick=${() => a.setTheme(id)}>
              <${Icon} name=${icon} />${label}
            </button>`)}
        </div>
        <div class="look-title">Titles</div>
        <label class="check settings-check">
          <input type="checkbox" checked=${s.data?.titles?.enabled !== false} disabled=${!s.data?.titles}
            onChange=${(event) => a.setAutoTitles(event.currentTarget.checked)} />
          <span>New title from T3 Code after the 3rd run</span>
        </label>
        ${(s.data?.titles?.waiting ?? 0) > 0 && html`
          <div class="settings-row">
            <span class="hint">${s.data.titles.waiting} open ${s.data.titles.waiting === 1 ? 'session has' : 'sessions have'} 3+ runs and never got one.</span>
            <button class="btn btn-small" onClick=${() => a.catchUpTitles()}>Retitle ${s.data.titles.waiting > 50 ? '50' : 'them'} now</button>
          </div>`}
        <${PhoneViews} />
        <div class="look-title">Tags</div>
        <label class="check settings-check">
          <input type="checkbox" checked=${s.ui.tagEmoji !== false} onChange=${(event) => a.setUi({ tagEmoji: event.currentTarget.checked })} />
          <span>Guess emojis from tag names</span>
        </label>
        <div class="look-title">Projects</div>
        <label class="check settings-check">
          <input type="checkbox" checked=${Boolean(s.ui.showEmptyProjects)} onChange=${(event) => a.setUi({ showEmptyProjects: event.currentTarget.checked })} />
          <span>Show projects with no open session</span>
        </label>
        <${HomeScreenSetting} />
        <${PairSetting} />
        <${SendersSetting} />
      </div>`;
  }
  return html`
    <div class="settings" role="dialog" aria-label="Settings">
      <div class="picker-head">Settings</div>
      <div class="look-title">Theme</div>
      <div class="seg settings-theme" role="radiogroup" aria-label="Theme">
        ${THEME_OPTIONS.map(([id, icon, label]) => html`
          <button key=${id} class=${cx('seg-btn', s.theme === id && 'is-on')} role="radio" aria-checked=${s.theme === id}
            title=${id === 'system' ? 'Follow the computer: light by day, dark by night if it is set so' : `Always ${label.toLowerCase()}`} onClick=${() => a.setTheme(id)}>
            <${Icon} name=${icon} />${label}
          </button>`)}
      </div>
      <div class="look-title">Click on a session</div>
      <div class="settings-radios" role="radiogroup" aria-label="Click on a session">
        ${CLICK_OPTIONS.map(([id, label, hint]) => html`
          <label key=${id} class="check settings-check" title=${hint}>
            <input type="radio" name="click-action" checked=${(s.ui.clickAction ?? 'both') === id} onChange=${() => a.setUi({ clickAction: id })} />
            <span>${label}</span>
          </label>`)}
      </div>
      <p class="hint look-hint">${(s.ui.clickAction ?? 'both') === 'panel' ? '⌘-click opens it in T3 Code too.' : '⌘-click only shows it here.'}</p>
      <div class="look-title">Double-click on a session</div>
      <div class="settings-radios" role="radiogroup" aria-label="Double-click on a session">
        ${[['t3', 'Open in T3 Code'], ['none', 'Nothing']].map(([id, label]) => html`
          <label key=${id} class="check settings-check">
            <input type="radio" name="dbl-action" checked=${(s.ui.dblAction ?? 't3') === id} onChange=${() => a.setUi({ dblAction: id })} />
            <span>${label}</span>
          </label>`)}
      </div>
      <div class="look-title">Titles</div>
      <label class="check settings-check" title="Once, when the 3rd run ends, and only if you never named the session yourself">
        <input type="checkbox" checked=${s.data?.titles?.enabled !== false} disabled=${!s.data?.titles}
          onChange=${(event) => a.setAutoTitles(event.currentTarget.checked)} />
        <span>New title from T3 Code after the 3rd run</span>
      </label>
      ${(s.data?.titles?.waiting ?? 0) > 0 && html`
        <div class="settings-row">
          <span class="hint">${s.data.titles.waiting} open ${s.data.titles.waiting === 1 ? 'session has' : 'sessions have'} 3+ runs and never got one.</span>
          <button class="btn btn-small" onClick=${() => a.catchUpTitles()}>Retitle ${s.data.titles.waiting > 50 ? '50' : 'them'} now</button>
        </div>`}
      <div class="look-title">Views in the left bar</div>
      <div class="settings-views">
        ${SMART_VIEWS.map((view) => {
          const chosen = Array.isArray(s.ui.railViews) ? s.ui.railViews : DEFAULT_RAIL_VIEWS;
          const on = chosen.includes(view.id);
          // Keeps the order dragged in the bar: unticking takes it out, ticking puts it at the end.
          const flip = () => a.setUi({ railViews: on ? chosen.filter((id) => id !== view.id) : [...chosen, view.id] });
          return html`
            <label key=${view.id} class="check settings-check">
              <input type="checkbox" checked=${on} onChange=${flip} /><span>${view.label}</span>
            </label>`;
        })}
      </div>
      <p class="hint look-hint">The others sit under "Other".</p>
      <div class="look-title">Tags</div>
      <label class="check settings-check">
        <input type="checkbox" checked=${s.ui.tagEmoji !== false} onChange=${(event) => a.setUi({ tagEmoji: event.currentTarget.checked })} />
        <span>Guess emojis from tag names</span>
      </label>
      <div class="look-title">Projects</div>
      <label class="check settings-check">
        <input type="checkbox" checked=${Boolean(s.ui.showEmptyProjects)} onChange=${(event) => a.setUi({ showEmptyProjects: event.currentTarget.checked })} />
        <span>Show projects with no open session</span>
      </label>
      <${InstallSetting} />
      <${PairSetting} />
      <${SendersSetting} />
      <div class="picker-foot">
        <button class="btn btn-small btn-quiet" onClick=${(event) => a.openPopover({ kind: 'help', anchor: below(event.currentTarget), key: 'help-settings' })}>
          <${Icon} name="help" />Keyboard shortcuts
        </button>
        <span class="spacer"></span>
        <button class="btn btn-small" onClick=${() => a.closePopover()}>Done</button>
      </div>
    </div>`;
}

// Every source the board reads, and how fresh each is. Opens from the status mark in the top bar.
// Ticks on its own once a second so "updated 4s ago" stays true while it is open.
// Status lines an agent can help with: Linear, GitHub, and T3 Code's t3 command (the Settle line).
const AGENT_KINDS = { linear: 'linear', github: 'github', settle: 't3' };

function StatusList() {
  const { s } = useApp();
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const status = boardStatus(s, now);
  return html`
    <div class="status-list" role="dialog" aria-label="Status of every source">
      <div class="picker-head">Status</div>
      ${status.lines.map((line) => html`
        <div key=${line.id} class=${cx('status-line', `is-${line.level}`, line.sub && 'is-sub')}>
          <span class="status-dot" aria-hidden="true"></span>
          <span class="status-name">${line.name}</span>
          <span class="status-text">${line.text}${line.level !== 'ok' && AGENT_KINDS[line.id] && html` <${CopyForAgent} kind=${AGENT_KINDS[line.id]} error=${line.text} />`}
            ${line.hint && html`<span class="status-hint">To connect it: ${line.hint}.</span>`}
            ${line.join && html`<${JoinCommand} label="Make the join command" small=${true} />`}</span>
        </div>`)}
    </div>`;
}

// The preview links of one session, to choose from. Opens when the pointer rests on the Preview chip.
function PreviewList({ spec }) {
  const { s, a } = useApp();
  const list = spec.previews ?? [];
  return html`
    <div class="menu preview-list" role="menu" aria-label="Preview links">
      <div class="picker-head">Open a preview</div>
      ${list.map((item) => {
        const words = previewWords(item);
        return html`
          <a key=${item.url} class="menu-item preview-item" role="menuitem" href=${item.url} target="_blank" rel="noopener noreferrer"
            title=${item.url} onClick=${() => a.closePopover()}>
            <span class=${cx('preview-kind', item.kind === 'api' && 'is-api')}>${words.kind}</span>
            <span class="preview-address">${words.address}</span>
            ${words.from && html`<span class="menu-note">${words.from}</span>`}
          </a>`;
      })}
      ${!s.phone && html`<p class="hint preview-hint">A click on the chip itself opens the first one.</p>`}
    </div>`;
}

// Importance, urgent and deadline in one place. It stays open, so all three can be set in one go.
function PriorityPicker({ spec }) {
  const { s, a } = useApp();
  const ids = spec.ids ?? [];
  const now = s.now;
  const [custom, setCustom] = useState(false);
  const entries = ids.map((id) => a.entryOf(id) ?? {});
  const all = entries.map((entry) => priorityOf(entry, now));
  const same = (pick) => (all.length > 0 && all.every((item) => pick(item) === pick(all[0])) ? pick(all[0]) : undefined);
  const importance = same((item) => item.importance);
  const marked = same((item) => item.marked);
  const dueAt = same((item) => item.dueAt);
  const first = all[0];
  const box = same((item) => item.quadrant);
  const [value, setValue] = useState(toLocalInput(dueAt ?? now + 24 * 3600000));
  const set = (patch) => a.setPriority(ids, patch, { quiet: true });
  const customMs = Date.parse(value);
  const customOk = Number.isFinite(customMs);
  const byDeadline = all.some((item) => item.urgentBy === 'deadline');
  const anything = all.some((item) => item.any);

  return html`
    <div class="prio-picker" role="dialog" aria-label="Priority and deadline">
      <div class="picker-head">${ids.length > 1 ? `Priority for ${ids.length} sessions` : 'Priority'}</div>

      <div class="look-title">How important</div>
      <div class="prio-seg" role="radiogroup" aria-label="How important">
        ${IMPORTANCE.map((item) => html`
          <button key=${item.level} class=${cx('prio-seg-btn', importance === item.level && 'is-on')} role="radio" aria-checked=${importance === item.level}
            title=${item.label} onClick=${() => set({ importance: item.level })}>
            ${item.level === 0 ? 'Not' : html`<span class=${`imp imp-${item.level}`}>${item.mark}</span>`}<span class="sr-only">${item.label}</span>
          </button>`)}
      </div>

      <div class="look-title">Urgent</div>
      <div class="prio-row">
        <button class=${cx('btn btn-small', marked ? 'btn-urgent' : 'btn-quiet')} aria-pressed=${marked === true} onClick=${() => set({ urgent: !marked })}>
          <${Icon} name="bolt" />${marked ? 'Urgent' : 'Mark as urgent'}
        </button>
        ${byDeadline && !marked && html`<span class="hint">Already urgent: the deadline is close.</span>`}
      </div>

      <div class="look-title">Deadline</div>
      ${dueAt != null && html`<p class="hint look-hint prio-due">${fullTime(dueAt)} · ${dueLabel(dueAt, now)}</p>`}
      ${dueAt === undefined && html`<p class="hint look-hint">Different deadlines.</p>`}
      ${!custom && html`
        <div class="prio-row prio-presets">
          ${deadlinePresets(now).map((preset) => html`
            <button key=${preset.id} class="btn btn-small" title=${fullTime(preset.at)} onClick=${() => set({ dueAt: preset.at })}>${preset.label}</button>`)}
          <button class="btn btn-small" onClick=${() => setCustom(true)}><${Icon} name="calendar" />Pick…</button>
          ${dueAt !== null && html`<button class="btn btn-small btn-quiet" onClick=${() => set({ dueAt: null })}>No deadline</button>`}
        </div>`}
      ${custom && html`
        <div class="prio-row">
          <input type="datetime-local" value=${value} aria-label="Deadline day and time"
            ref=${(el) => el && !el.dataset.focused && (el.dataset.focused = '1', el.focus())}
            onInput=${(event) => setValue(event.currentTarget.value)}
            onKeyDown=${(event) => { if (event.key === 'Enter' && customOk) { event.preventDefault(); set({ dueAt: customMs }); setCustom(false); } }} />
          <button class="btn btn-small btn-primary" disabled=${!customOk} onClick=${() => { set({ dueAt: customMs }); setCustom(false); }}>Set</button>
          <button class="btn btn-small btn-quiet" onClick=${() => setCustom(false)}>Back</button>
        </div>`}

      <p class="hint prio-box">${box ? html`<strong>${QUADRANTS.find((item) => item.id === box).label}</strong> · ${QUADRANTS.find((item) => item.id === box).hint.toLowerCase()}` : first ? 'In different boxes' : ''}</p>
      <div class="picker-foot">
        <span class="spacer"></span>
        ${anything && html`<button class="btn btn-small btn-quiet" onClick=${() => set({ importance: 0, urgent: false, dueAt: null })}>Clear</button>`}
        ${!s.phone && html`<button class="btn btn-small" onClick=${() => a.closePopover()}>Done</button>`}
      </div>
    </div>`;
}

// Colour and emoji of one tag. Both start on "Auto": the colour comes from the palette (a subtag is a
// shade of its parent), the emoji is guessed from the name. A click here fixes either one.
function LookPicker({ spec }) {
  const { s, d, a } = useApp();
  const [typed, setTyped] = useState('');
  const node = d.ctx.tree.byId.get(spec.id);
  if (!node) return null;
  const folder = node.folder;
  const guessing = s.ui.tagEmoji !== false;
  const look = d.ctx.looks.get(spec.id);
  const color = look?.colorAuto === false ? folder.color : null;
  // What "Auto" gives this tag: its look with nothing chosen.
  const auto = tagLooks(
    { folders: d.ctx.board.folders.map((item) => (item.id === spec.id ? { ...item, color: null, icon: null } : item)) },
    { guess: true },
  ).get(spec.id);
  const guess = guessEmoji(folder.name);
  const icon = folder.icon ?? null;
  const typedEmoji = cleanEmoji(typed);
  const setIcon = (value) => { setTyped(''); a.setFolderIcon(spec.id, value); };
  const sub = node.parentId !== null;

  return html`
    <div class="look-picker" role="dialog" aria-label=${`Colour and emoji for ${folder.name}`}>
      <div class="picker-head">
        <${FolderIcon} look=${look} /><span>${folder.name}</span>
      </div>

      <div class="look-title">Colour</div>
      <div class="swatches" role="radiogroup" aria-label="Tag colour">
        <button class=${cx('swatch swatch-auto', color === null && 'is-on')} role="radio" aria-checked=${color === null}
          title=${sub ? 'Auto: a shade of the colour of the tag above' : 'Auto: picked for you'} onClick=${() => a.setFolderColor(spec.id, null)}>
          <span class=${cx('swatch-fill folder-ico has-color', auto?.shade && 'is-shade')} style=${tagStyle(auto)}></span>
          <span class="swatch-letter" aria-hidden="true">A</span><span class="sr-only">Auto</span>
        </button>
        ${FOLDER_COLORS.map((name) => html`
          <button key=${name} class=${cx('swatch', color === name && 'is-on')} role="radio" aria-checked=${color === name}
            style=${{ background: folderColor(name) }} title=${name} onClick=${() => a.setFolderColor(spec.id, name)}>
            <span class="sr-only">${name}</span>
          </button>`)}
      </div>
      <p class="hint look-hint">${color === null
        ? (look?.emoji ? 'Auto. With an emoji the colour stays out of the way; choose one to put it behind the emoji.' : sub ? 'Auto: a shade of the tag above.' : 'Auto: picked for you.')
        : (sub ? 'Chosen. Its own subtags are shades of this one.' : 'Chosen. Subtags without a colour are shades of it.')}</p>

      <div class="look-title">Emoji</div>
      <div class="look-modes" role="radiogroup" aria-label="Emoji">
        <button class=${cx('btn btn-small', icon === null ? 'btn-primary' : 'btn-quiet')} role="radio" aria-checked=${icon === null}
          title="Guessed from the tag's name, on this computer" onClick=${() => setIcon(null)}>
          Auto${guessing && guess ? html` <span class="tag-emoji">${guess}</span>` : ''}
        </button>
        <button class=${cx('btn btn-small', icon === NO_EMOJI ? 'btn-primary' : 'btn-quiet')} role="radio" aria-checked=${icon === NO_EMOJI}
          onClick=${() => setIcon(NO_EMOJI)}>None</button>
      </div>
      ${icon === null && html`<p class="hint look-hint">${!guessing ? 'Guessing is switched off below.' : guess ? `Guessed from “${folder.name}”.` : `No guess for “${folder.name}”: pick one below.`}</p>`}
      <div class="emoji-grid" role="group" aria-label="Pick an emoji">
        ${EMOJI_CHOICES.map((emoji) => html`
          <button key=${emoji} class=${cx('emoji-btn', icon === emoji && 'is-on')} aria-pressed=${icon === emoji} title=${emoji} onClick=${() => setIcon(emoji)}>${emoji}</button>`)}
      </div>
      <form class="emoji-type" onSubmit=${(event) => { event.preventDefault(); if (typedEmoji) setIcon(typedEmoji); }}>
        <input type="text" value=${typed} maxLength=${16} placeholder=${s.phone ? 'Or type any emoji' : 'Or type any emoji (⌃⌘Space)'} aria-label="Type an emoji"
          onInput=${(event) => setTyped(event.currentTarget.value)} />
        <button class="btn btn-small" type="submit" disabled=${!typedEmoji}>Use</button>
      </form>

      <div class="picker-foot">
        <label class="check" title="Applies to every tag without a chosen emoji, in this browser">
          <input type="checkbox" checked=${guessing} onChange=${(event) => a.setUi({ tagEmoji: event.currentTarget.checked })} />
          <span>Guess emojis from names</span>
        </label>
        <span class="spacer"></span>
        ${!s.phone && html`<button class="btn btn-small" onClick=${() => a.closePopover()}>Done</button>`}
      </div>
    </div>`;
}

// The tag picker: a tick per tag, and a session can have several. It stays open while you tick.
function FolderPicker({ spec }) {
  const { s, d, a } = useApp();
  const ids = spec.ids ?? [];
  const [filter, setFilter] = useState('');
  const [naming, setNaming] = useState(false);
  const inputRef = useRef(null);
  // A phone: no focus on the filter (on open or after a tick), so the keyboard does not keep popping up.
  const focus = () => { if (!s.phone) inputRef.current?.focus(); };
  useEffect(() => { focus(); }, []);

  // How many of the sessions carry each tag.
  const carried = new Map();
  for (const id of ids) for (const tagId of d.ctx.foldersOf.get(id) ?? []) carried.set(tagId, (carried.get(tagId) ?? 0) + 1);
  const words = filter.trim().toLowerCase();
  const nodes = flattenTree(d.ctx.tree).filter((node) => !words || node.path.map((f) => f.name).join(' / ').toLowerCase().includes(words));
  const toggle = (folderId) => { a.toggleTag(ids, folderId, { quiet: true }); focus(); };
  const createAndAdd = async () => {
    const name = filter.trim();
    if (!name) return;
    setFilter('');
    setNaming(false);
    const id = await a.createFolder(name, null);
    if (id) a.addTag(ids, id);
  };

  return html`
    <div class="folder-picker" role="dialog" aria-label="Tags">
      <div class="picker-head">${ids.length > 1 ? `Tags for ${ids.length} sessions` : 'Tags'}</div>
      <input ref=${inputRef} type="text" value=${filter} placeholder=${naming ? 'Name for the new tag' : 'Find a tag'} aria-label="Find a tag"
        onInput=${(event) => setFilter(event.currentTarget.value)}
        onKeyDown=${(event) => {
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (naming || nodes.length === 0) createAndAdd();
          else toggle(nodes[0].id);
        }} />
      ${!naming && html`
        <div class="picker-list">
          ${s.phone && carried.size > 0 && html`
            <button class="menu-item" onClick=${() => { a.closePopover(); a.clearTags(ids); }}>
              <${Icon} name="close" /><span class="menu-label">Clear all tags</span>
            </button>`}
          ${nodes.map((node) => {
            const count = carried.get(node.id) ?? 0;
            const state = count === 0 ? 'off' : count === ids.length ? 'on' : 'some';
            return html`
              <button key=${node.id} class="menu-item" role="menuitemcheckbox" aria-checked=${state === 'on' ? 'true' : state === 'some' ? 'mixed' : 'false'}
                style=${{ paddingLeft: `${8 + (words ? 0 : (node.depth - 1) * 14)}px` }}
                title=${node.path.map((f) => f.name).join(' / ')} onClick=${() => toggle(node.id)}>
                <span class=${cx('tick', `tick-${state}`)} aria-hidden="true">${state === 'on' ? html`<${Icon} name="check" size=${11} />` : state === 'some' ? '–' : ''}</span>
                <${FolderIcon} look=${d.ctx.looks.get(node.id)} />
                <span class="menu-label">${words ? node.path.map((f) => f.name).join(' / ') : node.folder.name}</span>
              </button>`;
          })}
          ${nodes.length === 0 && html`<p class="hint">${words ? `No tag matches. Enter creates “${filter.trim()}”.` : 'No tags yet.'}</p>`}
        </div>`}
      <div class="picker-foot">
        ${naming
          ? html`<button class="btn btn-small btn-primary" disabled=${!filter.trim()} onClick=${createAndAdd}>Create and add</button>
                 <button class="btn btn-small btn-quiet" onClick=${() => { setNaming(false); setFilter(''); }}>Back</button>`
          : html`<button class="btn btn-small btn-quiet" onClick=${() => { setNaming(true); setFilter(''); inputRef.current?.focus(); }}><${Icon} name="plus" />New tag…</button>
                 ${carried.size > 0 && !s.phone && html`<button class="btn btn-small btn-quiet" onClick=${() => { a.closePopover(); a.clearTags(ids); }}>Clear all</button>`}
                 <span class="spacer"></span>
                 ${!s.phone && html`<button class="btn btn-small" onClick=${() => a.closePopover()}>Done</button>`}`}
      </div>
    </div>`;
}

const SHORTCUTS = [
  ['j / ↓', 'Next session'], ['k / ↑', 'Previous session'], ['← / →', 'Previous or next column (board)'],
  ['↵', 'Open the detail panel'], ['o', 'Open in T3 Code (a Claude Code session: in the Claude app)'], ['/', 'Search'], ['⌘[ / ⌘]', 'Back and forward'], ['t', 'Tags (m works too)'],
  ['n', 'New note'], ['⌘Z', 'Undo the last change'], ['a', 'Send to the agent'], ['F2', 'Rename'], ['s', 'Star: keep it at the top'], ['p', 'Priority and deadline'], ['w', 'Add to Today'], ['r', 'Remind me to check'], ['e', 'Settle or unsettle'], ['g then l', 'List'], ['g then b', 'Board'], ['Esc', 'Close menu, selection or panel'], ['?', 'This list'],
];

// The bug button: what went wrong goes to a new T3 Code session in the board's own code, with the page's recent
// errors and the server's last log lines; the agent there finds the cause, fixes it and opens a pull request.
function BugBox({ spec }) {
  const { s, a } = useApp();
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [needsClone, setNeedsClone] = useState(false);
  const [error, setError] = useState(null);
  // Screenshots: pasted (⌘V), dropped on the box, or picked; at most four.
  const [shots, setShots] = useState([]);
  const [dropping, setDropping] = useState(false);
  const ref = useRef(null);
  const picker = useRef(null);
  useEffect(() => { if (!s.phone) ref.current?.focus(); if (spec?.files?.length) addFiles(spec.files); }, []);
  const addFiles = async (files) => {
    const room = 4 - shots.length;
    if (room <= 0) { setError('At most four screenshots'); return; }
    const read = (await Promise.all(files.slice(0, room).map(readScreenshot))).filter(Boolean);
    if (read.length < Math.min(files.length, room)) setError('One of those is not an image this browser can read');
    if (read.length) setShots((list) => [...list, ...read].slice(0, 4));
  };
  const onPaste = (event) => {
    const files = imageFiles(event.clipboardData);
    if (!files.length) return;
    event.preventDefault();
    addFiles(files);
  };
  const onDrop = (event) => {
    event.preventDefault();
    setDropping(false);
    addFiles(imageFiles(event.dataTransfer));
  };
  const send = async () => {
    if (!text.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      const result = await api.reportBug(text.trim(), bugContext({ view: window.location.hash, userAgent: navigator.userAgent }), shots.map((shot) => ({ name: shot.name, data: shot.data })));
      a.closePopover();
      a.toast({ text: 'Sent: a T3 Code session is looking into it and will open a pull request', ttl: 8000 });
      if (result?.openUrl) a.openInT3({ openUrl: result.openUrl });
    } catch (err) {
      if (err.body?.needsClone) setNeedsClone(true);
      else setError(err.message);
    } finally {
      setSending(false);
    }
  };
  const keys = (event) => {
    event.stopPropagation();
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); send(); }
  };
  return html`
    <form class=${cx('bug-box', dropping && 'is-dropping')} role="dialog" aria-label="Report a bug" onSubmit=${(event) => { event.preventDefault(); send(); }}
      onPaste=${onPaste} onDragOver=${(event) => { if ([...(event.dataTransfer?.types ?? [])].includes('Files')) { event.preventDefault(); setDropping(true); } }}
      onDragLeave=${(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDropping(false); }} onDrop=${onDrop}>
      <div class="picker-head">Report a bug</div>
      <p class="bug-note">An agent in T3 Code looks into it, fixes it and opens a pull request. Your words and screenshots go along with the page's recent errors and the board's last log lines (keys and tokens masked).</p>
      <textarea ref=${ref} class="bug-text" rows="5" value=${text} maxLength=${4000} placeholder="What went wrong, and what did you expect?"
        onInput=${(event) => setText(event.currentTarget.value)} onKeyDown=${keys}></textarea>
      ${shots.length > 0 && html`
        <div class="bug-shots">
          ${shots.map((shot, index) => html`
            <figure key=${index} class="bug-shot">
              <img src=${shot.data} alt=${`Screenshot ${index + 1}`} />
              <button type="button" class="bug-shot-x" title="Remove" aria-label=${`Remove screenshot ${index + 1}`}
                onClick=${() => setShots((list) => list.filter((_, at) => at !== index))}><${Icon} name="close" size=${10} /></button>
            </figure>`)}
        </div>`}
      <div class="bug-add">
        <button type="button" class="link-btn" disabled=${shots.length >= 4} onClick=${() => picker.current?.click()}><${Icon} name="plus" size=${12} />${s.phone ? 'Add screenshot (photos or camera)' : 'Add screenshot'}</button>
        <span class="hint">${s.phone ? 'up to 4' : 'or paste (⌘V) or drop one here · up to 4'}</span>
        <input ref=${picker} type="file" accept="image/*" multiple hidden onChange=${(event) => { addFiles([...event.currentTarget.files]); event.currentTarget.value = ''; }} />
      </div>
      ${needsClone && html`<p class="bug-note is-warn">The board's code is not on this Mac as a T3 Code project yet, so there is nowhere to fix it. <${CopyForAgent} kind="clone" /></p>`}
      ${error && html`<p class="hint is-error bug-note">${error}</p>`}
      ${s.phone ? html`
        <div class="phone-foot">
          <button class="btn btn-primary phone-wide" type="submit" disabled=${!text.trim() || sending}>${sending ? 'Starting…' : 'Send to an agent'}</button>
        </div>` : html`
      <div class="picker-foot">
        <span class="start-note">⌘Enter sends</span>
        <span class="spacer"></span>
        <button class="btn btn-small btn-primary" type="submit" disabled=${!text.trim() || sending}>${sending ? 'Starting…' : 'Send to an agent'}</button>
      </div>`}
    </form>`;
}

function Help() {
  return html`
    <div class="help" role="dialog" aria-label="Keyboard shortcuts">
      <div class="picker-head">Keyboard shortcuts</div>
      <dl>
        ${SHORTCUTS.map(([keys, what]) => html`<dt><kbd>${keys}</kbd></dt><dd>${what}</dd>`)}
      </dl>
      <p class="hint">A click opens the session in T3 Code and shows it in the panel on the right, ⌘-click only in the panel, a double-click in T3 Code (change them in Settings). ⌥-click adds to the selection, Shift-click selects a range.</p>
    </div>`;
}

// ---------- phone-only sheets (see "Phone layout" in docs/ARCHITECTURE.md) ----------

const MODES = [{ id: 'list', label: 'List', icon: 'list' }, { id: 'board', label: 'Board', icon: 'board' }];

// The View sheet: List / Board, select mode, then the view options and the project filter as on the desktop.
function PhoneOptions() {
  const { s, a } = useApp();
  const mode = s.ui.mode === 'board' ? 'board' : 'list';
  return html`
    <div class="phone-options">
      <div class="seg" role="group" aria-label="Layout">
        ${MODES.map((option) => html`
          <button key=${option.id} class=${cx('seg-btn', mode === option.id && 'is-on')} aria-pressed=${mode === option.id}
            onClick=${() => a.setUi({ mode: option.id })}><${Icon} name=${option.icon} />${option.label}</button>`)}
      </div>
      <button class="btn phone-wide" onClick=${() => { a.closePopover(); a.startSelecting([]); }}><${Icon} name="check" />Select sessions</button>
      <${ViewOptions} />
      <${ProjectFilter} />
    </div>`;
}

// The select bar's ⋯: what did not fit in the bar.
function SelectMore({ spec }) {
  const { d, a } = useApp();
  const ids = spec.ids ?? [];
  const allHidden = ids.length > 0 && ids.every((id) => d.ctx.board.threads[id]?.hidden);
  return html`<${Menu} label="Selected sessions" items=${[
    { label: 'Set stage…', icon: 'layers', disabled: ids.length === 0, run: () => a.openPopover({ kind: 'stages', ids }) },
    { label: allHidden ? 'Unhide' : 'Hide', icon: allHidden ? 'eye' : 'eye-off', disabled: ids.length === 0, run: () => a.setHidden(ids, !allHidden) },
    { label: 'Add to Today', icon: 'layers', disabled: ids.length === 0, run: () => a.addSessionsToToday(ids) },
    { separator: true },
    { label: 'Select all in this view', icon: 'check-circle', run: () => a.selectAll() },
    { label: 'Clear selection', icon: 'close', disabled: ids.length === 0, run: () => a.clearSelected() },
  ]} />`;
}

// A tag's "Move into…": the tags it may go inside (the same rule as a drop on a tag).
function TagInto({ spec }) {
  const { d, a } = useApp();
  const node = d.ctx.tree.byId.get(spec.id);
  if (!node) return null;
  const targets = flattenTree(d.ctx.tree).filter((other) => other.id !== node.parentId && placeFolder(d.ctx.tree, node.id, other.id, 'inside').ok);
  return html`<${Menu} label=${`Move ${node.folder.name} into`} items=${targets.map((other) => ({
    label: folderPathLabel(d.ctx.tree, other.id) || other.folder.name, icon: 'tag', run: () => a.placeTag(node.id, other.id, 'inside'),
  }))} />`;
}

// The ⋯ of a task on Today (a phone has no drag, keys or hover buttons there).
function TaskMenu({ spec }) {
  const { s, d, a } = useApp();
  const row = d.today.open.find((other) => other.item.id === spec.id);
  if (!row) return null;
  const { item, thread, ticket } = row;
  const top = d.today.open.filter((other) => other.depth === 0 && other.open);
  const siblings = d.today.open.filter((other) => other.open && (other.item.parentId ?? null) === (item.parentId ?? null));
  const at = siblings.findIndex((other) => other.item.id === item.id);
  const parent = item.parentId ? d.today.open.find((other) => other.item.id === item.parentId) : null;
  const canStart = s.data?.t3?.actions?.ok !== false;
  const nest = nestTargets(d.today.open, item.id).filter((other) => other.item.id !== item.parentId);
  return html`<${Menu} label=${`Actions for ${row.title}`} items=${[
    row.open && item.parentId == null && top[0] && top[0].item.id !== item.id && { label: 'Do it now (move to the top)', icon: 'arrow-up', run: () => a.moveTaskTo(item.id, top[0].item.id) },
    at > 0 && { label: 'Move up', icon: 'arrow-up', run: () => a.stepTask(item.id, -1) },
    at !== -1 && at < siblings.length - 1 && { label: 'Move down', icon: 'arrow-down', run: () => a.stepTask(item.id, 1) },
    at > 0 && { label: 'Make it a subtask of the task above', icon: 'arrow-right', run: () => a.indentTask(item.id) },
    parent && { label: `Move out of “${String(parent.title ?? '').slice(0, 40)}”`, icon: 'arrow-left', run: () => a.outdentTask(item.id) },
    nest.length > 0 && { label: 'Move under…', icon: 'arrow-right', run: () => a.openPopover({ kind: 'nest', id: item.id }) },
    row.open && spec.onAddSubtask && { label: 'Add subtask', icon: 'plus', run: () => spec.onAddSubtask() },
    item.kind === 'todo' && { label: 'Rename…', icon: 'edit', run: () => a.openPopover({ kind: 'task-rename', id: item.id, text: item.text ?? '' }) },
    item.kind === 'thread' && thread && thread.machine?.local !== false && t3Owned(thread) && { label: 'Rename…', icon: 'edit', run: () => a.openPopover({ kind: 'rename', id: thread.id }) },
    row.open && item.parentId == null && !thread && item.kind !== 'thread' && { label: 'Start a session…', icon: 'play', disabled: !canStart, hint: canStart ? undefined : 'not reachable', run: () => a.openPopover({ kind: 'start', taskId: item.id, text: row.title, title: row.title }) },
    item.kind !== 'thread' && !thread && { label: 'Tie to a session…', icon: 'link', run: () => a.openPopover({ kind: 'tie', id: item.id }) },
    item.kind !== 'thread' && item.threadId && { label: 'Untie the session', icon: 'close', run: () => a.linkTaskTo(item.id, null) },
    thread && { label: 'Open the session', icon: 'open', run: () => { a.select(thread.id, { open: false }); a.openPanel(); } },
    !thread && ticket?.url && { label: 'Open the ticket in Linear', icon: 'open', run: () => a.openOutside(ticket.url) },
    { separator: true },
    { label: 'Take off Today', icon: 'trash', danger: true, run: () => a.removeTaskFromToday(item.id) },
  ]} />`;
}

// "Move under…": the open tasks this one may go under (not itself or anything under it).
function NestPicker({ spec }) {
  const { d, a } = useApp();
  const row = d.today.open.find((other) => other.item.id === spec.id);
  if (!row) return null;
  const targets = nestTargets(d.today.open, row.item.id).filter((other) => other.item.id !== row.item.parentId);
  return html`
    <div class="picker-list nest-picker">
      ${targets.length === 0 && html`<p class="hint">No other open task to go under.</p>`}
      ${targets.map((other) => html`
        <button key=${other.item.id} class="menu-item" style=${`--depth: ${other.depth}`} onClick=${() => { a.closePopover(); a.nestTaskUnder(row.item.id, other.item.id); }}>
          <span class="menu-label nest-label">${other.title}</span>
        </button>`)}
    </div>`;
}

// "Tie to a session…": find an open session, as in Pool.
function TiePicker({ spec }) {
  const { d, a } = useApp();
  const [query, setQuery] = useState('');
  const sessions = d.today.pool.threads.filter((thread) => poolMatches(`${thread.title} ${projectTitle(thread, d.ctx)} ${thread.branch ?? ''}`, query));
  return html`
    <div class="tie-picker">
      <input class="tie-search" type="search" value=${query} placeholder="Find a session" aria-label="Find a session" enterkeyhint="search"
        onInput=${(event) => setQuery(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />
      <div class="picker-list">
        ${sessions.length === 0 && html`<p class="hint">${query ? 'No session matches.' : 'No open session to tie.'}</p>`}
        ${sessions.slice(0, 60).map((thread) => html`
          <button key=${thread.id} class="menu-item tie-row" onClick=${() => { a.closePopover(); a.linkTaskTo(spec.id, thread.id); }}>
            <span class="menu-label">${thread.title || 'Untitled session'}</span>
            <span class="menu-hint">${projectTitle(thread, d.ctx)}</span>
          </button>`)}
      </div>
    </div>`;
}

// Rename a to-do on a phone (no double-click there).
function TaskRename({ spec }) {
  const { a } = useApp();
  const [text, setText] = useState(spec.text ?? '');
  const clean = text.replace(/\s+/g, ' ').trim();
  const save = () => { a.closePopover(); if (clean && clean !== spec.text) a.renameTask(spec.id, clean); };
  return html`
    <form class="rename-box" onSubmit=${(event) => { event.preventDefault(); save(); }}>
      <input type="text" value=${text} maxLength=${300} aria-label="The task" enterkeyhint="done"
        onInput=${(event) => setText(event.currentTarget.value)} onKeyDown=${(event) => event.stopPropagation()} />
      <div class="phone-foot">
        <button class="btn btn-quiet" type="button" onClick=${() => a.closePopover()}>Cancel</button>
        <button class="btn btn-primary phone-wide" type="submit" disabled=${!clean}>Save</button>
      </div>
    </form>`;
}

const KINDS = {
  'phone-options': PhoneOptions, 'select-more': SelectMore, 'tag-into': TagInto, 'task-menu': TaskMenu, nest: NestPicker, tie: TiePicker, 'task-rename': TaskRename,
  'thread-menu': ThreadMenu, 'folder-menu': FolderMenu, 'stage-menu': StageMenu,
  stages: StagePicker, folders: FolderPicker, look: LookPicker, remind: RemindPicker, priority: PriorityPicker, previews: PreviewList, status: StatusList, 'view-options': ViewOptions, 'project-filter': ProjectFilter, rename: RenameBox, send: SendBox, start: StartBox, notes: NotesCard, pr: PrCard, 'more-links': MoreLinks, tags: TagsCard, settings: Settings, help: Help, bug: BugBox,
};

// ---------- frame: placement and closing ----------

function place(el, anchor) {
  const margin = 8;
  const { offsetWidth: width, offsetHeight: height } = el;
  let left = anchor.x ?? margin;
  let top = anchor.y ?? margin;
  if (left + width > window.innerWidth - margin) left = Math.max(margin, (anchor.right ?? window.innerWidth - margin) - width);
  if (left + width > window.innerWidth - margin) left = window.innerWidth - margin - width;
  if (top + height > window.innerHeight - margin) {
    const above = (anchor.top ?? top) - height;
    top = above >= margin ? above : Math.max(margin, window.innerHeight - margin - height);
  }
  el.style.left = `${Math.max(margin, left)}px`;
  el.style.top = `${Math.max(margin, top)}px`;
}

function Frame({ spec }) {
  const { a } = useApp();
  const ref = useRef(null);
  useLayoutEffect(() => { if (ref.current) place(ref.current, spec.anchor ?? {}); });
  // Content that grows after opening (screenshots added, an error shown) moves the box back into the window.
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return undefined;
    const watcher = new ResizeObserver(() => { if (ref.current) place(ref.current, spec.anchor ?? {}); });
    watcher.observe(ref.current);
    return () => watcher.disconnect();
  }, []);
  useEffect(() => {
    const onDown = (event) => { if (!ref.current?.contains(event.target)) a.closePopover(); };
    const onScroll = (event) => { if (!ref.current?.contains(event.target)) a.closePopover(); };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', a.closePopover);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', a.closePopover);
    };
  }, []);
  const Content = KINDS[spec.kind];
  if (!Content) return null;
  // A list opened by hovering stays while the pointer is on it and goes shortly after it leaves.
  const hover = spec.hover ? { onMouseEnter: () => a.hoverKeep(), onMouseLeave: () => a.hoverLeave(spec.key) } : {};
  return html`<div class=${cx('popover', ['previews', 'status', 'pr', 'more-links', 'notes'].includes(spec.kind) && 'popover-wide')} ref=${ref} ...${hover}><${Content} spec=${spec} /></div>`;
}

// On a phone every popover is a bottom sheet: no placing, and no closing on outside presses, scrolls or
// resizes (the keyboard opening scrolls and resizes the page). The backdrop, Done, Escape and Back close it.
function Sheet({ spec }) {
  const { s, d, a } = useApp();
  const Content = KINDS[spec.kind];
  if (!Content) return null;
  const title = sheetTitle(spec, {
    threadTitle: (id) => d.ctx.threadsById.get(id)?.title,
    tagName: (id) => d.ctx.tree.byId.get(id)?.folder.name,
    stageName: (id) => d.ctx.board.stages.find((stage) => stage.id === id)?.name,
  });
  return html`
    <div class="sheet-backdrop" onClick=${() => a.closePopover()}></div>
    <div class=${cx('popover', 'is-sheet', `sheet-${spec.kind}`)} role="dialog" aria-label=${title || 'Sheet'}>
      <div class="sheet-head">
        <span class="sheet-grip" aria-hidden="true"></span>
        <strong class="sheet-title">${title}</strong>
        <button class=${cx('sheet-done', sheetCloseWord(spec.kind) === 'Cancel' && 'is-cancel')} onClick=${() => a.closePopover()}>${sheetCloseWord(spec.kind)}</button>
      </div>
      <div class="sheet-body"><${Content} spec=${spec} /></div>
    </div>`;
}

let frameSeq = 0;
const frameKeys = new WeakMap();

export function PopoverHost() {
  const { s } = useApp();
  const spec = s.popover;
  if (!spec) return null;
  // A new popover is a new frame, so focus and local state never leak from the last one.
  if (!frameKeys.has(spec)) frameKeys.set(spec, ++frameSeq);
  if (s.phone) return html`<${Sheet} key=${frameKeys.get(spec)} spec=${spec} />`;
  return html`<${Frame} key=${frameKeys.get(spec)} spec=${spec} />`;
}
