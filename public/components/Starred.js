import { html } from '../vendor/htm-preact.js';
import { cx, useApp } from './context.js';
import { Icon } from './icons.js';
import { Row } from './List.js';

// The starred sessions: the board's own star (not T3 Code's pin), kept above every view and filter.
// Built like a section of the list below (same heading, same rows, same width), so the two read as one.
export function Starred() {
  const { s, d, a } = useApp();
  const list = d.starred;
  if (!s.data || list.length === 0) return null;
  const folded = Boolean(s.ui.starredFolded);
  return html`
    <section class="starred" aria-label="Starred sessions">
      <button class=${cx('list-group', 'starred-head', folded && 'is-collapsed')} aria-expanded=${!folded}
        title=${folded ? 'Show the starred sessions' : 'Fold the starred sessions'} onClick=${() => a.setUi({ starredFolded: !folded })}>
        <${Icon} name=${folded ? 'chevron' : 'chevron-down'} size=${12} />
        <${Icon} name="star" size=${13} class="starred-icon" />
        <span class="list-group-title">Starred</span>
        <span class="count">${list.length}</span>
      </button>
      ${!folded && html`<div class="starred-list" role="listbox" aria-label="Starred sessions">${list.map((thread) => html`<${Row} key=${thread.id} thread=${thread} />`)}</div>`}
    </section>`;
}
