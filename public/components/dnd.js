import { useRef, useState } from '../vendor/htm-preact.js';

// One drag at a time. The payload lives here (not in dataTransfer) so drop
// targets can decide during dragover whether they accept it:
//   { type: 'threads', ids } | { type: 'folder', id } | { type: 'stage', id }

let current = null;
const endListeners = new Set();

function dragImage(text) {
  const el = document.createElement('div');
  el.className = 'drag-ghost';
  el.textContent = text;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 0);
  return el;
}

export const dnd = {
  get current() {
    return current;
  },
  start(event, payload, label) {
    current = payload;
    event.dataTransfer.effectAllowed = 'move';
    try {
      event.dataTransfer.setData('text/plain', label ?? '');
      if (label) event.dataTransfer.setDragImage(dragImage(label), 12, 12);
    } catch { /* some browsers refuse a custom drag image */ }
    document.documentElement.classList.add('is-dragging');
  },
  end() {
    current = null;
    document.documentElement.classList.remove('is-dragging');
    for (const listener of [...endListeners]) listener();
  },
  onEnd(listener) {
    endListeners.add(listener);
    return () => endListeners.delete(listener);
  },
};

/**
 * Makes an element a drop target: `accept(payload)` says whether to take the
 * drag, `onDrop(payload, event)` receives it. Returns `{ over, props }`.
 */
export function useDropTarget(accept, onDrop) {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const taking = () => current !== null && accept(current);
  const props = {
    onDragEnter(event) {
      if (!taking()) return;
      event.preventDefault();
      depth.current += 1;
      setOver(true);
    },
    onDragOver(event) {
      if (!taking()) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
    },
    onDragLeave() {
      if (!taking()) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) setOver(false);
    },
    onDrop(event) {
      depth.current = 0;
      setOver(false);
      if (!taking()) return;
      event.preventDefault();
      event.stopPropagation();
      onDrop(current, event);
    },
  };
  return { over, props };
}
