import { html, useLayoutEffect, useRef, useState } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { parseMarkdown } from '../lib/markdown.js';
import { elsewhereMarks, previewWords, prTone, prWords, shortMachineName, statusLabel, ticketTone } from '../lib/threads.js';
import { FOLDER_COLORS, folderPathLabel } from '../lib/folders.js';
import { fullTime, timeLabel, untilLabel } from '../lib/time.js';
import { agentRequest } from '../lib/agentHelp.js';
import { IMPORTANCE, dueLabel } from '../lib/priority.js';

const stop = (event) => event.stopPropagation();

/** The small mark of a Claude Code session (read from ~/.claude on this Mac); nothing for a T3 Code one. */
export function ClaudeMark({ thread, size = 12 }) {
  if (thread?.source !== 'claude') return null;
  return html`<span class="mark claude-mark" title="Claude Code session"><${Icon} name="claude" size=${size} /><span class="sr-only">Claude Code session</span></span>`;
}

/** The coloured dot plus the status in words; colour never stands alone. */
export function StatusTag({ thread, compact = false }) {
  const lane = thread.lane ?? 'idle';
  const pulse = lane === 'working' && thread.status !== 'waiting';
  return html`
    <span class=${cx('status', `lane-${lane}`, compact && 'status-compact')}>
      <span class=${cx('dot', pulse && 'dot-pulse')} aria-hidden="true"></span>
      <span class="status-text">${statusLabel(thread)}</span>
    </span>`;
}

const PR_ICONS = { merged: 'merged', closed: 'x-circle', draft: 'draft', failing: 'alert', changes: 'edit', approved: 'check', review: 'pr' };

