// The installed app's title bar (and, with the title bar hidden, the patch behind Chrome's controls in
// the top-right corner) takes the page's theme colour. Keep it the colour of whatever sits in that
// corner: the session panel when it is open, otherwise the page background. Follows the theme setting
// and the system light/dark switch. On a Mac the patch behind the window buttons (top left) gets the
// same colour, so the sidebar's header row takes it too (`--titlebar`). Watches only two attributes, so it costs nothing while idle.

function meta() {
  const all = [...document.querySelectorAll('meta[name="theme-color"]')];
  all.slice(1).forEach((el) => el.remove());
  const el = all[0] || document.head.appendChild(Object.assign(document.createElement('meta'), { name: 'theme-color' }));
  el.removeAttribute('media');
  return el;
}

// A phone: the colour of the top of the screen (Safari's top bar and the status bar take it): the session
// page's head while it is open, else the header, else the page. The first that is not see-through.
function phoneColour(app, panel) {
  const order = [panel?.querySelector('.panel-head'), panel, app?.querySelector('.main-head'), document.body];
  for (const el of order) {
    if (!el) continue;
    const colour = getComputedStyle(el).backgroundColor;
    if (colour && colour !== 'transparent' && !/rgba\([^)]*,\s*0\)$/.test(colour)) return colour;
  }
  return getComputedStyle(document.body).backgroundColor;
}

export function watchTitlebarColour() {
  if (typeof document === 'undefined') return;
  let last = '';
  let watchedApp = null;
  const appWatch = new MutationObserver(() => sync());
  function sync() {
    const app = document.querySelector('.app');
    if (app && app !== watchedApp) { appWatch.disconnect(); appWatch.observe(app, { attributes: true, attributeFilter: ['class'] }); watchedApp = app; }
    const panel = app?.classList.contains('has-panel') ? app.querySelector('.panel') : null;
    const colour = document.documentElement.classList.contains('is-phone') ? phoneColour(app, panel) : getComputedStyle(panel || document.body).backgroundColor;
    if (colour && colour !== last) {
      last = colour;
      meta().content = colour;
      // Chrome paints the patch behind the window buttons (top left) in this colour too: the sidebar's header takes it, so they match.
      document.documentElement.style.setProperty('--titlebar', colour);
    }
  }
  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  new MutationObserver(() => { if (document.querySelector('.app') !== watchedApp) sync(); }).observe(document.getElementById('app') || document.body, { childList: true });
  try { window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', sync); } catch {}
  sync();
  setTimeout(sync, 0);
}
