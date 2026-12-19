import { html, useEffect, useLayoutEffect, useRef, useState } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { ClaudeMark, FolderIcon, ImportanceMark, Markdown, PrChip, PreviewChip, StatusTag, TicketChip } from './bits.js';
import { IMPORTANCE, dueLabel } from '../lib/priority.js';
import { Notes } from './Notes.js';
import { PanelDock } from './Phone.js';
import { ownFolderIds } from '../lib/folders.js';
import { elsewhereMarks, folderLabel, forkFamilies, isSettled, livesOn, prTone, prWords, projectTitle, settleState, stageOf, t3Owned, ticketTone, previewWords } from '../lib/threads.js';
import { toolSummary } from '../lib/store.js';
import { agoLabel, formatCount, formatDuration, fullTime, timeLabel, whenLabel } from '../lib/time.js';

// A part of the panel. With `id` it folds, and the panel remembers that (in this browser).
// `section` names a part that does not fold (for the order on a phone, see "Phone layout").
function Section({ id = null, section = null, title, count, children, class: className, openByDefault = true, extra = null }) {
  const { s, a } = useApp();
  const saved = id ? s.ui.panelSections?.[id] : undefined;
  const open = id ? (saved ?? openByDefault) : true;
  const toggle = () => a.setUi({ panelSections: { ...(s.ui.panelSections ?? {}), [id]: !open } });
  return html`
    <section class=${cx('panel-section', className, !open && 'is-folded')} data-section=${id ?? section ?? undefined}>
      <h3>
        ${id
          ? html`<button class="section-toggle" aria-expanded=${open} onClick=${toggle}>
              <${Icon} name=${open ? 'chevron-down' : 'chevron'} size=${11} />${title}${count != null && html`<span class="count">${count}</span>`}
            </button>`
          : html`${title}${count != null && html`<span class="count">${count}</span>`}`}
        ${extra && html`<span class="spacer"></span>${extra}`}
      </h3>
      ${open && children}
    </section>`;
}

