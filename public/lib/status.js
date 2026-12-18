// One status for the whole board, and the list behind it. Pure.
//
// The mark in the top bar says one word (Live, Connecting, Offline…). The list names every source the
// board reads and how fresh each is: its own data, Linear, GitHub, every computer, and whether Settle works.

import { agoLabel } from './time.js';
import { shortMachineName } from './threads.js';

const CONN_WORDS = { live: 'Live', connecting: 'Connecting', reconnecting: 'Reconnecting', offline: 'Offline', paused: 'Not live', locked: 'Locked' };
const DAY = 86400000;
/** A computer's access token is flagged this many days before it runs out. */
export const TOKEN_WARN_DAYS = 7;

const ago = (at, now) => (at ? agoLabel(at, now) : '');

// Linear and GitHub are optional. Switched off, or the command not installed, is "not set up": no banner and
// no problem in the count, just a line saying how to set it up. Any other error is a real problem.
const SET_UP = {
  linear: 'not set up: install the linear command (brew install schpet/tap/linear) and log in to see your tickets',
  github: 'not set up: install gh (brew install gh) and run gh auth login for live pull request state',
};

/** True when an optional source is simply not set up (off, or its command is not installed). */
export function notSetUp(status) {
  return Boolean(status) && !status.ok && (status.error === 'off' || /CLI not found/i.test(String(status.error ?? '')));
}

/**
 * `{ level: 'ok' | 'warn' | 'bad', word, issues, lines: [{ id, name, level, text }] }`.
 * `input` is the part of the page's state that matters: `{ stateOk, conn, lastOkAt, loadError, data }`.
 */
export function boardStatus(input, now = Date.now()) {
  const { stateOk = false, conn = 'connecting', lastOkAt = null, loadError = null, data = null } = input ?? {};
  const locked = !stateOk && loadError === 'locked';
  const state = stateOk ? (CONN_WORDS[conn] ? conn : 'connecting') : locked ? 'locked' : 'offline';
  const lines = [];

  const fresh = lastOkAt ? `updated ${ago(lastOkAt, now)}` : 'no data yet';
  lines.push({
    id: 'board', name: 'Board',
    level: state === 'live' ? 'ok' : state === 'offline' ? 'bad' : 'warn',
    text: state === 'locked' ? 'this browser has no key yet: type a pairing code on the page' : state === 'offline' ? `${loadError || 'the board server is not reachable'}; ${lastOkAt ? `last data ${ago(lastOkAt, now)}` : 'no data yet'}`
      : state === 'live' ? `live, ${fresh}` : `${CONN_WORDS[state].toLowerCase()}, ${fresh}`,
  });

  for (const [id, name] of [['linear', 'Linear'], ['github', 'GitHub']]) {
    const status = data?.integrations?.[id];
    if (!status) continue;
    const when = status.refreshedAt ? `refreshed ${ago(status.refreshedAt, now)}` : 'not refreshed yet';
    if (notSetUp(status)) { lines.push({ id, name, level: 'off', text: SET_UP[id] }); continue; }
    lines.push({ id, name, level: status.ok ? 'ok' : 'bad', text: status.ok ? `connected, ${when}` : `${status.error || 'not available'} (${when})` });
  }

  for (const machine of data?.machines ?? []) {
    // Without the owner's name in front: "MacBook Pro (2)".
    const name = shortMachineName(machine.name) || 'Computer';
    if (machine.local) {
      lines.push({ id: `machine:${machine.id}`, name, level: machine.ok === false ? 'bad' : 'ok', text: machine.ok === false ? (machine.error || 'T3 Code data cannot be read') : 'this computer' });
      continue;
    }
    // A Mac that sends its Claude Code chats (`claude`): amber while it is not heard from, its chats shown as read then.
    const claude = machine.claude ?? null;
    const claudeText = claude ? (claude.ok === false ? `Claude Code chats: last heard ${claude.lastSeenAt ? ago(claude.lastSeenAt, now) : 'never'}` : `Claude Code chats: heard ${claude.lastSeenAt ? ago(claude.lastSeenAt, now) : 'just now'}`) : '';
    if (claude && machine.claudeOnly) {
      lines.push({ id: `machine:${machine.id}`, name, level: claude.ok === false ? 'warn' : 'ok', text: claudeText });
      continue;
    }
    const daysLeft = machine.expiresAt ? Math.floor((Date.parse(machine.expiresAt) - now) / DAY) : null;
    const token = daysLeft == null ? '' : daysLeft < 0 ? 'its access has run out' : `access runs out in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`;
    const tokenSoon = daysLeft != null && daysLeft < TOKEN_WARN_DAYS;
    const withClaude = (text) => (claude?.ok === false ? `${text}; ${claudeText}` : text);
    if (machine.ok === false) {
      lines.push({ id: `machine:${machine.id}`, name, level: 'bad', text: withClaude(`${machine.error || 'not reachable'}${machine.refreshedAt ? `; last read ${ago(machine.refreshedAt, now)}` : ''}`) });
    } else {
      const read = `${machine.live ? 'live, ' : ''}${machine.refreshedAt ? `read ${ago(machine.refreshedAt, now)}` : 'not read yet'}`;
      lines.push({ id: `machine:${machine.id}`, name, level: tokenSoon || claude?.ok === false ? 'warn' : 'ok', text: withClaude(token ? `${read}; ${token}` : read) });
    }
  }

  const actions = data?.t3?.actions;
  if (actions) lines.push({ id: 'settle', name: 'Settle', level: actions.ok ? 'ok' : 'warn', text: actions.ok ? 'T3 Code answers' : (actions.error || 'T3 Code is not reachable') });

  const others = lines.slice(1);
  const issues = others.filter((line) => line.level !== 'ok' && line.level !== 'off').length;
  // The board's own line decides between live and offline; any other trouble makes it a warning.
  const level = lines[0].level === 'bad' ? 'bad' : (lines[0].level === 'warn' || issues > 0) ? 'warn' : 'ok';
  return { level, state, word: CONN_WORDS[state], issues, lines };
}
