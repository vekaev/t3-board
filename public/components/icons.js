import { html } from '../vendor/htm-preact.js';

// Small line icons on a 16px grid. A shape is a path string, or [cx, cy, r] for a circle.
const ICONS = {
  chevron: ['M6 4l4 4-4 4'],
  'chevron-down': ['M4 6l4 4 4-4'],
  folder: ['M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.4 1.5h5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z'],
  plus: ['M8 3.5v9M3.5 8h9'],
  search: [[7, 7, 4.5], 'M10.5 10.5L14 14'],
  list: ['M5.5 4h8M5.5 8h8M5.5 12h8M2.5 4h.01M2.5 8h.01M2.5 12h.01'],
  board: ['M2.5 3h3v10h-3zM6.5 3h3v6h-3zM10.5 3h3v8h-3z'],
  refresh: ['M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5'],
  sun: [[8, 8, 2.5], 'M8 1.5V3M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1'],
  moon: ['M13 9.5A5.5 5.5 0 0 1 6.5 3 5.5 5.5 0 1 0 13 9.5z'],
  monitor: ['M2.5 3.5h11v7h-11zM6 13h4M8 10.5V13'],
  close: ['M4 4l8 8M12 4l-8 8'],
  open: ['M6.5 3.5h-3v9h9v-3M9.5 3.5h3v3M12.5 3.5L7.5 8.5'],
  note: ['M3.5 2.5h9v8l-3 3h-6zM9.5 13.5v-3h3M5.5 5.5h5M5.5 8h3'],
  fork: [[5, 3.5, 1.5], [5, 12.5, 1.5], [11, 5, 1.5], 'M5 5v6M11 6.5c0 2.6-6 1.4-6 4.5'],
  pr: [[4.5, 4, 1.5], [4.5, 12, 1.5], [11.5, 12, 1.5], 'M4.5 5.5v5M11.5 10.5V7a2 2 0 0 0-2-2H8M9.5 3.5L8 5l1.5 1.5'],
  merged: [[4.5, 4, 1.5], [4.5, 12, 1.5], [11.5, 9, 1.5], 'M4.5 5.5v5M4.5 5.5c0 2.3 2.2 3.5 5.5 3.5'],
  draft: [[4.5, 4, 1.5], [4.5, 12, 1.5], [11.5, 12, 1.5], 'M4.5 5.5v5M11.5 4.5v.01M11.5 7.5v.01'],
  check: ['M3.5 8.5l3 3 6-7'],
  'check-circle': [[8, 8, 5.5], 'M5.5 8.2l1.8 1.8 3.2-3.6'],
  'x-circle': [[8, 8, 5.5], 'M6 6l4 4M10 6l-4 4'],
  alert: ['M8 2.5l6 10.5H2zM8 6.5v3M8 11.5v.01'],
  clock: [[8, 8, 5.5], 'M8 5v3l2 1.5'],
  play: ['M5 3.5l7 4.5-7 4.5z'],
  'eye-off': ['M2 2l12 12M6.6 6.6a2 2 0 0 0 2.8 2.8M4.4 4.5C3 5.3 2 6.5 1.5 8c1 2.6 3.5 4.5 6.5 4.5 1 0 1.9-.2 2.7-.6M7 3.6c.3-.1.7-.1 1-.1 3 0 5.5 1.9 6.5 4.5-.3.8-.8 1.5-1.4 2.1'],
  eye: ['M1.5 8c1-2.6 3.5-4.5 6.5-4.5s5.5 1.9 6.5 4.5c-1 2.6-3.5 4.5-6.5 4.5S2.5 10.6 1.5 8z', [8, 8, 2]],
  link: ['M6.5 9.5l3-3M7 4.5l1-1A2.5 2.5 0 0 1 11.5 7l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1'],
  trash: ['M3 4.5h10M6.5 4.5v-2h3v2M4.5 4.5l.5 9h6l.5-9M6.8 7v4M9.2 7v4'],
  edit: ['M3 13l.5-2.5 7-7 2 2-7 7zM9.5 4.5l2 2'],
  inbox: ['M2.5 9l2-5.5h7l2 5.5v3.5h-11zM2.5 9h3l1 1.5h3l1-1.5h3'],
  user: [[8, 5.5, 2.5], 'M3 13.5c.5-2.5 2.5-4 5-4s4.5 1.5 5 4'],
  ticket: ['M2.5 4.5h11V7a1 1 0 0 0 0 2v2.5h-11V9a1 1 0 0 0 0-2z'],
  back: ['M13 8H3M7 4L3 8l4 4'],
  forward: ['M3 8h10M9 4l4 4-4 4'],
  copy: ['M5.5 5.5h7v8h-7zM3.5 10.5v-8h7'],
  gear: [[8, 8, 2.2], 'M8 1.8v1.7M8 12.5v1.7M1.8 8h1.7M12.5 8h1.7M3.6 3.6l1.2 1.2M11.2 11.2l1.2 1.2M3.6 12.4l1.2-1.2M11.2 4.8l1.2-1.2'],
  bug: ['M5.5 5.5a2.5 2.5 0 0 1 5 0', 'M4.5 6.5h7v3.5a3.5 3.5 0 0 1-7 0z', 'M8 6.5v7', 'M2.5 8.5h2M11.5 8.5h2M3 12l1.7-1M13 12l-1.7-1M3.5 5l1.3 1.2M12.5 5l-1.3 1.2'],
  help: [[8, 8, 5.5], 'M6.5 6.5a1.5 1.5 0 1 1 2.3 1.3c-.5.3-.8.7-.8 1.2M8 11v.01'],
  'arrow-left': ['M9.5 4l-4 4 4 4'],
  'arrow-right': ['M6.5 4l4 4-4 4'],
  layers: ['M8 2.5l5.5 3-5.5 3-5.5-3zM2.5 8.5l5.5 3 5.5-3'],
  undo: ['M5 6h5a3 3 0 0 1 0 6H6M5 6l2.5-2.5M5 6l2.5 2.5'],
  star: ['M8 2l1.8 3.7 4 .6-2.9 2.8.7 4L8 11.2 4.4 13.1l.7-4L2.2 6.3l4-.6z'],
  // A plain four-point sparkle (filled by .claude-mark in styles.css): the mark of a Claude Code session.
  claude: ['M8 1.5C8.4 5.6 10.4 7.6 14.5 8 10.4 8.4 8.4 10.4 8 14.5 7.6 10.4 5.6 8.4 1.5 8 5.6 7.6 7.6 5.6 8 1.5z'],
  pin: ['M9.5 2.5l4 4-2 .5-2.5 2.5.5 3-1 1-6-6 1-1 3 .5 2.5-2.5zM4.5 11.5l-2 2'],
  bot: ['M4 6.5h8v6H4zM8 6.5V4M8 3.5v.01M6.5 9.5v.01M9.5 9.5v.01M2.5 9v2M13.5 9v2'],
  tag: ['M2.5 2.5h5.2l5.8 5.8-5.2 5.2-5.8-5.8z', 'M5.6 5.6v.01'],
  bolt: ['M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z'],
  flag: ['M4 14V2.5M4 3h8l-2 3 2 3H4'],
  calendar: ['M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5v3M10.5 2.5v3'],
  bell: ['M4.5 11.5V7.5a3.5 3.5 0 0 1 7 0v4l1 1.5h-9zM6.8 13.5a1.3 1.3 0 0 0 2.4 0'],
  'arrow-up': ['M8 12.5v-9M4.5 7L8 3.5 11.5 7'],
  'arrow-down': ['M8 3.5v9M4.5 9L8 12.5 11.5 9'],
  more: ['M4 8v.01M8 8v.01M12 8v.01'],
  grip: ['M6 4v.01M10 4v.01M6 8v.01M10 8v.01M6 12v.01M10 12v.01'],
  branch: [[5, 3.5, 1.5], [5, 12.5, 1.5], [11, 5, 1.5], 'M5 5v6M11 6.5c0 2.6-6 1.4-6 4.5'],
  // Three lines with knobs: the View button on a phone.
  sliders: ['M2.5 4h1M6.5 4h7M2.5 8h6.5M12 8h1.5M2.5 12h2.5M8 12h5.5', [5, 4, 1.5], [10.5, 8, 1.5], [6.5, 12, 1.5]],
};

const HEAVY = new Set(['more', 'grip']);

export function Icon({ name, size = 14, class: className = '' }) {
  const shapes = ICONS[name] ?? [];
  return html`
    <svg class=${`icon ${className}`} width=${size} height=${size} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" stroke-width=${HEAVY.has(name) ? 2 : 1.5} stroke-linecap="round"
      stroke-linejoin="round" aria-hidden="true" focusable="false">
      ${shapes.map((shape) => (typeof shape === 'string'
        ? html`<path d=${shape} />`
        : html`<circle cx=${shape[0]} cy=${shape[1]} r=${shape[2]} />`))}
    </svg>`;
}
