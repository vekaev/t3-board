import { useEffect } from '../vendor/htm-preact.js';
import { dnd } from './dnd.js';

/**
 * What a row and a card share. A click and a Cmd-click (Ctrl-click on other systems) do what Settings say:
 * by default a click opens the session in T3 Code and shows it in the detail panel, Cmd-click only the panel. Option-click adds to
 * or takes from the selection, Shift-click selects a range. Right-click shows the menu, drag moves.
 */
export function threadHandlers(thread, a, dragExtra = {}, { column = null } = {}) {
  // A phone: a tap opens the session page (or ticks it in select mode), a long press opens its menu.
  // Modifier keys mean nothing there, and there is no drag (see "Phone layout").
  if (a.isPhone?.()) {
    return {
      onClick(event) {
        if (event.target.closest('a, button, input')) return;
        if (pressJustFired()) return;
        a.clickSession(thread);
      },
      // Android fires contextmenu on a long press; the long press below already opens the menu.
      onContextMenu(event) { event.preventDefault(); },
      ...longPress(() => a.pressSession(thread, column)),
    };
  }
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

// One long press at a time, whatever redraws happen while the finger rests: so the state lives here.
const press = { timer: null, x: 0, y: 0 };
let suppressClickUntil = 0;

function cancelPress() {
  clearTimeout(press.timer);
  press.timer = null;
  window.removeEventListener('scroll', cancelPress, true);
}

/**
 * When the finger lifts after a long press, the browser sends a click to whatever is under it by then, which is
 * usually the menu sheet that just opened (a menu item, or the backdrop that closes it). So once a press fires,
 * the lift is cancelled (touchend's default is the click) and, as a second guard, the next click anywhere is
 * dropped, until the next finger goes down or a second has passed.
 */
// The guards stay until the finger actually lifts (however long it rests), then swallow the click that follows
// the lift for a moment. A timer alone let a hold of over 1.5 s run the sheet item that opened under the finger.
let pressHeld = false;
function swallowLift() {
  const opts = { capture: true };
  let afterLift = null;
  pressHeld = true;
  const stopClick = (event) => { event.preventDefault(); event.stopPropagation(); if (afterLift) done(); };
  const onLift = (event) => {
    if (event.type === 'touchend' && event.cancelable) event.preventDefault();
    if (afterLift) return;
    pressHeld = false;
    suppressClickUntil = Date.now() + 400;
    afterLift = setTimeout(done, 400);
  };
  const done = () => {
    pressHeld = false;
    clearTimeout(afterLift);
    clearTimeout(cap);
    document.removeEventListener('click', stopClick, opts);
    document.removeEventListener('touchend', onLift, opts);
    document.removeEventListener('pointerup', onLift, opts);
    document.removeEventListener('pointercancel', done, opts);
    document.removeEventListener('touchcancel', done, opts);
    document.removeEventListener('pointerdown', onNextDown, opts);
  };
  // A new finger after the lift is the next tap: stop guarding. (Before the lift it is a second finger: ignore.)
  const onNextDown = () => { if (afterLift) done(); };
  const cap = setTimeout(done, 30000); // never guard forever if the lift is somehow never seen
  document.addEventListener('click', stopClick, opts);
  document.addEventListener('touchend', onLift, { capture: true, passive: false });
  document.addEventListener('pointerup', onLift, opts);
  document.addEventListener('pointercancel', done, opts);
  document.addEventListener('touchcancel', done, opts);
  document.addEventListener('pointerdown', onNextDown, opts);
}

/** True for a short while after a long press fired: the finger lifting must not also count as a tap. */
export function pressJustFired() {
  return pressHeld || Date.now() < suppressClickUntil;
}

/**
 * Pointer handlers for a long press (500 ms of a resting finger or pen; moving more than 10 px, lifting it,
 * or any scroll cancels it). The tap that ends it is swallowed: callers check `pressJustFired()` in onClick.
 */
export function longPress(onFire, { ms = 500, slop = 10 } = {}) {
  return {
    onPointerDown(event) {
      if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
      cancelPress();
      press.x = event.clientX;
      press.y = event.clientY;
      window.addEventListener('scroll', cancelPress, true);
      press.timer = setTimeout(() => {
        cancelPress();
        suppressClickUntil = Date.now() + 600;
        swallowLift();
        try { navigator.vibrate?.(10); } catch { /* not allowed here: fine */ }
        onFire();
      }, ms);
    },
    onPointerMove(event) {
      if (press.timer && Math.hypot(event.clientX - press.x, event.clientY - press.y) > slop) cancelPress();
    },
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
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

// A phone has no right-click, drag or keys: its hints name the menu items instead.
const PHONE_WORDS = {
  reminders: 'Hold a session and pick Remind me…',
  folder: 'Use Tags… on a session to add it here.',
};

/** `[title, hint]` for an empty list or board. */
export function emptyWords(view, query, phone = false) {
  if (query) return [`No sessions match “${query}”`, phone ? 'Tap Search messages to look inside messages too.' : 'Press Enter to search inside messages too.'];
  const key = view.type === 'smart' ? view.id : view.type;
  const words = EMPTY_WORDS[key] ?? EMPTY_WORDS.open;
  return phone && PHONE_WORDS[key] ? [words[0], PHONE_WORDS[key]] : words;
}
