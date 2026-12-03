// Outside links from the installed app. The app is a Chrome app, so a link it opens lands in Chrome,
// not in the owner's default browser. On the Mac that runs the board the server can open it with
// macOS `open` instead (POST /api/open-link); elsewhere (a normal tab, or the app on the other Mac)
// links open as they always did. The Mac app (mac/T3Board.swift) is not `standalone`, so there links
// are a plain window.open / target=_blank, which the app hands to the default browser, on either address.

/** True when a link to `href` should go to the server: the installed app, on this Mac, an http(s) link. */
export function handOff({ installed = false, host = '', href = '' } = {}) {
  if (!installed) return false;
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  return /^https?:\/\//i.test(String(href));
}

function installedApp() {
  try {
    return ['standalone', 'window-controls-overlay', 'minimal-ui']
      .some((mode) => window.matchMedia(`(display-mode: ${mode})`).matches);
  } catch {
    return false;
  }
}

const wanted = (href) => handOff({ installed: installedApp(), host: window.location.hostname, href });

async function viaServer(url) {
  try {
    const res = await fetch('/api/open-link', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-t3-board': '1' }, body: JSON.stringify({ url }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** Opens an outside link: in the default browser when the server can, else in a new tab. */
export async function openOutside(url) {
  if (!url) return;
  if (wanted(url)) {
    // The installed app allows a new window without a fresh click, so falling back after the answer works there.
    if (await viaServer(url)) return;
  }
  window.open(url, '_blank', 'noopener');
}

/** Every `<a target="_blank">` on the page goes through openOutside. */
export function watchOutsideLinks() {
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.target instanceof Element ? event.target.closest('a[target="_blank"][href]') : null;
    if (!link || !wanted(link.href)) return;
    event.preventDefault();
    viaServer(link.href).then((ok) => { if (!ok) window.open(link.href, '_blank', 'noopener'); });
  }, true);
}
