import { html, useEffect, useRef, useState } from '../vendor/htm-preact.js';
import { cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { Markdown } from './bits.js';
import { notesFor } from '../lib/optimistic.js';
import { fullTime, timeLabel } from '../lib/time.js';

// Unsaved note text per session, so switching sessions or a live refresh never eats a draft.
const drafts = new Map();

// The last "focus the note box" request that was served, so opening another session does not replay it.
let servedFocus = 0;

const isSaveKey = (event) => event.key === 'Enter' && (event.metaKey || event.ctrlKey);

function grow(textarea) {
  if (!textarea) return;
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(240, textarea.scrollHeight + 2)}px`;
}

function Composer({ threadId }) {
  const { s, a } = useApp();
  const [text, setText] = useState(drafts.get(threadId) ?? '');
  const ref = useRef(null);

  useEffect(() => {
    if (s.noteFocus === servedFocus) return;
    servedFocus = s.noteFocus;
    ref.current?.focus();
  }, [s.noteFocus]);
  useEffect(() => grow(ref.current), [text]);

  const change = (value) => {
    setText(value);
    if (value) drafts.set(threadId, value);
    else drafts.delete(threadId);
  };
  const save = () => {
    if (!text.trim()) return;
    a.addNote(threadId, text).then((board) => { if (!board) change(text); });
    change('');
  };

  return html`
    <div class="note-composer">
      <textarea ref=${ref} rows="1" value=${text} placeholder=${s.phone ? 'Add a note' : 'Add a note, Enter saves (Shift+Enter: new line)'}
        aria-label="New note" enterkeyhint=${s.phone ? 'enter' : undefined} onInput=${(event) => change(event.currentTarget.value)}
        onKeyDown=${(event) => {
          // A phone: Return makes a new line and Save saves.
          if (s.phone) return;
          // Enter saves; Shift+Enter is a new line; ⌘+Enter saves too.
          if (isSaveKey(event) || (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.isComposing)) { event.preventDefault(); save(); }
        }}></textarea>
      ${s.phone && text.trim() && html`
        <div class="note-composer-foot">
          <button class="btn btn-primary phone-wide" onClick=${save}>Save</button>
        </div>`}
    </div>`;
}

function NoteEditor({ note, onDone }) {
  const { a } = useApp();
  const [text, setText] = useState(note.text ?? '');
  const ref = useRef(null);
  useEffect(() => { ref.current?.focus(); grow(ref.current); }, []);
  const save = () => {
    const clean = text.trim();
    if (clean && clean !== note.text) a.updateNote(note.id, { text: clean });
    onDone();
  };
  return html`
    <div class="note-edit">
      <textarea ref=${ref} rows="3" value=${text} aria-label="Edit note"
        onInput=${(event) => { setText(event.currentTarget.value); grow(event.currentTarget); }}
        onKeyDown=${(event) => {
          if (isSaveKey(event)) { event.preventDefault(); save(); }
          if (event.key === 'Escape') { event.stopPropagation(); onDone(); }
        }}></textarea>
      <div class="note-composer-foot">
        <button class="btn btn-small btn-quiet" onClick=${onDone}>Cancel</button>
        <button class="btn btn-small btn-primary" disabled=${!text.trim()} onClick=${save}>Save</button>
      </div>
    </div>`;
}

function Note({ note }) {
  const { s, a } = useApp();
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const saving = String(note.id).startsWith('tmp_');

  const askDelete = () => {
    if (confirming) { a.deleteNote(note.id); return; }
    setConfirming(true);
    setTimeout(() => setConfirming(false), 3000);
  };

  return html`
    <li class=${cx('note', note.done && 'is-done', saving && 'is-saving')}>
      <input type="checkbox" class="note-check" checked=${Boolean(note.done)} disabled=${saving}
        aria-label=${note.done ? 'Mark as not done' : 'Mark as done'} title=${note.done ? 'Done. Click to reopen' : 'Tick when done'}
        onChange=${() => a.updateNote(note.id, { done: !note.done })} />
      <div class="note-body">
        ${editing
          ? html`<${NoteEditor} note=${note} onDone=${() => setEditing(false)} />`
          : html`<${Markdown} text=${note.text} />`}
        ${!editing && html`
          <div class="note-meta">
            <span class="time" title=${fullTime(note.createdAt)}>${saving ? 'saving…' : timeLabel(note.createdAt, s.now)}</span>
            ${note.updatedAt && note.updatedAt !== note.createdAt && !saving && html`<span>edited</span>`}
            <span class="spacer"></span>
            <button class="icon-btn" title="Edit note" aria-label="Edit note" disabled=${saving} onClick=${() => setEditing(true)}><${Icon} name="edit" size=${12} /></button>
            <button class=${cx('icon-btn', confirming && 'is-danger')} title=${confirming ? (s.phone ? 'Tap again to delete' : 'Click again to delete') : 'Delete note'}
              aria-label=${confirming ? 'Confirm delete note' : 'Delete note'} disabled=${saving} onClick=${askDelete}>
              ${confirming ? (s.phone ? 'Tap again to delete' : 'Delete?') : html`<${Icon} name="trash" size=${12} />`}
            </button>
          </div>`}
      </div>
    </li>`;
}

export function Notes({ threadId }) {
  const { d } = useApp();
  const notes = notesFor(d.board, threadId);
  return html`
    <div class="notes">
      ${notes.length === 0 && html`<${Composer} threadId=${threadId} />`}
      ${notes.length > 0 && html`<ul class="note-list">${notes.map((note) => html`<${Note} key=${note.id} note=${note} />`)}</ul>`}
      ${notes.length > 0 && html`<${Composer} threadId=${threadId} />`}
    </div>`;
}
