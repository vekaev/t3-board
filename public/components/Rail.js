import { html, useState } from '../vendor/htm-preact.js';
import { below, cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { FolderIcon, NameInput } from './bits.js';
import { NowStrip } from './Today.js';
import { dnd, useDropTarget } from './dnd.js';
import { DEFAULT_RAIL_VIEWS, SMART_VIEWS, moveRailView, railProjects, sameView, shortMachineName } from '../lib/threads.js';
import { canCreateIn, canMoveFolder, placeFolder } from '../lib/folders.js';
import { claudeWords } from '../lib/status.js';

const VIEW_ICONS = {
  open: 'list', 'needs-me': 'user', stuck: 'alert', working: 'play', review: 'pr',
  today: 'layers', reminders: 'bell', urgent: 'bolt', priority: 'flag', unsorted: 'inbox', settled: 'check-circle', hidden: 'eye-off', claude: 'claude',
};

// The views in the left bar: the chosen ones, then "Other" which unfolds the rest.
function SmartViews() {
  const { s, d, a } = useApp();
  const chosen = Array.isArray(s.ui.railViews) ? s.ui.railViews : DEFAULT_RAIL_VIEWS;
  const current = s.ui.view.type === 'smart' ? s.ui.view.id : null;
  // The chosen views in the order they were put in (drag to change it), then the one being looked at.
  const byId = new Map(SMART_VIEWS.map((view) => [view.id, view]));
  const shown = chosen.map((id) => byId.get(id)).filter(Boolean);
  if (current && !chosen.includes(current) && byId.has(current)) shown.push(byId.get(current));
  const rest = SMART_VIEWS.filter((view) => !shown.includes(view));
  const open = Boolean(s.ui.railOther);
  // A folded-away view that needs you puts a dot on "Other".
  // Dropping a view on "Other" tucks it away.
  const otherDrop = useDropTarget((payload) => payload.type === 'view', (payload) => a.setUi({ railViews: moveRailView(chosen, payload.id, 'other') }));
  const hot = rest.some((view) => (view.id === 'stuck' || view.id === 'needs-me' || view.id === 'urgent') && (d.counts.views[view.id] ?? 0) > 0);
  return html`
    ${shown.map((view) => html`<${SmartItem} key=${view.id} view=${view} chosen=${chosen} inBar=${true} />`)}
    ${rest.length > 0 && html`
      <button class=${cx('rail-item rail-other', otherDrop.over && 'is-drop')} aria-expanded=${open} onClick=${() => a.setUi({ railOther: !open })} ...${otherDrop.props}
        title=${open ? 'Fold the other views away' : rest.map((view) => view.label).join(', ')}>
        <${Icon} name=${open ? 'chevron-down' : 'chevron'} />
        <span class="rail-label">Other</span>
        ${hot && !open && html`<span class="attention-dot" title="A view in here needs you"><span class="sr-only">needs attention</span></span>`}
        <span class="count">${open ? '' : rest.length}</span>
      </button>
      ${open && rest.map((view) => html`<${SmartItem} key=${view.id} view=${view} chosen=${chosen} inBar=${false} />`)}`}`;
}

function SmartItem({ view, chosen = DEFAULT_RAIL_VIEWS, inBar = true }) {
  const { s, d, a } = useApp();
  const target = { type: 'smart', id: view.id };
  const count = view.id === 'today' ? d.today.openCount : d.counts.views[view.id] ?? 0;
  const due = view.id === 'reminders' ? d.dueIds.size : 0;
  const hot = (count > 0 && (view.id === 'needs-me' || view.id === 'stuck' || view.id === 'urgent')) || due > 0;
  // Dropping sessions on "Untagged" takes all their tags away; on "Today" puts them on the stack.
  // Another view dropped here goes before this one (in the bar), or into "Other" (when this one is there).
  const drop = useDropTarget(
    (payload) => ((view.id === 'unsorted' || view.id === 'today') && payload.type === 'threads') || (payload.type === 'view' && payload.id !== view.id),
    (payload) => {
      if (payload.type === 'view') a.setUi({ railViews: moveRailView(chosen, payload.id, inBar ? view.id : 'other') });
      else if (view.id === 'today') a.addSessionsToToday(payload.ids);
      else a.clearTags(payload.ids);
    },
  );
  const viewDrag = dnd.current?.type === 'view';
  return html`
    <button class=${cx('rail-item', sameView(s.ui.view, target) && 'is-current', drop.over && (viewDrag ? 'is-drop-before' : 'is-drop'), hot && `hot-${view.id}`)}
      draggable=${!s.phone} onDragStart=${(event) => dnd.start(event, { type: 'view', id: view.id }, view.label)} onDragEnd=${() => dnd.end()}
      aria-current=${sameView(s.ui.view, target) ? 'page' : undefined} onClick=${() => a.setView(target)} ...${drop.props}
      title=${due > 0 ? `${due} due now` : undefined}>
      <${Icon} name=${VIEW_ICONS[view.id]} />
      <span class="rail-label">${view.label}</span>
      <span class="count">${due > 0 ? `${due} due` : count}</span>
    </button>`;
}

function FolderNode({ node }) {
  const { s, d, a } = useApp();
  const { folder } = node;
  const view = { type: 'folder', id: node.id };
  const current = sameView(s.ui.view, view);
  const collapsed = s.ui.collapsedFolders.includes(node.id);
  const stats = d.counts.folders.get(node.id) ?? { count: 0, attention: false };
  const edit = s.folderEdit;
  const renaming = edit?.mode === 'rename' && edit.id === node.id;
  const addingChild = edit?.mode === 'new' && edit.parentId === node.id;
  const hasChildren = node.children.length > 0;

  // Sessions dropped here get this tag. A tag dropped on the top or bottom quarter goes above or below
  // this one (at its level); in the middle it goes inside.
  const [zone, setZone] = useState(null);
  const zoneOf = (event) => {
    const box = event.currentTarget.getBoundingClientRect();
    const y = (event.clientY - box.top) / Math.max(1, box.height);
    return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'inside';
  };
  const takes = (payload, where) => payload.type === 'threads'
    || (payload.type === 'folder' && payload.id !== node.id && placeFolder(d.ctx.tree, payload.id, node.id, where).ok);
  const drop = useDropTarget(
    (payload) => payload.type === 'threads' || (payload.type === 'folder' && payload.id !== node.id),
    (payload, event) => {
      if (payload.type === 'threads') { a.addTag(payload.ids, node.id); return; }
      const where = zoneOf(event);
      setZone(null);
      if (takes(payload, where)) a.placeTag(payload.id, node.id, where);
    },
  );
  const dropProps = {
    ...drop.props,
    onDragOver(event) {
      drop.props.onDragOver(event);
      if (dnd.current?.type === 'folder') { const where = zoneOf(event); if (where !== zone) setZone(where); }
    },
    onDragLeave(event) { drop.props.onDragLeave(event); if (!drop.over) setZone(null); },
  };
  const folderDrag = dnd.current?.type === 'folder';

  const openMenu = (anchor) => a.openPopover({ kind: 'folder-menu', anchor, id: node.id, key: `folder-menu:${node.id}` });

  return html`
    <li role="treeitem" aria-expanded=${hasChildren ? !collapsed : undefined} aria-selected=${current}>
      <div class=${cx('tree-row', current && 'is-current', drop.over && (!folderDrag || zone === 'inside') && 'is-drop', drop.over && folderDrag && zone === 'before' && 'is-drop-before', drop.over && folderDrag && zone === 'after' && 'is-drop-after')} style=${{ '--depth': node.depth - 1 }}
        draggable=${!renaming && !s.phone} title=${renaming ? undefined : folder.name}
        onClick=${() => a.setView(view)}
        onDblClick=${s.phone ? undefined : () => a.editFolder({ mode: 'rename', id: node.id })}
        onContextMenu=${(event) => { event.preventDefault(); if (!s.phone) openMenu({ x: event.clientX, y: event.clientY }); }}
        onDragStart=${(event) => { event.stopPropagation(); dnd.start(event, { type: 'folder', id: node.id }, folder.name); }}
        onDragEnd=${() => dnd.end()} ...${dropProps}>
        ${hasChildren
          ? html`<button class="twisty" aria-label=${collapsed ? 'Expand tag' : 'Collapse tag'}
              onClick=${(event) => { event.stopPropagation(); a.toggleFolderCollapsed(node.id); }}>
              <${Icon} name=${collapsed ? 'chevron' : 'chevron-down'} size=${12} />
            </button>`
          : html`<span class="twisty"></span>`}
        <button class="tag-look-btn" title="Colour and emoji" aria-label=${`Colour and emoji for ${folder.name}`} aria-haspopup="dialog"
          onClick=${(event) => { event.stopPropagation(); a.openPopover({ kind: 'look', anchor: below(event.currentTarget), id: node.id, key: `look:${node.id}` }); }}
          onDblClick=${(event) => event.stopPropagation()}>
          <${FolderIcon} look=${d.ctx.looks.get(node.id)} />
        </button>
        ${renaming
          ? html`<${NameInput} value=${folder.name} onSave=${(name) => { a.renameFolder(node.id, name); a.editFolder(null); }} onCancel=${() => a.editFolder(null)} />`
          : html`<span class="rail-label">${folder.name}</span>`}
        ${stats.attention && html`<span class="attention-dot" title="A session inside needs you or is stuck"><span class="sr-only">needs attention</span></span>`}
        <span class="count">${stats.count}</span>
        <span class="tree-actions">
          ${canCreateIn(d.ctx.tree, node.id) && html`
            <button class="icon-btn" title="New subtag" aria-label="New subtag"
              onClick=${(event) => { event.stopPropagation(); if (collapsed) a.toggleFolderCollapsed(node.id); a.editFolder({ mode: 'new', parentId: node.id }); }}>
              <${Icon} name="plus" size=${12} />
            </button>`}
          <button class="icon-btn" title="Tag actions" aria-label="Tag actions" aria-haspopup="menu"
            onClick=${(event) => { event.stopPropagation(); openMenu(below(event.currentTarget)); }}>
            <${Icon} name="more" size=${12} />
          </button>
        </span>
      </div>
      ${(!collapsed || addingChild) && (hasChildren || addingChild) && html`
        <ul role="group">
          ${!collapsed && node.children.map((child) => html`<${FolderNode} key=${child.id} node=${child} />`)}
          ${addingChild && html`<${NewFolderRow} parentId=${node.id} depth=${node.depth} />`}
        </ul>`}
    </li>`;
}

function NewFolderRow({ parentId, depth }) {
  const { a } = useApp();
  return html`
    <li>
      <div class="tree-row is-editing" style=${{ '--depth': depth }}>
        <span class="twisty"></span>
        <${FolderIcon} />
        <${NameInput} placeholder="Tag name"
          onSave=${(name) => { a.createFolder(name, parentId); a.editFolder(null); }} onCancel=${() => a.editFolder(null)} />
      </div>
    </li>`;
}

function Folders() {
  const { s, d, a } = useApp();
  const roots = d.ctx.tree.roots;
  const addingRoot = s.folderEdit?.mode === 'new' && s.folderEdit.parentId === null;
  // Dropping a folder on the heading moves it to the top level.
  const drop = useDropTarget(
    (payload) => payload.type === 'folder' && d.ctx.tree.byId.get(payload.id)?.parentId != null,
    (payload) => a.moveFolder(payload.id, null),
  );
  return html`
    <section class="rail-section">
      <${FoldTitle} id="tags" label="Tags" count=${roots.length} extra=${{ class: drop.over && 'is-drop', props: drop.props }}>
        <button class="icon-btn" title="New tag" aria-label="New tag"
          onClick=${() => { if (s.ui.railFolded?.tags) a.setUi({ railFolded: { ...s.ui.railFolded, tags: false } }); a.editFolder({ mode: 'new', parentId: null }); }}>
          <${Icon} name="plus" size=${12} />
        </button>
      <//>
      ${!s.ui.railFolded?.tags && html`
        ${roots.length === 0 && !addingRoot && html`
          <p class="rail-hint">No tags yet. Add one with +, then drag sessions onto it. A session can have several.</p>`}
        <ul class="tree" role="tree" aria-label="Tags">
          ${roots.map((node) => html`<${FolderNode} key=${node.id} node=${node} />`)}
          ${addingRoot && html`<${NewFolderRow} parentId=${null} depth=${0} />`}
        </ul>`}
    </section>`;
}

// A section title that folds its section (Tags, Computers, Projects); remembered in this browser.
function FoldTitle({ id, label, count = null, children = null, extra = {} }) {
  const { s, a } = useApp();
  const folded = Boolean(s.ui.railFolded?.[id]);
  const flip = () => a.setUi({ railFolded: { ...(s.ui.railFolded ?? {}), [id]: !folded } });
  return html`
    <div class=${cx('rail-title', extra.class)} ...${extra.props ?? {}}>
      <button class="rail-fold" aria-expanded=${!folded} title=${folded ? `Show ${label}` : `Fold ${label} away`} onClick=${flip}>
        <${Icon} name=${folded ? 'chevron' : 'chevron-down'} size=${11} /><span>${label}</span>
        ${folded && count != null && html`<span class="rail-fold-count">${count}</span>`}
      </button>
      ${children}
    </div>`;
}

function Projects() {
  const { s, d, a } = useApp();
  if (d.ctx.projects.length === 0) return null;
  // Projects with no open session are tucked away; one click brings them back.
  const showEmpty = Boolean(s.ui.showEmptyProjects);
  const emptyCount = railProjects(d.ctx.projects, d.counts.projects, { currentId: s.ui.view.type === 'project' ? s.ui.view.id : null }).hiddenCount;
  const { shown: projects } = railProjects(d.ctx.projects, d.counts.projects, { showEmpty, currentId: s.ui.view.type === 'project' ? s.ui.view.id : null });
  // Two projects with one name (one per computer): say which computer each is on.
  const titles = new Map();
  for (const project of projects) titles.set(project.title, (titles.get(project.title) ?? 0) + 1);
  const machineNames = new Map(d.machines.map((machine) => [machine.id, machine.name]));
  const whereOf = (project) => (titles.get(project.title) > 1 && d.machines.length > 1 ? shortMachineName(machineNames.get(project.machineId) ?? '') : '');
  return html`
    <section class="rail-section">
      <${FoldTitle} id="projects" label="Projects" count=${projects.filter((project) => (d.counts.projects.get(project.id) ?? 0) > 0).length} />
      ${!s.ui.railFolded?.projects && projects.map((project) => {
        const view = { type: 'project', id: project.id };
        const current = sameView(s.ui.view, view);
        return html`
          <button key=${project.id} class=${cx('rail-item', current && 'is-current')} aria-current=${current ? 'page' : undefined}
            title=${project.workspaceRoot ?? project.title} onClick=${() => a.setView(view)}>
            <${Icon} name=${project.pinned ? 'pin' : 'branch'} />
            <span class="rail-label">${project.title}${whereOf(project) && html`<span class="rail-where"> · ${whereOf(project)}</span>`}</span>
            <span class="count">${d.counts.projects.get(project.id) ?? 0}</span>
          </button>`;
      })}
      ${!s.ui.railFolded?.projects && emptyCount > 0 && html`
        <button class="rail-more" title="Projects with no open session" onClick=${() => a.setUi({ showEmptyProjects: !showEmpty })}>
          ${showEmpty ? 'Hide empty' : `Show ${emptyCount} empty`}
        </button>`}
    </section>`;
}

// Where sessions live. One row per computer the board reads; a red mark when one cannot be read. Each row also says
// how its Claude Code chats come in (claudeWords): the Claude mark when they do (amber when that Mac went quiet), the
// words in the tooltip, and on a phone a line under the name.
function Computers() {
  const { s, d, a } = useApp();
  if (d.machines.length === 0) return null;
  return html`
    <section class="rail-section">
      <${FoldTitle} id="computers" label="Computers" count=${d.machines.length} />
      ${!s.ui.railFolded?.computers && d.machines.map((machine) => {
        const view = { type: 'machine', id: machine.id };
        const current = sameView(s.ui.view, view);
        // A Mac that only sends its Claude Code chats is never red: while it is not heard from it turns amber
        // ("Claude Code: last heard 14:02 (asleep or offline?)"), and its chats show as read then.
        const claude = claudeWords(machine, s.now, { phone: s.phone });
        const stale = machine.claude?.ok === false;
        const down = !machine.ok && !(machine.claudeOnly && stale);
        const claudeText = claude ? `${claude.text}${claude.hint ? `: ${claude.hint}` : ''}` : '';
        const head = down ? `${machine.name}: ${machine.error ?? 'cannot be read'}` : `${machine.name}${machine.local ? ' (this board runs here)' : ''}`;
        const title = claudeText ? `${head}\n${claudeText}` : head;
        const mark = claude && ['local', 'sending', 'stale'].includes(claude.state);
        const note = s.phone ? (down ? machine.error ?? 'cannot be read' : claude?.text ?? '') : '';
        return html`
          <button key=${machine.id} class=${cx('rail-item', current && 'is-current', down && 'is-down', !down && stale && 'is-stale')} aria-current=${current ? 'page' : undefined}
            title=${title} onClick=${() => a.setView(view)}>
            <${Icon} name=${down || stale ? 'alert' : 'monitor'} />
            <span class="rail-label">${machine.name}${note && html`<span class="rail-error">${note}</span>`}</span>
            ${mark && !s.phone && html`<span class=${cx('rail-claude', claude.state === 'stale' && 'is-stale')} aria-label=${claude.text}><${Icon} name="claude" size=${11} /></span>`}
            <span class="count">${d.counts.machines.get(machine.id) ?? 0}</span>
          </button>`;
      })}
    </section>`;
}

export function Rail() {
  const { s, a } = useApp();
  return html`
    <aside class="rail" aria-label="Views, tags and projects">
      <div class="rail-head">
        <button class="brand" title="Go to Open" onClick=${() => a.setView({ type: 'smart', id: 'open' })}>T3 Board</button>
        <div class="nav-arrows" role="group" aria-label="Back and forward">
          <button class="icon-btn" title="Go back (⌘[)" aria-label="Go back" disabled=${s.nav.index <= 0} onClick=${() => a.goBack()}>
            <${Icon} name="back" />
          </button>
          <button class="icon-btn" title="Go forward (⌘])" aria-label="Go forward" disabled=${s.nav.index >= s.nav.max} onClick=${() => a.goForward()}>
            <${Icon} name="forward" />
          </button>
        </div>
      </div>
      <${NowStrip} />
      <nav class="rail-scroll">
        <section class="rail-section">
          <${SmartViews} />
        </section>
        <${Folders} />
        <${Computers} />
        <${Projects} />
      </nav>
      <div class="rail-foot">
        <button class="rail-item" aria-haspopup="dialog" title="Theme and other settings"
          onClick=${(event) => a.openPopover({ kind: 'settings', anchor: below(event.currentTarget), key: 'settings' })}>
          <${Icon} name="gear" />
          <span class="rail-label">Settings</span>
        </button>
        <button class="icon-btn" title="Report a bug: an agent looks into it and opens a fix" aria-label="Report a bug" aria-haspopup="dialog"
          onClick=${(event) => a.openPopover({ kind: 'bug', anchor: below(event.currentTarget), key: 'bug' })}>
          <${Icon} name="bug" />
        </button>
        ${!s.phone && html`<button class="icon-btn" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts"
          onClick=${(event) => a.openPopover({ kind: 'help', anchor: below(event.currentTarget), key: 'help' })}>
          <${Icon} name="help" />
        </button>`}
      </div>
    </aside>`;
}
