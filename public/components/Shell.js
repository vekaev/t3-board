import { html, useEffect, useState } from '../vendor/htm-preact.js';
import { api } from '../api.js';
import { cx, useApp } from './context.js';
import { Rail } from './Rail.js';
import { Banners, Header, ProjectChips, SelectionBar, Toolbar } from './Toolbar.js';
import { Today } from './Today.js';
import { Starred } from './Starred.js';
import { List } from './List.js';
import { Board } from './Board.js';
import { Detail } from './Detail.js';
import { PopoverHost } from './Popover.js';
import { Toasts } from './Toasts.js';
import { CopyForAgent } from './bits.js';
import { LockedPage, MoreScreen, NowBar, PhoneHeader, PhoneToolbar, SelectBar, TabBar } from './Phone.js';

const LIMITS = { rail: [200, 480, 260], panel: [320, 760, 420] };

// A drag handle on the edge of the rail or the panel. While dragging it writes the
// width straight to a CSS variable; the store only hears about the final value.
function Resizer({ side, value, onChange }) {
  const [min, max, initial] = LIMITS[side];
  const variable = side === 'rail' ? '--rail-w' : '--panel-w';
  const clamp = (width) => Math.round(Math.min(max, Math.max(min, width)));

  const onPointerDown = (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const app = handle.closest('.app');
    const startX = event.clientX;
    let latest = value;
    handle.setPointerCapture(event.pointerId);
    document.documentElement.classList.add('is-resizing');
    const move = (ev) => {
      const delta = ev.clientX - startX;
      latest = clamp(side === 'rail' ? value + delta : value - delta);
      app.style.setProperty(variable, `${latest}px`);
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      document.documentElement.classList.remove('is-resizing');
      onChange(latest);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  const onKeyDown = (event) => {
    const step = { ArrowLeft: -16, ArrowRight: 16 }[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    onChange(clamp(side === 'rail' ? value + step : value - step));
  };

  return html`
    <div class=${`resizer resizer-${side}`} role="separator" aria-orientation="vertical" tabindex="0"
      aria-label=${side === 'rail' ? 'Resize the sidebar' : 'Resize the detail panel'} aria-valuenow=${value}
      aria-valuemin=${min} aria-valuemax=${max} title="Drag to resize, double-click to reset"
      onPointerDown=${onPointerDown} onKeyDown=${onKeyDown} onDblClick=${() => onChange(initial)}></div>`;
}

// The locked page: a browser without the key types a one-time code and gets it. `phone`: the same box in
// a phone's words and sizes (no shell commands: there is no terminal on a phone).
export function PairBox({ phone = false }) {
  const { a } = useApp();
  const [code, setCode] = useState('');
  const [error, setError] = useState(null);
  // A request an agent can approve (`t3-board pair --approve <id>`); the page checks every 2 s and lets itself in.
  const [ask, setAsk] = useState(null);
  useEffect(() => {
    let stopped = false;
    let id = null;
    let timer = null;
    const fresh = async () => { try { id = (await api.pairAsk()).id; if (!stopped) setAsk(id); } catch { id = null; } };
    const tick = async () => {
      if (stopped) return;
      if (!id) await fresh();
      else {
        try { if ((await api.pairCollect(id))?.ok) { window.location.reload(); return; } } catch { await fresh(); }
      }
      timer = setTimeout(tick, 2000);
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);
  const send = async (value) => {
    setError(null);
    try {
      await api.pair(value);
      window.location.reload();
    } catch (err) {
      setError(err.message);
    }
  };
  const submit = (event) => { event.preventDefault(); send(code); };
  // A pasted code (from `t3-board pair --copy`, through an agent) lets the browser in at once.
  const pasted = (event) => {
    const text = event.clipboardData?.getData('text') ?? '';
    if (/^\s*[A-Za-z0-9]{4}[-\s]?[A-Za-z0-9]{4}\s*$/.test(text)) { event.preventDefault(); setCode(text.trim()); send(text.trim()); }
  };
  const filled = code.replace(/[^A-Za-z0-9]/g, '').length >= 8;
  if (phone) {
    return html`
      <h1 class="locked-title">This phone has no key for the board yet</h1>
      <p>On your Mac, open the board → Settings → Another browser → Make a code. Type it here.</p>
      <form class="pair-form" onSubmit=${submit}>
        <input type="text" value=${code} maxLength=${12} placeholder="K7QP-M2XD" aria-label="Pairing code"
          autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck=${false} enterkeyhint="go"
          onInput=${(event) => setCode(event.currentTarget.value)} onPaste=${pasted} />
        <button class="btn btn-primary" type="submit" disabled=${!filled}>Let this phone in</button>
      </form>
      ${error && html`<p class="hint is-error">${error}</p>`}
      <p class="hint">The Home Screen app has its own sign-in, so it needs its own code once.</p>
      <p class="agent-ask"><${CopyForAgent} kind="pair" ask=${ask} label="Copy a request for your agent" /> Paste it into Claude Code or Codex on the Mac: it approves this phone, and the page lets itself in.</p>`;
  }
  return html`
    <p class="empty-title">This browser has no key for the board yet</p>
    <p>So that other programs and accounts cannot read it, the board answers only browsers that were let in once.</p>
    <form class="pair-form" onSubmit=${submit}>
      <input type="text" value=${code} maxLength=${12} placeholder="Pairing code, e.g. K7QP-M2XD" aria-label="Pairing code"
        autocomplete="one-time-code" onInput=${(event) => setCode(event.currentTarget.value)} onPaste=${pasted} />
      <button class="btn btn-primary" type="submit" disabled=${code.replace(/[^A-Za-z0-9]/g, '').length < 8}>Let this browser in</button>
    </form>
    ${error && html`<p class="hint is-error">${error}</p>`}
    <p class="agent-ask"><${CopyForAgent} kind="pair" ask=${ask} label="Copy a request for your agent" /> Paste it into Claude Code or Codex: it approves this browser, and the page lets itself in. Or paste a code here.</p>
    <p class="hint">Or by hand, on the Mac that runs the board: <code>bin/t3-board pair</code> in the board's folder, or Settings → Another browser in a browser that already has the board. On that Mac itself, <code>bin/t3-board open</code> lets its browser in directly.</p>`;
}

function Content() {
  const { s } = useApp();
  if (!s.data) {
    return s.stateOk
      ? html`<div class="empty"><p class="empty-title">Loading sessions…</p></div>`
      : html`
        <div class="empty" role="alert">
          ${s.loadError === 'locked'
            ? html`<${PairBox} />`
            : html`<p class="empty-title">Cannot reach the board server</p>
                <p>${s.loadError}</p>
                <p>It retries on its own. Start it with <code>node server/server.mjs</code> if it is not running.</p>`}
        </div>`;
  }
  if (s.ui.view.type === 'smart' && s.ui.view.id === 'today') return html`<${Today} />`;
  return s.ui.mode === 'board' ? html`<${Board} />` : html`<${List} />`;
}

// The phone layout (see "Phone layout" in docs/ARCHITECTURE.md): a header, the content, a tab bar at the
// bottom, More (the left bar) and the session page full screen. No rail column and no resizers.
function PhoneShell() {
  const { s, d } = useApp();
  if (!s.data) {
    return html`<div class="app is-narrow"><${LockedPage} /><${Toasts} /></div>`;
  }
  const panelShown = s.ui.panelOpen && Boolean(d.selected) && (!s.narrow || s.peek);
  const today = s.ui.view.type === 'smart' && s.ui.view.id === 'today';
  return html`
    <div class=${cx('app', 'is-narrow', panelShown && 'has-panel')}>
      <main class="main">
        <${PhoneHeader} />
        ${!today && html`<${PhoneToolbar} />`}
        <${Banners} />
        <${Starred} />
        <div class="content"><${Content} /></div>
      </main>
      ${!today && !s.selecting && !panelShown && html`<${NowBar} />`}
      ${s.selecting ? html`<${SelectBar} />` : !panelShown && html`<${TabBar} />`}
      ${s.more && html`<${MoreScreen} />`}
      ${panelShown && html`<${Detail} key=${d.selected.id} />`}
      <${PopoverHost} />
      <${Toasts} />
    </div>`;
}

export function Shell() {
  const { s, d, a } = useApp();
  if (s.phone) return html`<${PhoneShell} />`;
  const panelShown = s.ui.panelOpen && Boolean(d.selected) && (!s.narrow || s.peek);
  const today = s.ui.view.type === 'smart' && s.ui.view.id === 'today';
  const style = { '--rail-w': `${s.ui.railWidth}px`, '--panel-w': `${s.ui.panelWidth}px` };
  return html`
    <div class=${cx('app', panelShown && 'has-panel', s.narrow && 'is-narrow')} style=${style}>
      <${Rail} />
      <${Resizer} side="rail" value=${s.ui.railWidth} onChange=${(railWidth) => a.setUi({ railWidth })} />
      <main class="main">
        <${Header} />
        ${!today && html`<${Toolbar} />`}
        <${Banners} />
        <${SelectionBar} />
        <${Starred} />
        <div class="content"><${Content} /></div>
      </main>
      ${panelShown && html`
        ${!s.narrow && html`<${Resizer} side="panel" value=${s.ui.panelWidth} onChange=${(panelWidth) => a.setUi({ panelWidth })} />`}
        <${Detail} key=${d.selected.id} />`}
      <${PopoverHost} />
      <${Toasts} />
    </div>`;
}
