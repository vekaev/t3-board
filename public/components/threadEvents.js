import { useEffect } from '../vendor/htm-preact.js';
import { dnd } from './dnd.js';

/**
 * What a row and a card share. A click and a Cmd-click (Ctrl-click on other systems) do what Settings say:
 * by default a click opens the session in T3 Code and shows it in the detail panel, Cmd-click only the panel. Option-click adds to
 * or takes from the selection, Shift-click selects a range. Right-click shows the menu, drag moves.
 */
export function threadHandlers(thread, a, dragExtra = {}) {
  return {
    onClick(event) {
      if (event.target.closest('a, button, input')) return;
      if (event.altKey || event.shiftKey) {
        a.select(thread.id, { toggle: event.altKey, range: event.shiftKey });
        return;
      }
      // What a click (and a Cmd-click) does is set in Settings; see clickSession in app.js.
      // The second click of a double-click must not open the session a second time.
      if (event.detail > 1 && !(event.metaKey || event.ctrlKey)) return;
      a.clickSession(thread, { cmd: event.metaKey || event.ctrlKey });
    },
    onDblClick(event) {
      if (event.target.closest('a, button, input')) return;
      a.doubleClickSession(thread);
    },
    onContextMenu(event) {
      event.preventDefault();
      // A right-click outside the multi-selection acts on that one session.
      if (a.actingIds(thread.id).length === 1) a.select(thread.id, { open: false });
      a.openPopover({ kind: 'thread-menu', anchor: { x: event.clientX, y: event.clientY }, id: thread.id });
    },
    onDragStart(event) {
      const ids = a.actingIds(thread.id);
      dnd.start(event, { type: 'threads', ids, ...dragExtra }, ids.length > 1 ? `${ids.length} sessions` : thread.title);
    },
    onDragEnd() {
      dnd.end();
    },
  };
}

/** Scrolls the selected row or card into view after keyboard moves and search picks. */
export function useReveal(containerRef, selectedId, tick) {
  useEffect(() => {
    if (!tick || !selectedId) return;
    const el = containerRef.current?.querySelector(`[data-thread="${CSS.escape(selectedId)}"]`);
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [tick]);
}

const EMPTY_WORDS = {
  open: ['No open sessions', 'Start one in T3 Code and it shows up here.'],
  'needs-me': ['No sessions need you', 'Questions and approvals from agents land here.'],
  stuck: ['Nothing is stuck', 'Failed, stalled and unanswered sessions land here.'],
  working: ['Nothing is running right now', 'Sessions with a live run show up here.'],
  review: ['No open pull requests', 'Sessions with an open PR show up here.'],
  reminders: ['No reminders', 'Right-click a session and pick "Remind me…" to be told when to look at it again.'],
  unsorted: ['Everything has a tag', 'New sessions start out here.'],
  settled: ['No settled sessions', 'Sessions you settle here or in T3 Code are kept here.'],
  hidden: ['No hidden sessions', 'Hide a session from its detail panel to park it here.'],
  folder: ['No open sessions with this tag', 'Drag sessions here, or select some and press t.'],
  project: ['No open sessions in this project', 'Turn on "Settled" to see finished ones.'],
  machine: ['No open sessions on this computer', 'Turn on "Settled" to see finished ones.'],
};

/** `[title, hint]` for an empty list or board. */
export function emptyWords(view, query) {
  if (query) return [`No sessions match “${query}”`, 'Press Enter to search inside messages too.'];
  return EMPTY_WORDS[view.type === 'smart' ? view.id : view.type] ?? EMPTY_WORDS.open;
}