/** A pull request on a row or card. Resting the pointer on it shows its state and a button to copy the link. */
export function PrChip({ pr }) {
  const { a } = useApp();
  if (!pr) return null;
  const tone = prTone(pr);
  const words = prWords(pr).join(' · ');
  const key = `pr:${pr.repo ?? ''}#${pr.number ?? ''}`;
  return html`
    <a class=${cx('chip', 'chip-pr', `pr-${tone}`)} href=${pr.url || undefined} target="_blank" rel="noopener noreferrer"
      aria-label=${`${pr.repo ?? 'PR'}#${pr.number ?? '?'}: ${words}`}
      onMouseEnter=${(event) => a.hoverOpen({ kind: 'pr', anchor: below(event.currentTarget), key, pr })}
      onMouseLeave=${() => a.hoverLeave(key)}
      onClick=${stop} onDblClick=${stop} draggable=${false}>
      <${Icon} name=${PR_ICONS[tone] ?? 'pr'} size=${12} />
      <span>#${pr.number ?? '?'}</span>
      <span class="sr-only">${words}</span>
    </a>`;
}

// Linear-style state marks: empty ring, half ring, tick, cross, dashed ring.
export function TicketMark({ tone }) {
  const ring = html`<circle cx="6" cy="6" r="4.25" stroke-dasharray=${tone === 'triage' ? '2 1.6' : undefined} />`;
  const inner = {
    started: html`<path d="M6 3.2a2.8 2.8 0 0 1 0 5.6z" fill="currentColor" stroke="none" />`,
    done: html`<path d="M4 6.2l1.4 1.4L8.1 4.6" />`,
    canceled: html`<path d="M4.4 4.4l3.2 3.2M7.6 4.4L4.4 7.6" />`,
  }[tone];
  return html`
    <svg class="icon" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ring}${inner}</svg>`;
}

export function TicketChip({ ticket }) {
  if (!ticket?.id) return null;
  const tone = ticketTone(ticket);
  const state = ticket.stateName ?? 'state unknown';
  return html`
    <a class=${cx('chip', 'chip-ticket', `ticket-${tone}`)} href=${ticket.url || undefined} target="_blank" rel="noopener noreferrer"
      title=${`${ticket.id} · ${state}${ticket.title ? `\n${ticket.title}` : ''}`} onClick=${stop} onDblClick=${stop} draggable=${false}>
      <${TicketMark} tone=${tone} />
      <span>${ticket.id}</span>
      <span class="sr-only">${state}</span>
    </a>`;
}

/**
 * A link to the session's preview deployment (from its open PRs), when a CI bot posted one.
 * One link: the chip opens it. Several: resting the pointer on the chip lists them to choose from;
 * a click on the chip itself still opens the first one (the page).
 */
export function PreviewChip({ previews, id, compact = false }) {
  const { s, a } = useApp();
  const list = previews ?? [];
  if (list.length === 0) return null;
  const first = list.find((item) => item.kind !== 'api') ?? list[0];
  const many = list.length > 1;
  const key = `previews:${id ?? first.url}`;
  const words = previewWords(first);
  return html`
    <a class=${cx('chip', 'chip-preview', compact && 'is-compact')} href=${first.url} target="_blank" rel="noopener noreferrer"
      title=${many ? undefined : `Open the preview\n${words.address}`} aria-haspopup=${many ? 'menu' : undefined}
      onMouseEnter=${many ? (event) => a.hoverOpen({ kind: 'previews', anchor: below(event.currentTarget), key, previews: list, first: first.url }) : undefined}
      onMouseLeave=${many ? () => a.hoverLeave(key) : undefined}
      onClick=${many && s.phone
        // A phone has no hover: a tap on a chip with several links lists them in a sheet.
        ? (event) => { event.preventDefault(); event.stopPropagation(); a.openPopover({ kind: 'previews', key, previews: list, first: first.url }); }
        : stop} onDblClick=${stop} draggable=${false}>
      <${Icon} name="eye" size=${12} />${compact ? html`<span class="sr-only">Preview</span>` : html`<span>Preview</span>`}${many && html`<span class="chip-count">${list.length}</span>`}
    </a>`;
}

// Which tone a group of PRs shows: the one that needs you most among the open ones, else the newest state.
const PR_TONE_ORDER = ['failing', 'changes', 'review', 'approved', 'draft', 'merged', 'closed'];

function groupTone(prs) {
  const tones = prs.map(prTone);
  return PR_TONE_ORDER.find((tone) => tones.includes(tone)) ?? 'review';
}

/** Several links of one kind as one chip with a count; hovering lists them all. */
function GroupChip({ kind, thread, prs = [], tickets = [] }) {
  const { s, a } = useApp();
  const many = kind === 'pr' ? prs.length : tickets.length;
  const key = `group:${kind}:${thread.id}`;
  const heading = kind === 'pr' ? `${many} pull requests` : `${many} Linear tickets`;
  const open = (event) => a.hoverOpen({ kind: 'more-links', anchor: below(event.currentTarget), key, prs, tickets, heading });
  const tone = kind === 'pr' ? groupTone(prs) : null;
  if (s.phone) {
    // A phone: a tap lists them in a sheet (on rows chips are display only; the row takes the tap).
    return html`
      <button class=${cx('chip', 'chip-group', kind === 'pr' ? `chip-pr pr-${tone}` : 'chip-ticket')} aria-label=${heading} aria-haspopup="dialog"
        onClick=${(event) => { event.stopPropagation(); a.openPopover({ kind: 'more-links', key, prs, tickets, heading }); }}>
        <${Icon} name=${kind === 'pr' ? 'pr' : 'ticket'} size=${12} /><span>${many} ${kind === 'pr' ? 'PRs' : 'tickets'}</span>
      </button>`;
  }
  return html`
    <span class=${cx('chip', 'chip-group', kind === 'pr' ? `chip-pr pr-${tone}` : 'chip-ticket')} tabindex="0" aria-label=${heading}
      onMouseEnter=${open} onFocus=${open} onMouseLeave=${() => a.hoverLeave(key)} onBlur=${() => a.hoverLeave(key)} onClick=${stop}>
      <${Icon} name=${kind === 'pr' ? 'pr' : 'ticket'} size=${12} /><span>${many} ${kind === 'pr' ? 'PRs' : 'tickets'}</span>
    </span>`;
}

/**
 * The links of a row or card, at most three chips: pull requests, tickets, previews. One of a kind shows
 * itself; several show a count, and hovering lists them. Open pull requests come first in the list.
 */
export function LinkChips({ thread, compact = false, max = null }) {
  const prs = [...(thread.prs ?? [])].sort((x, y) => (x.state === 'open' ? 0 : 1) - (y.state === 'open' ? 0 : 1));
  const tickets = thread.tickets ?? [];
  if (prs.length + tickets.length === 0 && !(thread.previews?.length > 0)) return null;
  if (max != null) {
    // At most `max` chips, then "+N" for the rest (a phone row; the session page lists them all).
    const chips = [
      prs.length === 1 ? html`<${PrChip} key="pr" pr=${prs[0]} />` : prs.length > 1 ? html`<${GroupChip} key="prs" kind="pr" thread=${thread} prs=${prs} />` : null,
      tickets.length === 1 ? html`<${TicketChip} key="ticket" ticket=${tickets[0]} />` : tickets.length > 1 ? html`<${GroupChip} key="tickets" kind="ticket" thread=${thread} tickets=${tickets} />` : null,
      thread.previews?.length > 0 ? html`<${PreviewChip} key="preview" previews=${thread.previews} id=${thread.id} compact=${compact} />` : null,
    ].filter(Boolean);
    const rest = chips.length - max;
    return html`${chips.slice(0, max)}${rest > 0 && html`<span class="chip chip-more">+${rest}</span>`}`;
  }
  return html`
    ${prs.length === 1 ? html`<${PrChip} pr=${prs[0]} />` : prs.length > 1 && html`<${GroupChip} kind="pr" thread=${thread} prs=${prs} />`}
    ${tickets.length === 1 ? html`<${TicketChip} ticket=${tickets[0]} />` : tickets.length > 1 && html`<${GroupChip} kind="ticket" thread=${thread} tickets=${tickets} />`}
    <${PreviewChip} previews=${thread.previews} id=${thread.id} compact=${compact} />`;
}

export function TimeAgo({ iso, now, class: className = '' }) {
  const label = timeLabel(iso, now);
  if (!label) return html`<span class=${cx('time', className)}></span>`;
  return html`<time class=${cx('time', className)} datetime=${iso} title=${`Last activity ${fullTime(iso)}`}>${label}</time>`;
}

/** The bell on a row or card: when the owner asked to be reminded. A click opens the picker. */
export function ReminderChip({ at, now, onOpen }) {
  if (at == null) return null;
  const due = at <= now;
  const label = due ? 'Check now' : untilLabel(at, now);
  return html`
    <button class=${cx('chip', 'chip-remind', due && 'is-due')} title=${`Reminder: ${fullTime(at)}${due ? ' (due)' : ''}. Click to change.`}
      onClick=${(event) => { event.stopPropagation(); onOpen(event.currentTarget); }} onDblClick=${stop} draggable=${false}>
      <${Icon} name="bell" size=${12} /><span>${label}</span>
    </button>`;
}

/** How important, in marks: "!", "!!" or "!!!" in the colour of that level. Nothing for "not important". */
export function ImportanceMark({ level }) {
  if (!level) return null;
  return html`<span class=${cx('imp', `imp-${level}`)} aria-hidden="true">${IMPORTANCE[level].mark}</span>`;
}

/**
 * A session's priority on a row or card: importance marks, a bolt when urgent, the deadline in words.
 * Nothing when nothing is set. A click opens the picker.
 */
export function PriorityChip({ priority, now, onOpen }) {
  if (!priority?.any) return null;
  const { importance, urgent, urgentBy, dueAt, overdue } = priority;
  const words = [
    importance > 0 ? IMPORTANCE[importance].label : null,
    urgent ? (urgentBy === 'deadline' ? 'urgent (the deadline is close)' : 'urgent') : null,
    dueAt != null ? `deadline ${fullTime(dueAt)}` : null,
  ].filter(Boolean).join(', ');
  return html`
    <button class=${cx('chip', 'chip-prio', urgent && 'is-urgent', overdue && 'is-overdue')} title=${`${words}. Click to change.`}
      onClick=${(event) => { event.stopPropagation(); onOpen(event.currentTarget); }} onDblClick=${stop} draggable=${false}>
      <${ImportanceMark} level=${importance} />
      ${urgent && html`<${Icon} name="bolt" size=${11} />`}
      ${dueAt != null && html`<span>${dueLabel(dueAt, now)}</span>`}
      <span class="sr-only">${words}</span>
    </button>`;
}

/** A session's tags in a row or card: the first one, and "+2" for the rest (all of them in the tooltip). */
export function TagsWhere({ labels, look, short = false, threadId = null }) {
  const { a } = useApp();
  if (!labels || labels.length === 0) return null;
  // `short`: only the tag's own name ("Invoices"), where there is no room for its whole path.
  const first = short ? labels[0].split(' / ').at(-1) : labels[0];
  // With more than one tag, resting the pointer on them shows them all (with `threadId`).
  const peek = threadId && labels.length > 1;
  const key = `tags:${threadId}`;
  const open = peek ? (event) => a.hoverOpen({ kind: 'tags', anchor: below(event.currentTarget), key, threadId }) : undefined;
  return html`
    <span class=${cx('where-folder', peek && 'is-peek')} title=${peek ? undefined : labels.join('\n')} tabindex=${peek ? 0 : undefined}
      aria-label=${peek ? `Tags: ${labels.join(', ')}` : undefined}
      onMouseEnter=${open} onFocus=${open} onMouseLeave=${peek ? () => a.hoverLeave(key) : undefined} onBlur=${peek ? () => a.hoverLeave(key) : undefined}>
      <${FolderIcon} look=${look} size=${11} small=${true} /><span>${first}</span>
      ${labels.length > 1 && html`<span class="where-more">+${labels.length - 1}</span>`}
    </span>`;
}

/**
 * Every tag of a session side by side, each with its own icon and short name: for the title line, where
 * there is room. When room runs short each name is cut (…) rather than any tag being dropped; the full path is
 * in each tag's tooltip. A click shows that tag's sessions.
 */
export function TagsInline({ threadId }) {
  const { d, a } = useApp();
  const ids = d.ctx.foldersOf.get(threadId) ?? [];
  if (ids.length === 0) return null;
  return html`${ids.map((id) => {
    const label = folderPathLabel(id, d.ctx.tree);
    if (!label) return null;
    return html`
      <button key=${id} class="where-folder tag-inline" title=${`${label}. Click to show its sessions.`}
        onClick=${(event) => { event.stopPropagation(); a.setView({ type: 'folder', id }); }} onDblClick=${(event) => event.stopPropagation()}>
        <${FolderIcon} look=${d.ctx.looks.get(id)} size=${11} small=${true} /><span>${label.split(' / ').at(-1)}</span>
      </button>`;
  })}`;
}

/** The computer a session lives on, for rows and cards (shown when there is more than one computer). */
export function MachineMark({ thread }) {
  const name = thread.machine?.name;
  if (!name) return null;
  return html`<span class="where-machine" title=${`On ${name}`}><${Icon} name="monitor" size=${11} /><span>${shortMachineName(name)}</span></span>`;
}

/**
 * A Claude Code chat from another Mac: a small computer chip with that Mac's name (`chip` false leaves it out,
 * e.g. when the list is already cut by computer) and "as of 14:02" while that Mac is not heard from.
 */
export function ElsewhereMarks({ thread, now, chip = true }) {
  const marks = elsewhereMarks(thread, now);
  if (!marks.chip && !marks.asOf) return null;
  return html`
    ${chip && marks.chip && html`<span class="mac-chip" title=${`On ${thread.machine.name}`}><${Icon} name="monitor" size=${11} /><span>${marks.chip}</span></span>`}
    ${marks.asOf && html`<span class="as-of" title=${`${thread.machine?.name ?? 'That Mac'} was last heard ${fullTime(thread.asOf)}; this is what was read then`}>${marks.asOf}</span>`}`;
}

/** The note count on a row or card. With `threadId`, resting the pointer on it shows the notes. */
export function NotesCount({ count, threadId = null }) {
  const { a } = useApp();
  if (!count?.total) return null;
  const label = `${count.total} note${count.total === 1 ? '' : 's'}${count.open < count.total ? `, ${count.open} open` : ''}`;
  const key = `notes:${threadId}`;
  const open = threadId ? (event) => a.hoverOpen({ kind: 'notes', anchor: below(event.currentTarget), key, threadId }) : undefined;
  return html`
    <span class="notes-count" tabindex=${threadId ? 0 : undefined} title=${threadId ? undefined : label} aria-label=${label}
      onMouseEnter=${open} onFocus=${open} onMouseLeave=${threadId ? () => a.hoverLeave(key) : undefined} onBlur=${threadId ? () => a.hoverLeave(key) : undefined}>
      <${Icon} name="note" size=${12} /><span>${count.total}</span>
    </span>`;
}

/** A note in one line, for a row: its words with the Markdown marks taken out. */
export function noteLine(text) {
  return String(text ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_`#>]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/^\s*[-+]\s+/gm, '').replace(/\s+/g, ' ').trim();
}

