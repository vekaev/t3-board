// Tests for the phone layout's pure rules (public/lib/phone.js) and its stylesheet scoping.
// No DOM, no server, invented data only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  PHONE_QUERY, hashThread, historyStep, isPhone, nestTargets, phoneFromSearch, phoneKind, phonePlaceKey, sheetCloseWord,
  sheetTitle, stepBefore, tabFor, tagNeighbours, viewTweaked,
} from '../public/lib/phone.js';
import { installView } from '../public/lib/install.js';
import { buildFolderTree } from '../public/lib/folders.js';
import { canOpenHere, elsewhereMarks, livesOn, settleState } from '../public/lib/threads.js';
import { boardStatus } from '../public/lib/status.js';
import { clockLabel } from '../public/lib/time.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('theme.js carries the same phone query as lib/phone.js', () => {
  const match = read('../public/theme.js').match(/var q = '([^']+)';/);
  assert.ok(match, 'theme.js has the query as `var q = \'…\';`');
  assert.equal(match[1], PHONE_QUERY);
});

// Every selector in phone.css, read from the rules at the top level and inside @media / @supports
// (@keyframes hold steps, not selectors).
function selectorsOf(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const walk = (body) => {
    let at = 0;
    while (at < body.length) {
      const open = body.indexOf('{', at);
      if (open === -1) break;
      const prelude = body.slice(at, open).trim();
      let depth = 1;
      let end = open + 1;
      while (end < body.length && depth > 0) {
        if (body[end] === '{') depth += 1;
        else if (body[end] === '}') depth -= 1;
        end += 1;
      }
      const inner = body.slice(open + 1, end - 1);
      if (/^@(media|supports)\b/.test(prelude)) walk(inner);
      else if (!/^@keyframes\b/.test(prelude)) {
        // Split on commas that are not inside :is(…) / :not(…).
        let level = 0;
        let part = '';
        for (const char of prelude) {
          if (char === '(') level += 1;
          if (char === ')') level -= 1;
          if (char === ',' && level === 0) { out.push(part.trim()); part = ''; } else part += char;
        }
        out.push(part.trim());
      }
      at = end;
    }
  };
  walk(text);
  return out;
}

test('every phone.css selector starts with html.is-phone, so the desktop never matches it', () => {
  const css = read('../public/phone.css');
  const selectors = selectorsOf(css);
  assert.ok(selectors.length > 50, 'the stylesheet was read');
  const strays = selectors.filter((selector) => !/^html\.is-phone(?![\w-])/.test(selector));
  assert.deepEqual(strays, []);
  assert.ok(!/@container/.test(css), 'no container queries in phone.css');
});

test('the selector reader splits lists and skips keyframes', () => {
  assert.deepEqual(selectorsOf('a, b:is(.x, .y) { color: red } @keyframes k { from { top: 0 } } @media (x) { c { top: 0 } }'), ['a', 'b:is(.x, .y)', 'c']);
});

test('styles.css says nothing about the phone (the desktop stylesheet is untouched)', () => {
  assert.ok(!read('../public/styles.css').includes('is-phone'));
});

test('phoneFromSearch: ?phone=1 forces the phone layout, ?phone=0 the desktop, anything else leaves it to the query', () => {
  assert.equal(phoneFromSearch('?phone=1'), true);
  assert.equal(phoneFromSearch('?theme=dark&phone=0'), false);
  assert.equal(phoneFromSearch('?phone=yes'), null);
  assert.equal(phoneFromSearch(''), null);
  assert.equal(phoneFromSearch(undefined), null);
});

test('isPhone: the address wins, then the media query; a broken matchMedia means desktop', () => {
  const yes = () => ({ matches: true });
  const no = () => ({ matches: false });
  assert.equal(isPhone(yes, ''), true);
  assert.equal(isPhone(no, ''), false);
  assert.equal(isPhone(no, '?phone=1'), true);
  assert.equal(isPhone(yes, '?phone=0'), false);
  assert.equal(isPhone(() => { throw new Error('no'); }, ''), false);
  let asked = null;
  isPhone((query) => { asked = query; return { matches: false }; }, '');
  assert.equal(asked, PHONE_QUERY);
});

test('phoneKind: iPhone, iPad that says Macintosh, Home Screen app, Android, anything else', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
  const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
  assert.equal(phoneKind({ ua: iphone }), 'ios');
  assert.equal(phoneKind({ ua: iphone, standalone: true }), 'ios-installed');
  assert.equal(phoneKind({ ua: mac, maxTouchPoints: 5 }), 'ios');
  assert.equal(phoneKind({ ua: mac, maxTouchPoints: 0 }), null);
  assert.equal(phoneKind({ ua: android }), 'android');
  assert.equal(phoneKind({}), null);
});

