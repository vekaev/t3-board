// Installing the board as its own app (Settings → "App in the Dock"). Chrome and other Chromium
// browsers offer the install through `beforeinstallprompt`, which is kept here so a button can show it
// later; Safari installs from its File menu. The listeners start when this file loads, which is early
// enough: the browser sends the event only after the page has loaded.

import { phoneKind } from './phone.js';

/** What Settings shows: 'installed' (running as the app), 'ready' (an Install button works),
 *  'safari' (File → Add to Dock) or 'other' (a browser that cannot install it).
 *  On a phone ("App on the Home Screen"): 'phone-installed', 'phone-ios' (Share → Add to Home Screen),
 *  'phone-ready' (an Install button works) or 'phone-other'. */
export function installView({ standalone = false, canPrompt = false, ua = '', phone = false, maxTouchPoints = 0 } = {}) {
  if (phone) {
    const kind = phoneKind({ ua, maxTouchPoints, standalone });
    if (standalone || kind === 'ios-installed') return 'phone-installed';
    if (kind === 'ios') return 'phone-ios';
    return canPrompt ? 'phone-ready' : 'phone-other';
  }
  if (standalone) return 'installed';
  if (canPrompt) return 'ready';
  if (/Safari\//.test(ua) && !/(Chrome|Chromium|CriOS|Edg|OPR|Firefox)\//.test(ua)) return 'safari';
  return 'other';
}

let held = null;
let installedNow = false;
const listeners = new Set();
const tell = () => listeners.forEach((listener) => listener());

if (typeof window !== 'undefined') {
  window.addEventListener('beforeinstallprompt', (event) => { event.preventDefault(); held = event; tell(); });
  window.addEventListener('appinstalled', () => { held = null; installedNow = true; tell(); });
}

function standalone() {
  try {
    return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  } catch {
    return false;
  }
}

export function installState({ phone = false } = {}) {
  const view = installView({ standalone: standalone(), canPrompt: Boolean(held), ua: navigator.userAgent, phone, maxTouchPoints: navigator.maxTouchPoints ?? 0 });
  return { view, justInstalled: installedNow };
}

export function onInstallChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Shows the browser's own install box; answers 'accepted', 'dismissed' or 'unavailable'. */
export async function promptInstall() {
  if (!held) return 'unavailable';
  const event = held;
  held = null;
  event.prompt();
  const { outcome } = await event.userChoice;
  tell();
  return outcome;
}
