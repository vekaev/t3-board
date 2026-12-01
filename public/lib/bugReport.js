// What the bug button sends along: the page's recent errors (caught here as they happen, at most 30, newest
// last), the view, and the Mac app's version when the page runs in it.

const MAX = 30;
const errors = [];

export function noteError(text) {
  const line = `${new Date().toISOString().slice(11, 19)} ${String(text ?? '').replace(/\s+/g, ' ').slice(0, 300)}`;
  if (errors.at(-1) === line) return;
  errors.push(line);
  if (errors.length > MAX) errors.shift();
}

export function recentErrors() {
  return [...errors];
}

/** "0.2.0" from the Mac app's "T3BoardApp/0.2.0" in the user agent, else null (a browser). */
export function appVersion(userAgent) {
  return /T3BoardApp\/([\w.-]+)/.exec(String(userAgent ?? ''))?.[1] ?? null;
}

export function bugContext({ view = '', userAgent = '' } = {}) {
  return { view: String(view).slice(0, 200), app: appVersion(userAgent), errors: recentErrors() };
}

if (typeof window !== 'undefined') {
  window.addEventListener('error', (event) => noteError(`${event.message} (${String(event.filename ?? '').split('/').pop()}:${event.lineno})`));
  window.addEventListener('unhandledrejection', (event) => noteError(`unhandled: ${event.reason?.message ?? event.reason}`));
}