test('installView on a phone: Home Screen words for each kind of phone', () => {
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
  assert.equal(installView({ phone: true, ua: iphone }), 'phone-ios');
  assert.equal(installView({ phone: true, ua: iphone, standalone: true }), 'phone-installed');
  assert.equal(installView({ phone: true, ua: android, canPrompt: true }), 'phone-ready');
  assert.equal(installView({ phone: true, ua: android }), 'phone-other');
  assert.equal(installView({ phone: true, ua: android, standalone: true }), 'phone-installed');
  // Without `phone` nothing changes for the desktop.
  assert.equal(installView({ ua: android, canPrompt: true }), 'ready');
});

test('tabFor lights Today, Open and Needs me for their views and More for every other view', () => {
  assert.equal(tabFor({ type: 'smart', id: 'today' }), 'today');
  assert.equal(tabFor({ type: 'smart', id: 'open' }), 'open');
  assert.equal(tabFor({ type: 'smart', id: 'needs-me' }), 'needs-me');
  assert.equal(tabFor({ type: 'smart', id: 'working' }), 'more');
  assert.equal(tabFor({ type: 'folder', id: 'f1' }), 'more');
  assert.equal(tabFor(undefined), 'more');
});

test('viewTweaked: the View button gets its dot for anything away from the plain list', () => {
  assert.equal(viewTweaked({}), false);
  assert.equal(viewTweaked({ projectIds: [], listGroup: 'machine', sort: 'activity', sortDir: null, showSettled: false, mode: 'list' }), false);
  assert.equal(viewTweaked({ projectIds: ['p1'] }), true);
  assert.equal(viewTweaked({ listGroup: 'folder' }), true);
  assert.equal(viewTweaked({ sort: 'title' }), true);
  assert.equal(viewTweaked({ sortDir: 'asc' }), true);
  assert.equal(viewTweaked({ showSettled: true }), true);
  assert.equal(viewTweaked({ mode: 'board' }), true);
});

test('sheetTitle: the session, tag, task and column take their own names; the rest fixed words', () => {
  const ctx = { threadTitle: (id) => (id === 't1' ? 'Fix login' : undefined), tagName: (id) => (id === 'f1' ? 'Invoices' : undefined), stageName: () => 'Review' };
  assert.equal(sheetTitle({ kind: 'thread-menu', id: 't1' }, ctx), 'Fix login');
  assert.equal(sheetTitle({ kind: 'thread-menu', id: 'gone' }, ctx), 'Session');
  assert.equal(sheetTitle({ kind: 'folder-menu', id: 'f1' }, ctx), 'Invoices');
  assert.equal(sheetTitle({ kind: 'task-menu', title: 'Write the tests' }, ctx), 'Write the tests');
  assert.equal(sheetTitle({ kind: 'stage-menu', id: 's1' }, ctx), 'Review');
  assert.equal(sheetTitle({ kind: 'stage-menu', id: 's1' }), 'Column');
  assert.equal(sheetTitle({ kind: 'folders' }), 'Tags');
  assert.equal(sheetTitle({ kind: 'priority' }), 'Priority and deadline');
  assert.equal(sheetTitle({ kind: 'phone-options' }), 'View');
  assert.equal(sheetTitle({ kind: 'nest' }), 'Move under');
  assert.equal(sheetTitle({ kind: 'tie' }), 'Tie to a session');
  assert.equal(sheetTitle({ kind: 'nothing-like-this' }), '');
});

test('stepBefore: up goes before the one above, down before the one after the next; nothing at the ends', () => {
  const ids = ['a', 'b', 'c', 'd'];
  assert.equal(stepBefore(ids, 'c', -1), 'b');
  assert.equal(stepBefore(ids, 'a', -1), undefined);
  assert.equal(stepBefore(ids, 'b', 1), 'd');
  assert.equal(stepBefore(ids, 'c', 1), null, 'down from the one before last goes to the end');
  assert.equal(stepBefore(ids, 'd', 1), undefined);
  assert.equal(stepBefore(ids, 'x', 1), undefined);
  assert.equal(stepBefore(null, 'a', -1), undefined);
});