/** A folder's colour as a CSS value: one of our named tones, a hex value, or nothing. */
export function folderColor(color) {
  if (!color) return null;
  if (FOLDER_COLORS.includes(color)) return `var(--fc-${color})`;
  return /^#[0-9a-fA-F]{3,8}$/.test(color) ? color : null;
}

/**
 * A tag's colour as style variables: `--tc` is the colour, `--tl` `--tm` `--th` move it for a
 * subtag's shade (the stylesheet does the maths, so it follows light and dark).
 */
export function tagStyle(look) {
  const base = folderColor(look?.base);
  if (!base) return undefined;
  const style = { '--tc': base };
  if (look.shade) Object.assign(style, { '--tl': look.shade.l, '--tm': look.shade.c, '--th': look.shade.h });
  return style;
}

/**
 * A tag's mark. With an emoji: the emoji alone, nothing behind it (a tint made it hard to see); only a
 * colour the owner chose himself is shown behind it, softly. Without one: the tag sign in the tag's colour.
 * `look` comes from `ctx.looks`.
 */
export function FolderIcon({ look, size = 14, small = false }) {
  const emoji = look?.emoji ?? null;
  const style = emoji && look.colorAuto ? undefined : tagStyle(look);
  return html`
    <span class=${cx('folder-ico', style && 'has-color', style && look.shade && 'is-shade', emoji && 'has-emoji', small && 'is-small')} style=${style}>
      ${emoji ? html`<span class="tag-emoji" aria-hidden="true">${emoji}</span>` : html`<${Icon} name="tag" size=${size} />`}
    </span>`;
}

