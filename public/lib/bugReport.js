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

const MAX_SIDE = 2000;
const MAX_BYTES = 5 * 1024 * 1024;

/**
 * A screenshot ready to send: drawn again at most 2000 px on its longer side (PNG, or JPEG when the PNG would
 * be over 5 MB). `{ name, data }` with `data` a data: URL, or null when it is not an image this browser can read.
 */
export async function readScreenshot(file) {
  if (!file || !/^image\//.test(file.type)) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    let data = canvas.toDataURL('image/png');
    if (data.length * 0.75 > MAX_BYTES) data = canvas.toDataURL('image/jpeg', 0.85);
    return { name: file.name || 'screenshot', data };
  } catch {
    return null;
  }
}

/** The image files in a paste or a drop. */
export function imageFiles(transfer) {
  return [...(transfer?.files ?? [])].filter((file) => /^image\//.test(file.type));
}

/**
 * Screenshots dropped anywhere on the board (not on a box that takes them itself) go to a bug report instead of
 * the browser opening the image in place of the board. While files are dragged over the window, <html> has
 * `is-file-drag` for the hint. `onDrop(files)` gets the images; a drop with none is just swallowed.
 */
export function watchScreenshotDrops(onDrop) {
  const hasFiles = (event) => [...(event.dataTransfer?.types ?? [])].includes('Files');
  const root = document.documentElement;
  const done = () => root.classList.remove('is-file-drag');
  window.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    root.classList.add('is-file-drag');
  });
  window.addEventListener('dragleave', (event) => { if (!event.relatedTarget) done(); });
  window.addEventListener('dragend', done);
  window.addEventListener('drop', (event) => {
    done();
    if (!hasFiles(event) || event.defaultPrevented) return;
    event.preventDefault();
    const files = imageFiles(event.dataTransfer);
    if (files.length) onDrop(files);
  });
}