test('tagNeighbours: the tags before and after at the same level', () => {
  const tree = buildFolderTree({ folders: [
    { id: 'a', name: 'A', parentId: null, order: 0 },
    { id: 'b', name: 'B', parentId: null, order: 1 },
    { id: 'b1', name: 'B1', parentId: 'b', order: 0 },
    { id: 'b2', name: 'B2', parentId: 'b', order: 1 },
    { id: 'c', name: 'C', parentId: null, order: 2 },
  ] });
  assert.deepEqual(tagNeighbours(tree, 'b'), { prev: 'a', next: 'c' });
  assert.deepEqual(tagNeighbours(tree, 'a'), { prev: null, next: 'b' });
  assert.deepEqual(tagNeighbours(tree, 'b2'), { prev: 'b1', next: null });
  assert.deepEqual(tagNeighbours(tree, 'zzz'), { prev: null, next: null });
});

test('nestTargets: open tasks other than itself and its own subtree', () => {
  const row = (id, above = [], open = true) => ({ item: { id }, above, open });
  const rows = [row('a'), row('a1', ['a']), row('a1x', ['a1', 'a']), row('b'), row('c', [], false)];
  assert.deepEqual(nestTargets(rows, 'a').map((r) => r.item.id), ['b']);
  assert.deepEqual(nestTargets(rows, 'a1').map((r) => r.item.id), ['a', 'b']);
  assert.deepEqual(nestTargets(rows, 'b').map((r) => r.item.id), ['a', 'a1', 'a1x']);
  assert.deepEqual(nestTargets(undefined, 'a'), []);
});

test('the session in the address: on a phone only while its page is on screen', () => {
  assert.equal(hashThread({ phone: true, pageOpen: true, panelOpen: true, selectedId: 't1' }), 't1');
  assert.equal(hashThread({ phone: true, pageOpen: false, panelOpen: true, selectedId: 't1' }), null, 'panelOpen is kept per browser: not a reason on a phone');
  assert.equal(hashThread({ phone: false, pageOpen: false, panelOpen: true, selectedId: 't1' }), 't1', 'the desktop as before');
  assert.equal(hashThread({ phone: false, panelOpen: false, selectedId: 't1' }), null);
  assert.equal(hashThread({ phone: true, pageOpen: true, selectedId: null }), null);
});

test('the place key: the session page is a place of its own on a phone', () => {
  assert.equal(phonePlaceKey('smart:open', false), 'smart:open');
  assert.equal(phonePlaceKey('smart:open', true), 'smart:open|panel');
  assert.equal(phonePlaceKey('smart:open', true, 'th-1'), 'smart:open|panel:th-1');
  assert.equal(phonePlaceKey('smart:open', false, 'th-1'), 'smart:open', 'no page, no session in the key');
});

test('historyStep: going from one session page to another is a step; closing either never adds one', () => {
  assert.equal(historyStep('smart:open|panel:th-39', 'smart:open|panel:th-31'), 'push', 'a related session from the page');
  assert.equal(historyStep('smart:open|panel:th-31', 'smart:open'), 'replace', 'closing the page');
  assert.equal(historyStep('smart:open|panel:th-31', 'smart:open|panel:th-31'), 'replace');
  assert.equal(historyStep('smart:open', 'smart:open|panel:th-31'), 'push', 'opening the page');
});

test('sheetCloseWord: Cancel where the sheet has its own submit button', () => {
  for (const kind of ['rename', 'task-rename', 'send', 'start', 'bug']) assert.equal(sheetCloseWord(kind), 'Cancel', kind);
  for (const kind of ['thread-menu', 'folders', 'priority', 'phone-options', 'previews']) assert.equal(sheetCloseWord(kind), 'Done', kind);
});

test('historyStep: a new place pushes; the page closing over the same place never adds a step', () => {
  assert.equal(historyStep(null, 'smart:open'), 'replace');
  assert.equal(historyStep('smart:open', 'smart:open'), 'replace');
  assert.equal(historyStep('smart:open', 'smart:open|panel'), 'push', 'opening the page');
  assert.equal(historyStep('smart:open|panel', 'smart:open'), 'replace', 'closing the page');
  assert.equal(historyStep('smart:open', 'smart:today'), 'push');
  assert.equal(historyStep('smart:open|panel', 'smart:today'), 'push');
});

