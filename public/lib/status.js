// One status for the whole board, and the list behind it. Pure.
//
// The mark in the top bar says one word (Live, Connecting, Offline…). The list names every source the
// board reads and how fresh each is: its own data, Linear, GitHub, every computer, and whether Settle works.

import { agoLabel, clockLabel } from './time.js';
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
 * Claude Code on one computer, in words (`machines[].claude` from /api/state): `{ state, level, text, hint, join }`,
 * or null when the board says nothing about it (an older server). `state` is 'local' (read on this Mac), 'off',
 * 'sending' (another Mac sends its chats), 'stale' (it did, and has gone quiet) or 'none' (a computer the board reads
 * whose chats do not come in). `join`: the place to offer the join command (not on a phone: the command is made on
 * the board and run on that Mac). Pure.
 */
export function claudeWords(machine, now = Date.now(), { phone = false } = {}) {
  const claude = machine?.claude;
  if (!claude) return null;
  const chats = (n) => `${n ?? 0} chat${n === 1 ? '' : 's'}`;
  const state = claude.state ?? (claude.ok === false ? 'stale' : 'sending');
  if (state === 'local') return { state, level: 'ok', text: `Claude Code: ${chats(claude.chats)}`, hint: '', join: false };
  if (state === 'off') return { state, level: 'off', text: `Claude Code: off${claude.why ? ` (${claude.why})` : ''}`, hint: '', join: false };
  // Sending means heard within the minute, by the server's clock. No age here: the page's copy of when is only as
  // new as its last /api/state, so on a quiet board it would keep growing while that Mac is fine.
  if (state === 'sending') return { state, level: 'ok', text: 'Claude Code: sending', hint: '', join: false };
  if (state === 'stale') {
    return { state, level: 'warn', text: `Claude Code: last heard ${claude.lastSeenAt ? clockLabel(claude.lastSeenAt, now) : 'never'} (asleep or offline?)`, hint: '', join: false };
  }
  return {
    state: 'none', level: 'off', text: 'Claude Code: not connected',
    hint: phone ? 'do this from that Mac\'s browser (Settings → Other computers)' : 'make the join command and run it in Terminal on that Mac',
    join: !phone,
  };
}

/**
 * `{ level: 'ok' | 'warn' | 'bad', word, issues, lines: [{ id, name, level, text, sub?, hint?, join? }] }`.
 * Every computer gets a line, and under it one Claude Code line (`sub: true`), when the server says how it is.
 * `input` is the part of the page's state that matters: `{ stateOk, conn, lastOkAt, loadError, data }`.
 */
export function boardStatus(input, now = Date.now()) {
  const { stateOk = false, conn = 'connecting', lastOkAt = null, loadError = null, data = null, phone = false } = input ?? {};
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
    // Claude Code there: its own line under the computer's (a Mac known only from its sender has that line alone).
    const claude = claudeWords(machine, now, { phone });
    const claudeLine = claude && { id: `claude:${machine.id}`, name: '', sub: true, level: claude.level, text: claude.text, hint: claude.hint, join: claude.join, machineId: machine.id };
    if (machine.local) {
      lines.push({ id: `machine:${machine.id}`, name, level: machine.ok === false ? 'bad' : 'ok', text: machine.ok === false ? (machine.error || 'T3 Code data cannot be read') : 'this computer' });
      if (claudeLine) lines.push(claudeLine);
      continue;
    }
    if (claude && machine.claudeOnly) {
      lines.push({ ...claudeLine, id: `machine:${machine.id}`, name, sub: false });
      continue;
    }
    const daysLeft = machine.expiresAt ? Math.floor((Date.parse(machine.expiresAt) - now) / DAY) : null;
    const token = daysLeft == null ? '' : daysLeft < 0 ? 'its access has run out' : `access runs out in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`;
    const tokenSoon = daysLeft != null && daysLeft < TOKEN_WARN_DAYS;
    if (machine.ok === false) {
      lines.push({ id: `machine:${machine.id}`, name, level: 'bad', text: `${machine.error || 'not reachable'}${machine.refreshedAt ? `; last read ${ago(machine.refreshedAt, now)}` : ''}` });
    } else {
      const read = `${machine.live ? 'live, ' : ''}${machine.refreshedAt ? `read ${ago(machine.refreshedAt, now)}` : 'not read yet'}`;
      lines.push({ id: `machine:${machine.id}`, name, level: tokenSoon ? 'warn' : 'ok', text: token ? `${read}; ${token}` : read });
    }
    if (claudeLine) lines.push(claudeLine);
  }

  const actions = data?.t3?.actions;
  if (actions) lines.push({ id: 'settle', name: 'Settle', level: actions.ok ? 'ok' : 'warn', text: actions.ok ? 'T3 Code answers' : (actions.error || 'T3 Code is not reachable') });

  const others = lines.slice(1);
  const issues = others.filter((line) => line.level !== 'ok' && line.level !== 'off').length;
  // The board's own line decides between live and offline; any other trouble makes it a warning.
  const level = lines[0].level === 'bad' ? 'bad' : (lines[0].level === 'warn' || issues > 0) ? 'warn' : 'ok';
  return { level, state, word: CONN_WORDS[state], issues, lines };
}
