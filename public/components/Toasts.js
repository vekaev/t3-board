import { html } from '../vendor/htm-preact.js';
import { cx, useApp } from './context.js';
import { Icon } from './icons.js';

export function Toasts() {
  const { s, a } = useApp();
  if (s.toasts.length === 0) return null;
  return html`
    <div class="toasts" role="status" aria-live="polite">
      ${(s.phone ? s.toasts.slice(-2) : s.toasts).map((toast) => html`
        <div key=${toast.id} class=${cx('toast', toast.kind === 'error' && 'toast-error', toast.kind === 'reminder' && 'toast-reminder')}>
          ${toast.kind === 'error' && html`<${Icon} name="alert" />`}
          ${toast.kind === 'reminder' && html`<${Icon} name="bell" />`}
          <span class="toast-text">${toast.text}</span>
          ${toast.action && html`
            <button class="btn btn-small" onClick=${() => { toast.action.run(); a.dismissToast(toast.id); }}>
              ${toast.action.label}
            </button>`}
          <button class="icon-btn" title="Dismiss" aria-label="Dismiss" onClick=${() => a.dismissToast(toast.id)}>
            <${Icon} name="close" size=${12} />
          </button>
        </div>`)}
    </div>`;
}