function Inline({ tokens }) {
  return tokens.map((token) => {
    if (token.type === 'code') return html`<code>${token.text}</code>`;
    if (token.type === 'bold') return html`<strong><${Inline} tokens=${token.children ?? [{ type: 'text', text: token.text }]} /></strong>`;
    if (token.type === 'link') return html`<a href=${token.href} target="_blank" rel="noopener noreferrer">${token.text}</a>`;
    return token.text;
  });
}

/** Note text as elements built from parsed tokens; the text itself is never used as HTML. */
export function Markdown({ text }) {
  const blocks = parseMarkdown(text);
  return html`
    <div class="md">
      ${blocks.map((block) => {
        if (block.type === 'ul') return html`<ul>${block.items.map((item) => html`<li><${Inline} tokens=${item} /></li>`)}</ul>`;
        if (block.type === 'ol') return html`<ol>${block.items.map((item) => html`<li><${Inline} tokens=${item} /></li>`)}</ol>`;
        return html`<p>${block.lines.map((line, index) => html`${index > 0 && html`<br />`}<${Inline} tokens=${line} />`)}</p>`;
      })}
    </div>`;
}

/** A text field for a name: Enter or blur saves, Esc cancels. */
export function NameInput({ value = '', placeholder, onSave, onCancel, maxLength = 64, class: className = '' }) {
  const phone = Boolean(useApp()?.s?.phone);
  // The typed text lives here. Bound straight to the `value` it started from, every redraw of the page
  // (new data every few seconds, the clock) would put the field back to that and wipe what was typed.
  const [text, setText] = useState(value);
  const done = useRef(false);
  const input = useRef(null);
  // Focus after the field is in the page; a ref callback runs too early for that.
  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const finish = (input, save) => {
    if (done.current) return;
    done.current = true;
    const text = input.value.replace(/\s+/g, ' ').trim();
    if (save && text && text !== value) onSave(text);
    else onCancel();
  };
  const field = html`
    <input class=${cx('name-input', className)} type="text" value=${text} placeholder=${placeholder} maxlength=${maxLength}
      ref=${input} enterkeyhint=${phone ? 'done' : undefined}
      onInput=${(event) => setText(event.currentTarget.value)}
      onClick=${stop} onDblClick=${stop}
      onKeyDown=${(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') finish(event.currentTarget, true);
        if (event.key === 'Escape') finish(event.currentTarget, false);
      }}
      onBlur=${(event) => finish(event.currentTarget, true)} />`;
  if (!phone) return field;
  // A phone has no Esc: ✓ saves and × cancels. A press on them keeps the focus in the field (no blur save first).
  const keep = (event) => event.preventDefault();
  return html`
    <span class="name-edit">
      ${field}
      <button type="button" class="icon-btn name-ok" aria-label="Save" onPointerDown=${keep} onMouseDown=${keep}
        onClick=${(event) => { event.stopPropagation(); if (input.current) finish(input.current, true); }}><${Icon} name="check" size=${16} /></button>
      <button type="button" class="icon-btn name-cancel" aria-label="Cancel" onPointerDown=${keep} onMouseDown=${keep}
        onClick=${(event) => { event.stopPropagation(); if (input.current) finish(input.current, false); }}><${Icon} name="close" size=${16} /></button>
    </span>`;
}

// "Copy for your agent": copies a ready request (see lib/agentHelp.js) to paste into Claude Code or Codex.
export function CopyForAgent({ kind, error = '', ask = null, label = 'Copy for your agent', class: className = '' }) {
  const { a } = useApp();
  const copy = async (event) => {
    event.stopPropagation();
    const folder = await agentFolder();
    try {
      await navigator.clipboard.writeText(agentRequest(kind, { folder, error, ask }));
      a.toast?.({ text: 'Copied. Paste it to your agent (Claude Code, Codex…)' });
    } catch {
      a.toast?.({ kind: 'error', text: 'Could not copy: the browser said no' });
    }
  };
  return html`<button type="button" class=${cx('link-btn', 'agent-copy', className)} title="A ready request for Claude Code, Codex or another agent" onClick=${copy}>
    <${Icon} name="bot" size=${12} />${label}</button>`;
}

let folderOnce = null;
/** The board's folder on this Mac, asked once; null from another Mac or when the server does not say. */
export function agentFolder() {
  folderOnce ??= fetch('/api/agent-hints').then((res) => (res.ok ? res.json() : null)).then((hints) => hints?.folder ?? null).catch(() => null);
  return folderOnce;
}