test("a phone card of another Mac's Claude Code chat: the computer chip and \"as of\", and no open button", () => {
  const now = Date.parse('2026-03-10T12:00:00.000Z');
  const heard = '2026-03-10T11:02:00.000Z';
  const row = {
    id: 'claude:s-1', title: 'A chat on the other Mac', source: 'claude', asOf: heard, openUrl: 'claude://resume?session=s-1',
    machine: { id: 'env-test-mac-b', name: 'Test Mac B', local: false },
  };
  assert.deepEqual(elsewhereMarks(row, now), { chip: 'Test Mac B', asOf: `as of ${clockLabel(heard, now)}` });
  // Even a phone on the Mac it lives on follows no link, and gets the phone's own words, not "On <Mac>".
  assert.equal(canOpenHere(row, { machineId: 'env-test-mac-b' }, true), false);
  assert.equal(livesOn(row, { machineId: null }, true), null);
  // The card draws them on its chips line; the session page's dock has no open button.
  const list = read('../public/components/List.js');
  const phoneRow = list.slice(list.indexOf('function PhoneRow'));
  assert.match(phoneRow, /<\$\{ElsewhereMarks\} thread=\$\{thread\}/);
  const dock = read('../public/components/Phone.js');
  const panelDock = dock.slice(dock.indexOf('export function PanelDock'), dock.indexOf('export function LockedPage'));
  assert.ok(!panelDock.includes('openInT3'), 'no open button on the phone');
});

test('a board card keeps "as of" outside its title, which is cut to 2 lines', () => {
  // A long title would push the mark past the clamp, and on a card "as of" is the only sign the chat is stale.
  const board = read('../public/components/Board.js');
  const card = board.slice(board.indexOf('function Card'), board.indexOf('function dropBefore'));
  const title = card.slice(card.indexOf('<div class="card-title"'), card.indexOf('</div>', card.indexOf('<div class="card-title"')));
  assert.ok(!title.includes('ElsewhereMarks'), 'not inside .card-title');
  const top = card.slice(card.indexOf('<div class="card-top">'), card.indexOf('</div>', card.indexOf('<div class="card-top">')));
  assert.match(top, /<\$\{ElsewhereMarks\} thread=\$\{thread\} now=\$\{s\.now\} chip=\$\{false\} \/>/);
  const css = read('../public/styles.css');
  assert.match(css, /\.card-title \{[^}]*-webkit-line-clamp: 2/, 'the title is still clamped');
});

test('a phone: another Mac\'s T3 Code session settles when its sender can; greyed out with the reason otherwise; no join command', () => {
  const far = { id: 'far-1', title: 'On the other Mac', machine: { id: 'env-test-mac-b', name: 'Test Mac B', local: false } };
  const quiet = [{ id: 'env-test-mac-b', name: 'Test Mac B', local: false, settle: { ok: false, why: 'Test Mac B does not send to this board yet: Settings → Other computers' } }];
  const sends = [{ id: 'env-test-mac-b', name: 'Test Mac B', local: false, settle: { ok: true, why: null } }];
  assert.deepEqual(settleState([far], true, sends), { ok: true, why: null });
  assert.deepEqual(settleState([far], true, quiet), { ok: false, why: quiet[0].settle.why });
  // The dock and the select bar pass the computers along, and a tap on the greyed-out button says why.
  const phone = read('../public/components/Phone.js');
  const dock = phone.slice(phone.indexOf('export function PanelDock'), phone.indexOf('export function LockedPage'));
  assert.match(dock, /settleState\(\[thread\], [^)]*s\.data\?\.machines\)/);
  assert.match(dock, /a\.toast\(\{ text: settle\.why/);
  const bar = phone.slice(phone.indexOf('export function SelectBar'), phone.indexOf('export function PanelDock'));
  assert.match(bar, /settleState\(ids\.map[^;]*s\.data\?\.machines\)/);
  assert.match(bar, /aria-disabled=\$\{!none && !canAct\}/);
  assert.match(read('../public/phone.css'), /html\.is-phone \.select-btn\.is-disabled \{ opacity: 0\.45; \}/);
  // The status sheet: a computer whose Claude Code chats do not come in says so, with the phone's hint and no command.
  const status = boardStatus({
    stateOk: true, conn: 'live', lastOkAt: Date.now(), phone: true,
    data: { machines: [
      { id: 'm1', name: 'Board Mac', local: true, ok: true, claude: { ok: true, state: 'local', chats: 2 } },
      { id: 'env-test-mac-b', name: 'Test Mac B', local: false, ok: true, refreshedAt: null, claude: { ok: null, state: 'none', chats: 0 } },
    ] },
  });
  const none = status.lines.find((line) => line.id === 'claude:env-test-mac-b');
  assert.deepEqual([none.text, none.join, none.hint], ['Claude Code: not connected', false, 'do this from that Mac\'s browser (Settings → Other computers)']);
});