// Where the session lives, in one line: project, branch, and the computer when there are two.
// A Claude Code chat from another Mac always names that Mac ("Claude Code · <Mac>"), and "as of 14:02" while it is not heard from.
function WhereLine({ thread }) {
  const { s, d } = useApp();
  const marks = elsewhereMarks(thread, s.now);
  const parts = [
    projectTitle(thread, d.ctx),
    thread.branch,
    !t3Owned(thread) && 'Claude Code',
    (d.manyMachines || marks.chip) && thread.machine?.name,
    marks.asOf,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return html`<p class="where-line" title=${parts.join(' · ')}>${parts.map((part, index) => html`${index > 0 && html`<span class="where-dot">·</span>`}<span>${part}</span>`)}</p>`;
}

// What the owner decides about the session, in one row: priority, reminder, tags, stage.
function Marks({ thread }) {
  const { s, d, a } = useApp();
  const priority = d.priority(thread);
  const remindAt = d.remindAt(thread);
  const due = remindAt != null && remindAt <= s.now;
  const tags = folderLabel(thread, d.ctx);
  const stageId = stageOf(thread, d.ctx);
  const stage = d.ctx.board.stages.find((item) => item.id === stageId);
  const open = (kind, key) => (event) => a.openPopover({ kind, anchor: below(event.currentTarget), ids: [thread.id], key });
  return html`
    <div class="marks" data-section="marks">
      <button class=${cx('mark-btn', priority.any && 'is-set', priority.urgent && 'is-urgent', priority.overdue && 'is-overdue')} title="Importance, urgent, deadline (p)" onClick=${open('priority', 'panel-priority')}>
        ${priority.any
          ? html`<${ImportanceMark} level=${priority.importance} />${priority.urgent && html`<${Icon} name="bolt" size=${12} />`}<span>${priority.dueAt != null ? dueLabel(priority.dueAt, s.now) : priority.importance ? IMPORTANCE[priority.importance].label : 'Urgent'}</span>`
          : html`<${Icon} name="flag" size=${12} /><span>Priority</span>`}
      </button>
      <button class=${cx('mark-btn', remindAt != null && 'is-set', due && 'is-due')} title=${remindAt != null ? `Reminder: ${fullTime(remindAt)} (r)` : 'Remind me to check this session (r)'} onClick=${open('remind', 'panel-remind')}>
        <${Icon} name="bell" size=${12} /><span>${remindAt != null ? (due ? 'Check now' : whenLabel(remindAt, s.now)) : 'Remind'}</span>
      </button>
      <button class=${cx('mark-btn', tags && 'is-set')} title=${tags ? `Tags: ${tags} (t)` : 'Tags (t)'} onClick=${open('folders', 'detail-folders')}>
        <${FolderIcon} look=${d.ctx.looks.get(d.ctx.folderOf.get(thread.id))} size=${12} small=${true} /><span>${tags ? tags.split(', ')[0].split(' / ').at(-1) : 'Tag'}</span>${tags && tags.includes(', ') && html`<span class="where-more">+${tags.split(', ').length - 1}</span>`}
      </button>
      <button class=${cx('mark-btn', stageId && 'is-set')} title="Stage on your board" onClick=${open('stages', 'detail-stages')}>
        <${Icon} name="layers" size=${12} /><span>${stage?.name ?? 'Inbox'}</span>
      </button>
    </div>`;
}

const QUICK_LINKS = 4;

// The session's links at a glance, under the buttons: open pull requests and unfinished tickets first, at
// most four of each, then the preview; "+N" opens the full list further down.
function QuickLinks({ thread }) {
  const { s, a } = useApp();
  const prs = [...(thread.prs ?? [])].sort((x, y) => (x.state === 'open' ? 0 : 1) - (y.state === 'open' ? 0 : 1));
  const finished = (ticket) => ['done', 'canceled'].includes(ticketTone(ticket));
  const tickets = [...(thread.tickets ?? [])].sort((x, y) => Number(finished(x)) - Number(finished(y)));
  const hasPreview = thread.previews?.length > 0;
  if (prs.length + tickets.length === 0 && !hasPreview) return null;
  const shownPrs = prs.slice(0, QUICK_LINKS);
  const shownTickets = tickets.slice(0, QUICK_LINKS);
  const rest = prs.length + tickets.length - shownPrs.length - shownTickets.length;
  const showAll = (event) => {
    a.setUi({ panelSections: { ...(s.ui.panelSections ?? {}), work: true } });
    const scroller = event.currentTarget.closest('.panel-scroll');
    // Only the panel scrolls (scrollIntoView would move the whole window too).
    setTimeout(() => {
      const target = scroller?.querySelector('[data-section="work"]');
      if (!target) return;
      const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTo({ top: Math.max(0, top - 8), behavior: 'smooth' });
    }, 0);
  };
  return html`
    <div class="quick-links" data-section="links" aria-label="Pull requests, tickets and preview">
      ${shownPrs.map((pr) => html`<${PrChip} key=${`${pr.repo}#${pr.number}`} pr=${pr} />`)}
      ${shownTickets.map((ticket) => html`<${TicketChip} key=${ticket.id} ticket=${ticket} />`)}
      <${PreviewChip} previews=${thread.previews} id=${thread.id} />
      ${rest > 0 && html`<button class="link-btn quick-more" title="Show every pull request and ticket" onClick=${showAll}>+${rest} more</button>`}
    </div>`;
}

// Pull requests and Linear tickets together: the work this session produced or belongs to.
function Work({ thread }) {
  const [adding, setAdding] = useState(false);
  const prs = thread.prs ?? [];
  const tickets = thread.tickets ?? [];
  const count = prs.length + tickets.length;
  return html`
    <${Section} id="work" title="Pull requests and tickets" count=${count || null}
      extra=${html`<button class="link-btn" onClick=${() => setAdding(!adding)}>${adding ? 'Done' : '+ Ticket'}</button>`}>
      ${count === 0 && !adding && html`<p class="hint">None yet. Tickets named in the branch or messages show up here by themselves.</p>`}
      ${prs.length > 0 && html`<ul class="pr-list">${prs.map((pr) => html`<${PullRequest} key=${`${pr.repo}#${pr.number}`} pr=${pr} />`)}</ul>`}
      <${Tickets} thread=${thread} adding=${adding} />
    <//>`;
}

function StatusBlock({ thread }) {
  const { s, d, a } = useApp();
  const starred = d.isStarred(thread);
  const reason = thread.lane === 'done' ? null : (thread.needsMe?.reason ?? thread.stuck?.reason ?? null);
  const marks = [
    thread.pinned && ['pin', 'Pinned in T3 Code'],
    thread.section === 'snoozed' && ['moon', `Snoozed${thread.snoozedUntil ? ` until ${fullTime(thread.snoozedUntil)}` : ''}`],
    thread.isFork && ['fork', 'A fork of another session'],
    !t3Owned(thread) && ['claude', 'A Claude Code session'],
  ].filter(Boolean);
  return html`
    <div class="status-block">
      <span class=${cx('pill', `lane-${thread.lane ?? 'idle'}`)}><${StatusTag} thread=${thread} /></span>
      ${reason && html`<span class="status-reason">${reason}</span>`}
      ${thread.unread && html`<span class="status-reason">finished since you last looked</span>`}
      <span class="spacer"></span>
      ${marks.map(([icon, title]) => html`<span class=${cx('mark', icon === 'claude' && 'claude-mark')} title=${title}><${Icon} name=${icon} size=${13} /><span class="sr-only">${title}</span></span>`)}
      ${!s.phone && html`<button class=${cx('icon-btn', 'star-btn', starred && 'is-on')} aria-pressed=${starred}
        title=${starred ? 'Starred: kept at the top. Click to take the star off (s).' : 'Star: keep it at the top of every view (s)'}
        aria-label=${starred ? 'Take the star off' : 'Star this session'} onClick=${() => a.setStarred([thread.id], !starred)}>
        <${Icon} name="star" size=${14} />
      </button>`}
    </div>`;
}

function Questions({ thread, questions }) {
  const { s, d, a } = useApp();
  const fallback = thread.needsMe?.question && thread.lane === 'needs-me'
    ? [{ header: thread.needsMe.reason === 'ended on a question' ? 'It ended on a question' : 'Waiting for your answer', question: thread.needsMe.question, options: [] }]
    : [];
  const list = questions?.length ? questions : fallback;
  if (list.length === 0) return null;
  return html`
    <div class="questions" data-section="questions">
      ${list.map((item, index) => html`
        <div class="question" key=${index}>
          <div class="question-head"><${Icon} name="user" size=${12} />${item.header || 'Question for you'}</div>
          <p class="question-text">${item.question}</p>
          ${(item.options ?? []).length > 0 && html`
            <ul class="question-options">
              ${item.options.map((option) => html`
                <li><strong>${option.label}</strong>${option.description && html`<span>${option.description}</span>`}</li>`)}
            </ul>`}
        </div>`)}
      ${!t3Owned(thread)
        ? (s.phone ? html`<p class="hint">Answer it in the Claude app on ${thread.machine?.local === false ? thread.machine.name : 'the Mac'}.</p>`
          : livesOn(thread, d.viewer) ? html`<p class="hint">Answer it on ${livesOn(thread, d.viewer)}.</p>`
          : html`<a class="link-btn" href=${thread.openUrl || undefined}>Answer in Claude<${Icon} name="open" size=${11} /></a>`)
        : s.phone
        // A phone never follows t3code:// (whether a sent message answers a pending question is not known yet).
        ? html`<p class="hint">Answer it in T3 Code on the Mac.</p>`
        : html`<a class="link-btn" href=${thread.openUrl || undefined}>Answer in T3 Code<${Icon} name="open" size=${11} /></a>`}
    </div>`;
}

function Facts({ thread }) {
  const { d } = useApp();
  const rows = [
    ['Computer', thread.machine?.name],
    ['Project', projectTitle(thread, d.ctx) || 'Unknown'],
    ['Branch', thread.branch],
    ['Source', !t3Owned(thread) && `Claude Code${thread.claude?.entrypoint ? ` (${thread.claude.entrypoint})` : ''}`],
    [t3Owned(thread) ? 'Worktree' : 'Folder', thread.worktreePath],
    ['Resume', thread.claude?.resume],
    ['Model', thread.model],
    ['Created', thread.createdAt && fullTime(thread.createdAt)],
    ['Active', thread.lastActivityAt && fullTime(thread.lastActivityAt)],
  ].filter(([, value]) => value);
  return html`
    <dl class="facts">
      ${rows.map(([label, value]) => html`<dt>${label}</dt><dd title=${value}>${value}</dd>`)}
    </dl>`;
}

function Placement({ thread }) {
  const { d, a } = useApp();
  const folder = folderLabel(thread, d.ctx);
  const ownFolder = ownFolderIds(d.metaOf(thread))[0] ?? null;
  const stageId = stageOf(thread, d.ctx);
  const stage = d.ctx.board.stages.find((item) => item.id === stageId);
  const inherited = folder && ownFolder === null;
  return html`
    <div class="placement">
      <button class="picker" title="Tags (t)" aria-haspopup="dialog"
        onClick=${(event) => a.openPopover({ kind: 'folders', anchor: below(event.currentTarget), ids: [thread.id], key: 'detail-folders' })}>
        <span class="picker-label">Tags</span>
        <${FolderIcon} look=${d.ctx.looks.get(d.ctx.folderOf.get(thread.id))} />
        <span class="picker-value" title=${folder || 'No tags'}>${folder || 'No tags'}${inherited ? ' (from its source)' : ''}</span>
        <${Icon} name="chevron-down" size=${12} />
      </button>
      <button class="picker" title="Set the stage on your board" aria-haspopup="menu"
        onClick=${(event) => a.openPopover({ kind: 'stages', anchor: below(event.currentTarget), ids: [thread.id], key: 'detail-stages' })}>
        <span class="picker-label">Stage</span>
        <${Icon} name="layers" />
        <span class="picker-value">${stage?.name ?? 'Inbox'}</span>
        <${Icon} name="chevron-down" size=${12} />
      </button>
    </div>`;
}

function NextAction({ thread }) {
  const { s, d, a } = useApp();
  const saved = d.metaOf(thread).nextAction ?? '';
  const [text, setText] = useState(saved);
  const ref = useRef(null);
  // Follow changes from elsewhere, but never while the owner is typing here.
  useEffect(() => {
    if (document.activeElement !== ref.current) setText(saved);
  }, [saved]);
  const field = html`
    <input ref=${ref} class="next-input" type="text" value=${text} maxlength="500" placeholder="Next step, in one line"
      aria-label="Next action" enterkeyhint=${s.phone ? 'done' : undefined} onInput=${(event) => setText(event.currentTarget.value)}
      onBlur=${() => a.setNextAction(thread.id, text)}
      onKeyDown=${(event) => {
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape') { event.stopPropagation(); setText(saved); setTimeout(() => ref.current?.blur(), 0); }
      }} />`;
  if (!s.phone) return field;
  // A phone: a × that clears the next step (the field has no Esc there).
  return html`
    <div class="next-edit">
      ${field}
      ${text && html`<button class="icon-btn next-clear" aria-label="Clear the next step"
        onClick=${() => { setText(''); a.setNextAction(thread.id, ''); }}><${Icon} name="close" size=${16} /></button>`}
    </div>`;
}

const CHECK_WORDS = { passing: 'Checks passing', failing: 'Checks failing', pending: 'Checks running' };
const REVIEW_WORDS = { approved: 'Approved', changes_requested: 'Changes requested', review_required: 'Review required' };
const PR_ICONS = { merged: 'merged', closed: 'x-circle', draft: 'draft', failing: 'alert', changes: 'edit', approved: 'check', review: 'pr' };

function PullRequest({ pr }) {
  const { s, a } = useApp();
  // A phone has no PR hover card: Copy link sits on the row.
  const copy = async () => {
    try { await navigator.clipboard.writeText(pr.url); a.toast({ text: 'Link copied' }); }
    catch { a.toast({ text: 'Could not copy: the browser did not allow it' }); }
  };
  const tone = prTone(pr);
  const open = pr.state === 'open' || pr.state == null;
  const source = pr.live
    ? 'live from GitHub'
    : `from T3's last sync${pr.syncedAt ? ` · ${timeLabel(pr.syncedAt, s.now)}` : ''}`;
  return html`
    <li class=${cx('pr', `pr-${tone}`)}>
      <span class="pr-icon"><${Icon} name=${PR_ICONS[tone] ?? 'pr'} /></span>
      <div class="pr-body">
        <a class="pr-title" href=${pr.url || undefined} target="_blank" rel="noopener noreferrer" title=${pr.title ?? ''}>
          <span class="pr-ref">${pr.repo ? pr.repo.split('/').pop() : 'PR'}#${pr.number ?? '?'}</span>
          <span class="pr-name">${pr.title ?? ''}</span>
          <${Icon} name="open" size=${11} />
        </a>
        ${s.phone && pr.url && html`<button class="icon-btn pr-copy" aria-label=${`Copy the link to ${pr.repo ?? 'PR'}#${pr.number ?? '?'}`} onClick=${copy}><${Icon} name="copy" size=${16} /></button>`}
        <div class="pr-tags">
          <span class=${cx('tag', 'tag-state', `tag-state-${pr.state ?? 'open'}`)}>${prWords(pr)[0]}</span>
          ${open && pr.checks && html`<span class=${cx('tag', `tag-checks-${pr.checks}`)}>${CHECK_WORDS[pr.checks] ?? pr.checks}</span>`}
          ${open && pr.review && html`<span class=${cx('tag', `tag-review-${pr.review}`)}>${REVIEW_WORDS[pr.review] ?? pr.review}</span>`}
          ${open && pr.mergeable === 'conflicting' && html`<span class="tag tag-checks-failing">Has conflicts</span>`}
          <span class=${cx('source', pr.live && 'is-live')} title=${pr.syncedAt ? `Synced ${fullTime(pr.syncedAt)}` : ''}>${source}</span>
        </div>
        ${open && pr.previews?.length > 0 && html`
          <div class="pr-previews">
            ${pr.previews.map((item) => html`
              <a key=${item.url} class="pr-preview" href=${item.url} target="_blank" rel="noopener noreferrer" title=${`Preview posted on this pull request by its CI\n${item.url}`}>
                <${Icon} name="eye" size=${12} /><span class="pr-preview-kind">${previewWords(item).kind}</span><span class="pr-preview-host">${previewWords(item).address}</span>
                <${Icon} name="open" size=${11} />
              </a>`)}
          </div>`}
      </div>
    </li>`;
}

function Tickets({ thread, adding = true }) {
  const { d, a } = useApp();
  const [draft, setDraft] = useState('');
  const manual = d.metaOf(thread).tickets ?? [];
  const known = thread.tickets ?? [];
  const waiting = manual.filter((id) => !known.some((ticket) => ticket.id === id));
  const submit = (event) => {
    event.preventDefault();
    if (draft.trim() && a.attachTicket(thread.id, draft)) setDraft('');
  };
  return html`
    <ul class="ticket-list">
      ${known.map((ticket) => html`
        <li key=${ticket.id} class=${cx('ticket-row', `ticket-${ticketTone(ticket)}`)}>
          <${TicketChip} ticket=${ticket} />
          <span class="ticket-title" title=${ticket.title ?? ''}>${ticket.title ?? ''}</span>
          <span class="ticket-state">${ticket.stateName ?? ''}</span>
          ${manual.includes(ticket.id) && html`
            <button class="icon-btn" title="Remove this ticket from the session" aria-label=${`Remove ${ticket.id}`} onClick=${() => a.detachTicket(thread.id, ticket.id)}>
              <${Icon} name="close" size=${11} />
            </button>`}
        </li>`)}
      ${waiting.map((id) => html`
        <li key=${id} class="ticket-row ticket-unknown">
          <span class="chip chip-ticket ticket-unknown">${id}</span>
          <span class="ticket-title">Attached by you; not confirmed with Linear yet</span>
          <button class="icon-btn" title="Remove this ticket from the session" aria-label=${`Remove ${id}`} onClick=${() => a.detachTicket(thread.id, id)}>
            <${Icon} name="close" size=${11} />
          </button>
        </li>`)}
    </ul>
    ${adding && html`<form class="ticket-add" onSubmit=${submit}>
      <input type="text" value=${draft} placeholder="Attach a ticket id, e.g. WEB-123" aria-label="Attach a Linear ticket id" maxlength="20"
        onInput=${(event) => setDraft(event.currentTarget.value)} />
      <button class="btn btn-small" type="submit" disabled=${!draft.trim()}>Attach</button>
    </form>`}`;
}

function Bubble({ item, now }) {
  const [expanded, setExpanded] = useState(false);
  const text = item.text ?? '';
  const long = text.length > 420 || text.split('\n').length > 8;
  const who = { user: 'You', assistant: 'Agent', error: 'Error', question: 'Asked you', notice: null }[item.kind];
  return html`
    <li class=${cx('tl', `tl-${item.kind}`)}>
      ${who && html`<div class="tl-who">${who}<span class="time" title=${fullTime(item.at)}>${timeLabel(item.at, now)}</span></div>`}
      <div class=${cx('tl-text', long && !expanded && 'is-clamped')}>${text}</div>
      ${long && html`<button class="link-btn" onClick=${() => setExpanded(!expanded)}>${expanded ? 'Show less' : 'Show more'}</button>`}
    </li>`;
}

function Timeline({ thread, detail, scrollRef }) {
  const { s, a } = useApp();
  const items = detail?.data?.timeline ?? [];
  const firstOrdinal = items[0]?.ordinal;
  const keep = useRef(null);

  // "Load earlier" adds rows above: keep the rows the owner was reading where they are.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (keep.current !== null && scroller) scroller.scrollTop = scroller.scrollHeight - keep.current;
    keep.current = null;
  }, [firstOrdinal]);

  const loadEarlier = () => {
    const scroller = scrollRef.current;
    keep.current = scroller ? scroller.scrollHeight - scroller.scrollTop : null;
    a.loadEarlier();
  };

  // A Claude Code chat on another Mac is read from that Mac when the panel opens: say so while it is asked.
  const farClaude = !t3Owned(thread) && thread.machine?.local === false ? thread.machine.name || 'the other Mac' : null;
  if (!detail || (detail.loading && !detail.data)) return html`<p class="hint">${farClaude ? `Asking ${farClaude}…` : 'Loading the conversation…'}</p>`;
  if (detail.error && !detail.data) {
    return html`<p class="hint is-error">Could not load the conversation: ${detail.error} <button class="link-btn" onClick=${() => a.retryDetail()}>Try again</button></p>`;
  }
  const far = detail.data?.elsewhere ? (detail.data.readFrom || thread.machine?.name || 'another computer') : null;
  if (far && detail.data?.elsewhereError) {
    return html`<p class="hint is-error">Could not read the conversation from ${far}: ${detail.data.elsewhereError} <button class="link-btn" onClick=${() => a.retryDetail()}>Try again</button></p>`;
  }
  // "From <Mac>, read 2m ago", and the note when that Mac did not answer (the saved copy is shown).
  const readLine = far && detail.data.readAt ? `From ${far}, read ${agoLabel(detail.data.readAt, s.now)}` : null;
  const note = far && detail.data.elsewhereNote ? html`<p class="hint elsewhere-note"><${Icon} name="alert" size=${12} /><span>${detail.data.elsewhereNote}</span></p>` : null;
  if (items.length === 0) return html`${note}<p class="hint">${far ? `No messages read from ${far}.` : 'No messages yet.'}</p>`;
  // A Claude Code transcript has no item count: older pages are asked for until one comes back empty.
  // Another computer's: only when that Mac answered just now (`canPage`), so `?before=` can be asked of it.
  const mayHaveEarlier = (!far || detail.data.canPage === true) && !detail.noEarlier && (!t3Owned(thread) || thread.itemCount == null || thread.itemCount > items.length);
  return html`
    ${note}
    ${readLine && html`<p class="tl-read">${readLine}</p>`}
    ${far && !mayHaveEarlier
      ? (detail.noEarlier ? html`<p class="tl-start">Start of the conversation</p>`
        : detail.data.partial ? html`<p class="tl-start">The latest part, read from ${far}. Earlier messages are in ${t3Owned(thread) ? 'T3 Code' : 'Claude Code'} there.</p>`
        : !readLine && html`<p class="tl-start">Read from ${far}.</p>`)
      : mayHaveEarlier
      ? html`<button class="btn btn-small load-earlier" disabled=${detail.loadingEarlier} onClick=${loadEarlier}>${detail.loadingEarlier ? 'Loading…' : 'Load earlier'}</button>`
      : html`<p class="tl-start">Start of the conversation</p>`}
    <ol class="timeline">
      ${items.map((item) => (item.kind === 'tools'
        ? html`<li key=${item.ordinal} class="tl tl-tools" title=${fullTime(item.at)}><${Icon} name="bot" size=${12} /><span>${toolSummary(item.tools)}</span></li>`
        : html`<${Bubble} key=${item.ordinal} item=${item} now=${s.now} />`))}
    </ol>`;
}

// Where it stands: my last message (a few lines, click for all) and the agent's whole last answer.
// The full texts come with the session's detail; until then the short previews from the list are shown.
function Latest({ thread, now, words }) {
  const [userOpen, setUserOpen] = useState(false);
  const user = words?.user ?? (thread.lastUserText ? { text: thread.lastUserText, at: thread.lastUserAt } : null);
  const agent = words?.agent ?? (thread.lastAssistantText ? { text: thread.lastAssistantText, at: thread.lastAssistantAt } : null);
  if (!user && !agent) return null;
  const userAfter = user?.at && (!agent?.at || user.at > agent.at);
  const userBlock = user && html`
    <div class="latest-line latest-user">
      <span class="latest-who">You<span class="time">${timeLabel(user.at, now)}</span></span>
      <button class=${cx('latest-text', userOpen && 'is-open')} title=${userOpen ? 'Show less' : 'Show all of it'} onClick=${() => setUserOpen(!userOpen)}>${user.text}</button>
    </div>`;
  const agentBlock = agent && html`
    <div class="latest-line latest-assistant">
      <span class="latest-who">Agent<span class="time">${timeLabel(agent.at, now)}</span>${userAfter && html`<span class="latest-note">before your last message</span>`}</span>
      <div class="latest-answer"><${Markdown} text=${agent.text} /></div>
      ${agent.cut && html`<p class="hint">Very long: the rest is in ${t3Owned(thread) ? 'T3 Code' : 'Claude Code'}.</p>`}
    </div>`;
  return html`<div class="latest">${userAfter ? html`${agentBlock}${userBlock}` : html`${userBlock}${agentBlock}`}</div>`;
}

// The source and the other forks of this session, one click away.
function Family({ thread, inner = false }) {
  const { d, a } = useApp();
  const rootId = thread.rootThreadId ?? thread.id;
  const members = (forkFamilies(d.ctx).get(rootId) ?? [])
    .filter((item) => item.id !== thread.id)
    .sort((a, b) => Number(b.id === rootId) - Number(a.id === rootId));
  if (members.length === 0) return null;
  const list = html`
      <ul class="family">
        ${members.map((item) => html`
          <li key=${item.id}>
            <button class="family-item" title=${item.title} onClick=${() => a.reveal(item.id)}>
              <${StatusTag} thread=${item} />
              <${ClaudeMark} thread=${item} />
              <span class="family-title">${item.title || 'Untitled session'}</span>
              <span class="family-role">${item.id === rootId ? 'source' : 'fork'}</span>
            </button>
          </li>`)}
      </ul>`;
  if (inner) return html`<div class="sub-block"><div class="sub-head"><${Icon} name="fork" size=${12} />Fork family<span class="count">${members.length}</span></div>${list}</div>`;
  return html`<${Section} title="Fork family" count=${members.length}>${list}<//>`;
}

function Stat({ label, value, note, bad }) {
  return html`<div class=${cx('stat', bad && 'is-bad')}><span class="stat-value">${value}</span><span class="stat-label">${label}</span>${note && html`<span class="stat-note">${note}</span>`}</div>`;
}

function Runs({ thread, data }) {
  const runs = data?.runs;
  const tokens = data?.tokens;
  const subagents = data?.subagents ?? [];
  const running = thread.subagents?.running ?? 0;
  const total = thread.subagents?.total ?? subagents.length;
  return html`
    <div class="stats">
      <${Stat} label="Runs" value=${runs?.count ?? thread.runCount ?? 0} note=${runs?.failed ? `${runs.failed} failed` : null} bad=${Boolean(runs?.failed)} />
      <${Stat} label="Work time" value=${runs ? formatDuration(runs.workSeconds) : '…'} />
      <${Stat} label="Tokens in" value=${tokens ? formatCount(tokens.input) : '…'} />
      <${Stat} label="Tokens out" value=${tokens ? formatCount(tokens.output) : '…'} />
    </div>
    ${thread.lastRun && html`
      <p class="hint">Last run ${thread.lastRun.status ?? 'unknown'}${thread.lastRun.completedAt ? ` · ${fullTime(thread.lastRun.completedAt)}` : ''}${thread.itemCount != null ? ` · ${formatCount(thread.itemCount)} timeline items` : ''}</p>`}
    ${runs?.lastError && html`<p class="run-error"><${Icon} name="alert" size=${12} /><span>${runs.lastError}</span></p>`}
    ${total > 0 && html`
      <div class="subagents">
        <div class="subagents-head"><${Icon} name="bot" size=${12} />Subagents<span class="count">${running > 0 ? `${running} running of ${total}` : `${total} finished`}</span></div>
        <ul>
          ${subagents.map((agent, index) => {
            const done = Number(agent.done) || 0;
            const of = Number(agent.total) || 0;
            const live = agent.status === 'running';
            return html`
              <li key=${index} class=${cx('subagent', live && 'is-live')}>
                <span class=${cx('dot', live && 'dot-pulse')} aria-hidden="true"></span>
                <span class="subagent-title" title=${agent.title ?? ''}>${agent.title || 'Subagent'}</span>
                <span class="subagent-progress">${agent.progress || agent.status || ''}</span>
                ${of > 0 && html`
                  <span class="meter" role="img" aria-label=${`${done} of ${of} steps`}><span style=${{ width: `${Math.min(100, (done / of) * 100)}%` }}></span></span>
                  <span class="count">${done}/${of}</span>`}
              </li>`;
          })}
        </ul>
      </div>`}`;
}

export function Detail() {
  const { s, d, a } = useApp();
  const thread = d.selected;
  const scrollRef = useRef(null);
  if (!thread) return null;
  const detail = s.detail?.id === thread.id ? s.detail : null;
  const settled = isSettled(thread);
  const busy = d.organizing.has(thread.id);
  const elsewhere = thread.machine?.local === false;
  // A Claude Code session is only read: Open goes to the Claude app (or copies its resume command), and Settle is
  // the board's own mark (Claude Code is not changed).
  const owned = t3Owned(thread);
  // Another computer's session: settled there by its sender, when that computer can now (`machines[].settle`).
  const settle = settleState([thread], s.data?.t3?.actions?.ok !== false, s.data?.machines);
  const settleTitle = !owned
    ? (settled ? 'Bring this chat back to the open ones on the board; Claude Code is not changed (e)' : 'Mark this chat as done on the board; Claude Code is not changed, and new activity in it brings it back (e)')
    : !settle.ok ? (settle.why === 'T3 Code not reachable' ? 'T3 Code is not reachable' : settle.why)
    : elsewhere ? (settled ? `Bring this session back to the open ones in T3 Code on ${thread.machine.name} (e)` : `Mark this session as done in T3 Code on ${thread.machine.name}; its sender does it there (e)`)
    : settled ? 'Bring this session back to the open ones in T3 Code (e)' : 'Mark this session as done in T3 Code, the same as Settle there (e)';
  // A Claude Code chat seen from another Mac than its own: "On <Mac>" and "Copy resume command" in place of Open.
  const farMac = livesOn(thread, d.viewer, s.phone);
  const onToday = d.today.open.find((row) => row.open && row.thread?.id === thread.id);
  const noteCount = d.ctx.notesByThread.get(thread.id)?.total ?? 0;
  const runs = detail?.data?.runs;
  const starred = d.isStarred(thread);
  // A phone: the conversation's head gets "Latest ↓", which scrolls the page to its end.
  const toLatest = () => { const el = scrollRef.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); };
  return html`
    <aside class="panel" aria-label="Session details">
      ${s.phone ? html`
      <header class="panel-head phone-panel-head">
        <button class="phone-page-back" aria-label="Back" onClick=${() => a.closePanel()}><${Icon} name="back" size=${20} /><span>Back</span></button>
        <span class="spacer"></span>
        <button class=${cx('icon-btn', 'star-btn', starred && 'is-on')} aria-pressed=${starred}
          aria-label=${starred ? 'Take the star off' : 'Star'} onClick=${() => a.setStarred([thread.id], !starred)}><${Icon} name="star" size=${20} /></button>
      </header>` : html`
      <header class="panel-head">
        <span class="panel-kicker">Session</span>
        <span class="spacer"></span>
        <button class="icon-btn" title="Close (Esc)" aria-label="Close the detail panel" onClick=${() => a.closePanel()}><${Icon} name="close" /></button>
      </header>`}
      <div class="panel-scroll" ref=${scrollRef}>
        <div class="panel-top">
          <h2 class="panel-title">${thread.title || 'Untitled session'}</h2>
          <${WhereLine} thread=${thread} />
          <${StatusBlock} thread=${thread} />
        </div>

        ${!s.phone && html`<div class="panel-actions">
          ${owned ? html`<button class="btn" disabled=${!thread.openUrl} title=${thread.openUrl ? 'Open this session in T3 Code (o)' : 'T3 Code gave no link for this session'}
            onClick=${() => a.openInT3(thread)}>
            <${Icon} name="open" />Open
          </button>` : farMac ? html`<span class="on-mac" title=${`This Claude Code chat lives on ${farMac}: continue it there`}><${Icon} name="monitor" size=${13} />On ${farMac}</span>
          <button class="btn btn-primary" title=${`Copy the command that continues it, for Terminal on ${farMac}`} onClick=${() => a.copyResume(thread)}>
            <${Icon} name="copy" />Copy resume command
          </button>` : html`<button class="btn" disabled=${!thread.openUrl} title="Open this session in the Claude app (o)"
            onClick=${() => a.openInT3(thread)}>
            <${Icon} name="open" />Open in Claude
          </button>`}
          <button class=${cx('btn', onToday && 'is-on')} title=${onToday ? (onToday.now ? 'This is what you work on now. Click to take it off Today.' : 'On Today. Click to take it off.') : 'Add to Today (w)'}
            onClick=${() => (onToday ? a.removeTaskFromToday(onToday.item.id) : a.addSessionsToToday([thread.id]))}>
            <${Icon} name="layers" />${onToday ? (onToday.now ? 'Now' : 'On Today') : 'Today'}
          </button>
          <button class="btn" disabled=${busy || !settle.ok} title=${settleTitle}
            onClick=${() => a.toggleSettle([thread.id])}>
            <${Icon} name=${settled ? 'undo' : 'check-circle'} />${busy ? '…' : settled ? 'Unsettle' : 'Settle'}
          </button>
          <button class="icon-btn btn-more" title="More: hide, note…" aria-label="More actions" aria-haspopup="menu"
            onClick=${(event) => a.openPopover({ kind: 'thread-menu', anchor: below(event.currentTarget), id: thread.id, key: 'panel-more' })}>
            <${Icon} name="more" />
          </button>
        </div>`}

        <${QuickLinks} thread=${thread} />

        <${Marks} thread=${thread} />

        <${Section} id="notes" title="Notes" count=${noteCount || null} class="section-notes-top"><${Notes} threadId=${thread.id} /><//>

        <${Questions} thread=${thread} questions=${detail?.data?.pendingQuestions} />

        <${Section} section="stands" title="Where it stands">
          <${Latest} thread=${thread} now=${s.now} words=${detail?.data?.lastWords} />
          <${NextAction} thread=${thread} />
        <//>

        <${Work} thread=${thread} />



        <${Section} id="conversation" title="Conversation" class="section-conversation"
          extra=${s.phone ? html`<button class="link-btn latest-btn" onClick=${toLatest}>Latest ↓</button>` : null}>
          <${Timeline} thread=${thread} detail=${detail} scrollRef=${scrollRef} />
        <//>

        <${Section} id="details" title="Details" openByDefault=${false}
          count=${runs ? `${runs.count ?? thread.runCount ?? 0} runs${runs.failed ? `, ${runs.failed} failed` : ''}` : null}>
          <${Facts} thread=${thread} />
          <${Runs} thread=${thread} data=${detail?.data} />
          <${Family} thread=${thread} inner=${true} />
        <//>
      </div>
      ${s.phone && html`<${PanelDock} thread=${thread} />`}
    </aside>`;
}
