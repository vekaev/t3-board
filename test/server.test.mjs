// The HTTP server end to end: a fixture database and temp homes, never ~/.t3 or ~/.t3-board.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { startServer } from '../server/server.mjs';
import { buildFixture, expected, FAKE_SECRET, hiddenIds, ids, projects, SEARCH_WORDS, TEAM_KEYS } from './fixture.mjs';
import { buildClaudeFixture, CLAUDE_FOLDERS, claudeIds, shownClaudeIds } from './claudefixture.mjs';
import { openClaudeSessions } from '../server/claudecode.mjs';
import { maskSecrets } from '../server/derive.mjs';
import { openSenders } from '../server/senders.mjs';
import { B_IP, bDetail, bRow, bSession, MAC_B, MAC_C } from './senderfixture.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_FILE = path.join(REPO, 'server', 'server.mjs');
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const THREADS_TABLE = 'orchestration_v2_projection_threads';
const WRITE = { 'x-t3-board': '1', 'content-type': 'application/json' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const enc = encodeURIComponent;

// ---------- helpers ----------

/** One raw HTTP request: the path and the Host header go out exactly as given. */
function request(base, { method = 'GET', path: target = '/', headers = {}, body, setHost = true } = {}) {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const payload = body === undefined || typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    // Node leaves the length out for a DELETE with a body; say it, as a browser does.
    const framed = payload === undefined || 'transfer-encoding' in headers ? headers : { 'content-length': Buffer.byteLength(payload), ...headers };
    const req = http.request({ hostname, port, method, path: target, headers: framed, agent: false, setHost }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const get = (base, target, headers) => request(base, { path: target, headers });
const send = (base, method, target, body, headers = {}) => request(base, { method, path: target, body, headers: { ...WRITE, ...headers } });

async function getJson(base, target) {
  const res = await get(base, target);
  assert.equal(res.status, 200, `${target} answered ${res.status}: ${res.text.slice(0, 200)}`);
  return res.json();
}

async function sendOk(base, method, target, body) {
  const res = await send(base, method, target, body);
  assert.equal(res.status, 200, `${method} ${target} answered ${res.status}: ${res.text.slice(0, 200)}`);
  return res.json();
}

/** Opens /api/events and lets a test wait for a piece of the stream. */
function openEvents(base) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/api/events`, { agent: false }, (res) => {
      let text = '';
      let cursor = 0;
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', () => {});
      resolve({
        status: res.statusCode,
        headers: res.headers,
        body: () => text,
        async waitFor(piece, ms = 3000) {
          const end = Date.now() + ms;
          while (Date.now() < end) {
            const at = text.indexOf(piece, cursor);
            if (at !== -1) {
              cursor = at + piece.length;
              return true;
            }
            await sleep(10);
          }
          return false;
        },
        close: () => req.destroy(),
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const changed = (what) => `event: changed\ndata: {"what":"${what}"}\n\n`;

function tempDir(t, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `t3-board-${name}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A fresh fixture + server for tests that change the database, the clock or the integrations. */
async function startOwn(t, name, options = {}) {
  const dir = tempDir(t, name);
  const fixture = options.fixture === false ? { t3Home: path.join(dir, 't3') } : buildFixture(path.join(dir, 't3'));
  const boardHome = path.join(dir, 'board');
  const server = await startServer({ port: 0, t3Home: fixture.t3Home, boardHome, noIntegrations: true, pollMs: 25, ...options.server });
  t.after(() => server.close());
  return { dir, fixture, boardHome, server, base: server.url };
}

/** Stands in for server/integrations.mjs. Change its data, then call emit() as the real one does. */
function fakeIntegrations({ tickets = {}, prs = {}, linearOk = true } = {}) {
  const listeners = new Set();
  const fake = {
    ticketsById: tickets,
    prs,
    linearOk,
    calls: { refresh: [], track: [] },
    teamKeys: () => [...TEAM_KEYS],
    tickets: (wanted) => new Map(wanted.filter((id) => fake.ticketsById[id]).map((id) => [id, { ...fake.ticketsById[id] }])),
    livePr: (repo, number) => fake.prs[`${repo}#${number}`],
    track: (what) => { fake.calls.track.push(what); },
    refresh: (options = {}) => {
      fake.calls.refresh.push(options);
      return Promise.resolve();
    },
    status: () => ({
      linear: { ok: fake.linearOk, refreshedAt: null, error: fake.linearOk ? null : 'linear is not logged in' },
      github: { ok: true, refreshedAt: null, error: null },
    }),
    onChange: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close: () => {},
    emit: (name) => { for (const fn of listeners) fn(name); },
  };
  return fake;
}

const linearTicket = (id, title) => ({
  id, title, url: `https://linear.app/acme/issue/${id}`, stateName: 'In Progress', stateType: 'started', assignee: 'Sam Baker', updatedAt: '2026-11-01T10:00:00.000Z',
});

const threadOf = (state, id) => state.threads.find((thread) => thread.id === id);

// ---------- the shared server ----------

let home;
let fixture;
let boardHome;
let server;
let base;
let dbHashAtStart;
let userdataAtStart;

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-server-'));
  fixture = buildFixture(path.join(home, 't3'));
  boardHome = path.join(home, 'board');
  dbHashAtStart = sha256(fixture.dbPath);
  userdataAtStart = fs.readdirSync(path.dirname(fixture.dbPath)).sort();
  server = await startServer({ port: 0, t3Home: fixture.t3Home, boardHome, noIntegrations: true, pollMs: 25 });
  base = server.url;
});

after(async () => {
  await server?.close();
  fs.rmSync(home, { recursive: true, force: true });
});

// ---------- start-up ----------

test('listens on 127.0.0.1 only, on a free port', () => {
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(server.url, `http://127.0.0.1:${server.port}`);
  assert.ok(server.port > 0);
});

test('startServer refuses to guess where the data lives', async () => {
  await assert.rejects(startServer({ port: 0, t3Home: fixture.t3Home }), /t3Home, boardHome/);
  await assert.rejects(startServer({ port: 0, boardHome }), /t3Home, boardHome/);
});

// ---------- GET /api/state ----------

test('/api/state has the contract shape and every listed thread', async () => {
  const res = await get(base, '/api/state');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^application\/json/);
  const state = res.json();
  assert.deepEqual(Object.keys(state), ['generatedAt', 'pageVersion', 't3', 'machines', 'warnings', 'integrations', 'titles', 'myTickets', 'projects', 'models', 'threads', 'board', 'viewer']);
  assert.deepEqual(state.viewer, { machineId: fixture.environmentId }, 'a caller on this Mac is on this Mac');
  assert.match(state.generatedAt, ISO);
  assert.equal(state.t3.environmentId, fixture.environmentId);
  assert.equal(state.t3.dbPath, fixture.dbPath);
  assert.equal(typeof state.t3.dataVersion, 'number');
  assert.deepEqual(state.warnings, []);
  assert.deepEqual(state.integrations.linear, { ok: false, refreshedAt: null, error: 'off' });

  assert.deepEqual(state.threads.map((thread) => thread.id).sort(), Object.values(ids).sort());
  for (const hidden of Object.values(hiddenIds)) assert.equal(threadOf(state, hidden), undefined);
  assert.deepEqual(state.projects.map((project) => project.id).sort(), ['project-bakery', 'project-garden']);
  assert.deepEqual(state.board.stages.map((stage) => stage.id), ['next', 'doing', 'waiting', 'done']);
});

test('/api/state applies the rules to every fixture thread', async () => {
  const state = await getJson(base, '/api/state');
  for (const [name, want] of Object.entries(expected)) {
    const thread = threadOf(state, ids[name]);
    const got = {
      status: thread.status, section: thread.section, lane: thread.lane,
      stuck: thread.stuck?.reason ?? null, needsMe: thread.needsMe?.reason ?? null, unread: thread.unread,
    };
    assert.deepEqual(got, want, name);
    assert.equal(thread.openUrl, `t3code://threads/${fixture.environmentId}/${enc(thread.id)}`);
    assert.deepEqual(thread.tickets, [], `${name}: no tickets while Linear is off`);
  }
});

test('/api/state lists threads by last activity, newest first', async () => {
  const state = await getJson(base, '/api/state');
  const times = state.threads.map((thread) => Date.parse(thread.lastActivityAt));
  assert.ok(times.every((time) => Number.isFinite(time)));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
});

// ---------- headers ----------

test('every answer carries the security headers and no CORS headers', async () => {
  const answers = [
    await get(base, '/api/state'),
    await get(base, '/'),
    await get(base, '/api/missing'),
    await request(base, { method: 'POST', path: '/api/folders', body: '{}' }),
    await request(base, { path: '/api/state', headers: { host: 'evil.example' } }),
  ];
  for (const res of answers) {
    const csp = res.headers['content-security-policy'];
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.match(csp, /img-src 'self' data: https:\/\/avatars\.githubusercontent\.com/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.doesNotMatch(csp, /script-src|unsafe-eval/);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    for (const name of Object.keys(res.headers)) assert.doesNotMatch(name, /^access-control-/);
  }
});

test('JSON answers are never cached', async () => {
  for (const target of ['/api/state', `/api/threads/${enc(ids.ready)}`, '/api/search?q=bread', '/api/missing']) {
    assert.equal((await get(base, target)).headers['cache-control'], 'no-store', target);
  }
  assert.equal((await send(base, 'POST', '/api/refresh')).headers['cache-control'], 'no-store');
});

// ---------- who may ask ----------

test('a request for another host name is refused (DNS rebinding)', async () => {
  const port = server.port;
  for (const host of ['evil.example', `evil.example:${port}`, '127.0.0.1', 'localhost', `127.0.0.1:${port + 1}`, `127.0.0.1.evil.example:${port}`, `[::1]:${port}`, `LOCALHOST:${port}.`]) {
    for (const target of ['/api/state', '/', '/app.js']) {
      const res = await request(base, { path: target, headers: { host } });
      assert.equal(res.status, 403, `host "${host}" on ${target}`);
      assert.doesNotMatch(res.text, /threads|<html/i);
    }
  }
  assert.equal((await request(base, { path: '/api/state', headers: { host: `localhost:${port}` } })).status, 200);
  assert.equal((await request(base, { path: '/api/state', headers: { host: `127.0.0.1:${port}` } })).status, 200);
  const noHost = await request(base, { path: '/api/state', setHost: false });
  assert.equal(noHost.status, 400, 'a request with no Host header at all');
  assert.doesNotMatch(noHost.text, /threads/);
});

test('a change without the x-t3-board header is refused and changes nothing', async () => {
  const cases = [
    ['POST', '/api/folders', { name: 'Sneaky' }],
    ['PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { hidden: true } }],
    ['POST', '/api/notes', { threadId: ids.ready, text: 'Sneaky' }],
    ['PUT', '/api/stages', { stages: [] }],
    ['DELETE', '/api/folders/f_x', undefined],
    ['POST', '/api/refresh', undefined],
  ];
  for (const [method, target, body] of cases) {
    const bare = await request(base, { method, path: target, body, headers: { 'content-type': 'application/json' } });
    assert.equal(bare.status, 403, `${method} ${target}`);
    const wrong = await request(base, { method, path: target, body, headers: { 'x-t3-board': 'yes' } });
    assert.equal(wrong.status, 403, `${method} ${target} with a wrong header value`);
  }
  const board = (await getJson(base, '/api/state')).board;
  assert.deepEqual(board.folders, []);
  assert.deepEqual(board.notes, []);
  assert.equal(board.stages.length, 4);
});

test('a change from another origin is refused, from our own origin it is accepted', async () => {
  const body = { name: 'Origin check' };
  for (const origin of ['https://evil.example', 'http://127.0.0.1:1', `http://evil.example:${server.port}`, `https://127.0.0.1:${server.port}`, 'null']) {
    const res = await send(base, 'POST', '/api/folders', body, { origin });
    assert.equal(res.status, 403, origin);
  }
  assert.deepEqual((await getJson(base, '/api/state')).board.folders, []);

  // The accepted calls use /api/refresh, which leaves the board as it is for the tests below.
  assert.equal((await send(base, 'POST', '/api/refresh', undefined, { origin: base })).status, 200);
  assert.equal((await send(base, 'POST', '/api/refresh', undefined, { origin: 'https://evil.example' })).status, 403);
  const viaLocalhost = await request(base, {
    method: 'POST', path: '/api/refresh',
    headers: { ...WRITE, host: `localhost:${server.port}`, origin: `http://localhost:${server.port}` },
  });
  assert.equal(viaLocalhost.status, 200);
  const mixed = await request(base, {
    method: 'POST', path: '/api/refresh',
    headers: { ...WRITE, host: `localhost:${server.port}`, origin: base },
  });
  assert.equal(mixed.status, 403, 'the origin must match the host that was asked');
});

test('another site cannot read the API, and a preflight gets nothing', async () => {
  for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://evil.example' }]) {
    for (const target of ['/api/state', '/api/events', `/api/threads/${enc(ids.ready)}`, '/api/search?q=bread']) {
      assert.equal((await get(base, target, headers)).status, 403, `${JSON.stringify(headers)} ${target}`);
    }
  }
  assert.equal((await get(base, '/api/state', { 'sec-fetch-site': 'same-origin', origin: base })).status, 200);
  assert.equal((await get(base, '/api/state', { 'sec-fetch-site': 'none' })).status, 200);

  const preflight = await request(base, {
    method: 'OPTIONS', path: '/api/folders',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-t3-board' },
  });
  assert.equal(preflight.status, 403);
  for (const name of Object.keys(preflight.headers)) assert.doesNotMatch(name, /^access-control-/);
});

// ---------- the page's files ----------

test('serves the page with the right content types', async () => {
  const index = await get(base, '/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-type'], /^text\/html; charset=utf-8/);
  assert.equal(index.text, fs.readFileSync(path.join(REPO, 'public', 'index.html'), 'utf8'));
  assert.equal((await get(base, '/index.html')).text, index.text);

  const types = { '/app.js': /^text\/javascript/, '/styles.css': /^text\/css/, '/vendor/htm-preact.js': /^text\/javascript/, '/components/Shell.js': /^text\/javascript/, '/manifest.webmanifest': /^application\/manifest\+json/, '/icons/icon-512.png': /^image\/png/, '/icons/apple-touch-icon.png': /^image\/png/ };
  for (const [target, type] of Object.entries(types)) {
    const res = await get(base, target);
    assert.equal(res.status, 200, target);
    assert.match(res.headers['content-type'], type, target);
    assert.equal(res.text, fs.readFileSync(path.join(REPO, 'public', target), 'utf8'), target);
  }
});

test('the page has no inline script, so the content-security-policy does not block it', async () => {
  const index = (await get(base, '/')).text;
  const scripts = index.match(/<script\b[^>]*>/g) ?? [];
  assert.ok(scripts.length >= 2);
  for (const tag of scripts) assert.match(tag, /\ssrc="\.\/[\w./-]+"/, tag);
  assert.doesNotMatch(index, /\son[a-z]+=/i);
  for (const src of index.matchAll(/<script\b[^>]*\ssrc="\.\/([\w./-]+)"/g)) {
    assert.equal((await get(base, `/${src[1]}`)).status, 200, src[1]);
  }
});

test('static files revalidate, so an edit shows on reload', async () => {
  const first = await get(base, '/styles.css');
  assert.equal(first.headers['cache-control'], 'no-cache');
  assert.ok(first.headers.etag);
  const again = await get(base, '/styles.css', { 'if-none-match': first.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.text, '');
  assert.equal((await get(base, '/styles.css', { 'if-none-match': 'W/"other"' })).status, 200);

  const head = await request(base, { method: 'HEAD', path: '/styles.css' });
  assert.equal(head.status, 200);
  assert.equal(head.text, '');
  assert.equal(head.headers['content-length'], String(Buffer.byteLength(first.text)));
});

test('an edited file is served fresh (temp public folder)', async (t) => {
  const dir = tempDir(t, 'public');
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<p>one</p>');
  const own = await startOwn(t, 'edit', { server: { publicDir } });
  const first = await get(own.base, '/');
  assert.equal(first.text, '<p>one</p>');
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<p>two, and longer</p>');
  const second = await get(own.base, '/', { 'if-none-match': first.headers.etag });
  assert.equal(second.status, 200);
  assert.equal(second.text, '<p>two, and longer</p>');
});

test('no path leads out of public/', async () => {
  const attempts = [
    '/..%2f..%2fetc/passwd',
    '/%2e%2e/',
    '/%2e%2e/%2e%2e/etc/passwd',
    '/..%2f..%2f..%2f..%2f..%2f..%2f..%2fetc%2fpasswd',
    '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    '/..%5c..%5cetc%5cpasswd',
    '/../server/server.mjs',
    '/vendor/../../server/server.mjs',
    '/vendor/..%2f..%2fserver%2fserver.mjs',
    '/.%2e/server/server.mjs',
    '/%2e%2e%2fpackage.json',
    '/..%2fpackage.json',
    '/..%2f.git%2fHEAD',
    '//etc/passwd',
    '/\\evil.example/app.js',
    '/\\..\\..\\etc\\passwd',
    '/%2fetc%2fpasswd',
    '/etc/passwd',
    '/%00',
    '/index.html%00.js',
    '/%zz',
    '/%c0%ae%c0%ae/package.json',
    '/.gitignore',
    '/vendor',
    '/vendor/',
    '/components/',
  ];
  const index = fs.readFileSync(path.join(REPO, 'public', 'index.html'), 'utf8');
  for (const target of attempts) {
    const res = await get(base, target);
    assert.ok(res.status === 404 || res.status === 400 || (res.status === 200 && res.text === index), `${target} answered ${res.status}`);
    assert.doesNotMatch(res.text, /root:|startServer|"scripts"|ref: refs/, target);
  }
  assert.equal((await get(base, '/..%2f..%2fetc/passwd')).status, 404);
  assert.equal((await get(base, '/..%2fpackage.json')).status, 404);
});

test('a link inside public/ cannot lead out of it', async (t) => {
  const dir = tempDir(t, 'links');
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(path.join(publicDir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<p>inside</p>');
  fs.writeFileSync(path.join(publicDir, 'sub', 'real.txt'), 'inside too');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside the folder');
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(publicDir, 'leak.txt'));
  fs.symlinkSync(dir, path.join(publicDir, 'up'));
  fs.symlinkSync(path.join(publicDir, 'sub', 'real.txt'), path.join(publicDir, 'alias.txt'));
  const own = await startOwn(t, 'links-server', { server: { publicDir } });

  assert.equal((await get(own.base, '/')).text, '<p>inside</p>');
  assert.equal((await get(own.base, '/alias.txt')).text, 'inside too');
  for (const target of ['/leak.txt', '/up/outside.txt', '/up/']) {
    const res = await get(own.base, target);
    assert.equal(res.status, 404, target);
    assert.doesNotMatch(res.text, /outside the folder/);
  }
});

test('files accept GET and HEAD only', async () => {
  assert.equal((await request(base, { method: 'POST', path: '/index.html' })).status, 403);
  const post = await send(base, 'POST', '/index.html', {});
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  assert.equal((await send(base, 'DELETE', '/app.js')).status, 405);
});

// ---------- 404, 405, bodies ----------

test('unknown things are 404 with an {error}', async () => {
  const targets = ['/api', '/api/', '/api/nope', '/api/state/extra', '/api/threads', '/api/threads/no-such-thread', '/api/threads/a/b', '/nope.js', '/components/nope.js'];
  for (const target of targets) {
    const res = await get(base, target);
    assert.equal(res.status, 404, target);
    assert.equal(typeof res.json().error, 'string', target);
  }
  for (const hidden of Object.values(hiddenIds)) {
    assert.equal((await get(base, `/api/threads/${enc(hidden)}`)).status, 404, `${hidden} is not a listed thread`);
  }
  assert.equal((await send(base, 'PATCH', '/api/folders/f_missing', { name: 'x' })).status, 404);
  assert.equal((await send(base, 'DELETE', '/api/folders/f_missing')).status, 404);
  assert.equal((await send(base, 'POST', '/api/folders/f_missing/restore')).status, 404);
  assert.equal((await send(base, 'PATCH', '/api/notes/n_missing', { done: true })).status, 404);
  assert.equal((await send(base, 'DELETE', '/api/notes/n_missing')).status, 404);
  assert.equal((await send(base, 'POST', '/api/nope', {})).status, 404);
  assert.equal((await get(base, '/api/threads/%zz')).status, 400);
});

test('a wrong method is 405 and names the allowed ones', async () => {
  const cases = [
    ['POST', '/api/state', 'GET'],
    ['DELETE', '/api/state', 'GET'],
    ['PUT', '/api/search', 'GET'],
    ['POST', '/api/events', 'GET'],
    ['POST', `/api/threads/${enc(ids.ready)}`, 'GET'],
    ['POST', '/api/threads/meta', 'PATCH'],
    ['PATCH', '/api/folders', 'POST'],
    ['PUT', '/api/folders/f_x', 'PATCH, DELETE'],
    ['DELETE', '/api/folders/f_x/restore', 'POST'],
    ['DELETE', '/api/notes', 'POST'],
    ['POST', '/api/notes/n_x', 'PATCH, DELETE'],
    ['POST', '/api/stages', 'PUT'],
    ['DELETE', '/api/stages', 'PUT'],
    ['PUT', '/api/refresh', 'POST'],
  ];
  for (const [method, target, allow] of cases) {
    const res = await send(base, method, target, {});
    assert.equal(res.status, 405, `${method} ${target}`);
    assert.equal(res.headers.allow, allow, `${method} ${target}`);
  }
  for (const [target, allow] of [['/api/folders', 'POST'], ['/api/threads/meta', 'PATCH'], ['/api/stages', 'PUT'], ['/api/refresh', 'POST'], ['/api/notes', 'POST']]) {
    const res = await get(base, target);
    assert.equal(res.status, 405, `GET ${target}`);
    assert.equal(res.headers.allow, allow);
  }
  assert.equal((await request(base, { method: 'HEAD', path: '/api/state' })).status, 405);
});

test('a body over 1 MB is 413, and the limit is on bytes', async () => {
  const big = JSON.stringify({ name: 'x', padding: 'p'.repeat(1024 * 1024) });
  const res = await send(base, 'POST', '/api/folders', big);
  assert.equal(res.status, 413);
  assert.match(res.json().error, /too large/);

  const chunked = await send(base, 'POST', '/api/folders', big, { 'transfer-encoding': 'chunked' });
  assert.equal(chunked.status, 413);

  const wide = JSON.stringify({ threadId: ids.ready, text: 'й'.repeat(600 * 1024) });
  assert.ok(wide.length < 1024 * 1024 && Buffer.byteLength(wide) > 1024 * 1024);
  assert.equal((await send(base, 'POST', '/api/notes', wide)).status, 413);

  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.board.folders, []);
  assert.deepEqual(state.board.notes, []);
});

test('a body just under 1 MB is read (and then judged by the store)', async () => {
  const text = 'n'.repeat(1024 * 1024 - 200);
  const res = await send(base, 'POST', '/api/notes', { threadId: ids.ready, text });
  assert.equal(res.status, 400);
  assert.match(res.json().error, /20000 characters/);
});

test('bad bodies are 400 with an {error}', async () => {
  const cases = [
    ['POST', '/api/folders', '{"name": '],
    ['POST', '/api/folders', 'name=x'],
    ['POST', '/api/folders', undefined],
    ['POST', '/api/folders', '[]'],
    ['POST', '/api/folders', '"text"'],
    ['POST', '/api/folders', {}],
    ['POST', '/api/folders', { name: '' }],
    ['POST', '/api/folders', { name: 'x'.repeat(65) }],
    ['POST', '/api/folders', { name: 'ok', parentId: 'f_missing' }],
    ['POST', '/api/folders', { name: 'ok', extra: 1 }],
    ['PATCH', '/api/threads/meta', undefined],
    ['PATCH', '/api/threads/meta', 'null'],
    ['PATCH', '/api/threads/meta', { ids: [], patch: { hidden: true } }],
    ['PATCH', '/api/threads/meta', { ids: [ids.ready], patch: {} }],
    ['PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { stage: 'no-such-stage' } }],
    ['PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { folderId: 'f_missing' } }],
    ['PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { tickets: ['not a ticket'] } }],
    ['PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { color: 'red' } }],
    ['POST', '/api/notes', { threadId: ids.ready }],
    ['POST', '/api/notes', { threadId: ids.ready, text: '   ' }],
    ['PUT', '/api/stages', undefined],
    ['PUT', '/api/stages', {}],
    ['PUT', '/api/stages', { stages: [{ name: 'Same' }, { name: 'same' }] }],
    ['PUT', '/api/stages', { stages: [{ id: 'made-up', name: 'New' }] }],
  ];
  for (const [method, target, body] of cases) {
    const res = await send(base, method, target, body);
    assert.equal(res.status, 400, `${method} ${target} ${JSON.stringify(body)?.slice(0, 60)} answered ${res.status}`);
    const error = res.json().error;
    assert.ok(typeof error === 'string' && error.length > 0);
  }
  const board = (await getJson(base, '/api/state')).board;
  assert.deepEqual([board.folders, board.notes, board.threads], [[], [], {}]);
});

// ---------- our data, through HTTP ----------

test('folders: create, nest, rename, colour, move, delete and restore', async () => {
  let board = await sendOk(base, 'POST', '/api/folders', { name: '  Harbor   pilot ' });
  const top = board.folders.find((folder) => folder.name === 'Harbor pilot');
  assert.ok(top, 'the name is trimmed and collapsed');
  assert.match(top.id, /^f_/);
  assert.deepEqual({ parentId: top.parentId, color: top.color, deletedAt: top.deletedAt }, { parentId: null, color: null, deletedAt: null });

  board = await sendOk(base, 'POST', '/api/folders', { name: 'Menus', parentId: top.id });
  const child = board.folders.find((folder) => folder.name === 'Menus');
  assert.equal(child.parentId, top.id);
  board = await sendOk(base, 'POST', '/api/folders', { name: 'Later' });
  const other = board.folders.find((folder) => folder.name === 'Later');

  board = await sendOk(base, 'PATCH', `/api/folders/${top.id}`, { name: 'Harbor launch', color: 'teal' });
  assert.deepEqual(
    (({ name, color }) => ({ name, color }))(board.folders.find((folder) => folder.id === top.id)),
    { name: 'Harbor launch', color: 'teal' },
  );
  // A tag's emoji: one emoji, the word that switches it off, or null for "guess it".
  board = await sendOk(base, 'PATCH', `/api/folders/${top.id}`, { icon: '⚓' });
  assert.equal(board.folders.find((folder) => folder.id === top.id).icon, '⚓');
  board = await sendOk(base, 'PATCH', `/api/folders/${top.id}`, { icon: 'none' });
  assert.equal(board.folders.find((folder) => folder.id === top.id).icon, 'none');
  assert.equal((await send(base, 'PATCH', `/api/folders/${top.id}`, { icon: 'anchor' })).status, 400);
  board = await sendOk(base, 'PATCH', `/api/folders/${top.id}`, { icon: null });
  assert.equal(board.folders.find((folder) => folder.id === top.id).icon, null);

  board = await sendOk(base, 'PATCH', `/api/folders/${child.id}`, { parentId: other.id });
  assert.equal(board.folders.find((folder) => folder.id === child.id).parentId, other.id);
  const loop = await send(base, 'PATCH', `/api/folders/${other.id}`, { parentId: child.id });
  assert.equal(loop.status, 400, 'a folder cannot move into its own subfolder');

  board = await sendOk(base, 'DELETE', `/api/folders/${other.id}`);
  assert.match(board.folders.find((folder) => folder.id === other.id).deletedAt, ISO);
  assert.equal(board.folders.length, 3, 'nothing is hard-deleted');
  assert.equal((await send(base, 'PATCH', `/api/folders/${other.id}`, { name: 'x' })).status, 400, 'a deleted folder cannot be changed');

  board = await sendOk(base, 'POST', `/api/folders/${other.id}/restore`);
  assert.equal(board.folders.find((folder) => folder.id === other.id).deletedAt, null);

  assert.deepEqual((await getJson(base, '/api/state')).board, board);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(boardHome, 'board.json'), 'utf8')).folders, board.folders);
});

test('threads: one call moves several, null clears, fractions are kept', async () => {
  const folder = (await getJson(base, '/api/state')).board.folders.find((item) => item.name === 'Harbor launch');
  let board = await sendOk(base, 'PATCH', '/api/threads/meta', {
    ids: [ids.ready, ids.pinned],
    patch: { folderId: folder.id, stage: 'doing', stageOrder: 1.5, nextAction: '  ask Dan\nabout the menu ', hidden: true, tickets: ['SHOP-9'] },
  });
  for (const id of [ids.ready, ids.pinned]) {
    const { folderId, stage, stageOrder, nextAction, hidden, tickets, updatedAt } = board.threads[id];
    assert.match(updatedAt, ISO);
    assert.deepEqual({ folderId, stage, stageOrder, nextAction, hidden, tickets }, {
      folderId: folder.id, stage: 'doing', stageOrder: 1.5, nextAction: 'ask Dan about the menu', hidden: true, tickets: ['SHOP-9'],
    });
  }

  board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.pinned], patch: { folderId: null, stage: null, stageOrder: null, nextAction: null, hidden: null, tickets: null } });
  const cleared = board.threads[ids.pinned];
  assert.ok(cleared === undefined || (cleared.folderId === null && cleared.stage === null && cleared.nextAction === null && cleared.hidden === false && cleared.tickets.length === 0), 'every field is cleared');
  assert.equal(board.threads[ids.ready].stage, 'doing');

  board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { hidden: false, stageOrder: -29412345.25 } });
  assert.equal(board.threads[ids.ready].stageOrder, -29412345.25);
  assert.deepEqual((await getJson(base, '/api/state')).board.threads, board.threads);
});

test('a ticket attached by hand shows on the thread while Linear is off', async () => {
  const state = await getJson(base, '/api/state');
  assert.deepEqual(threadOf(state, ids.ready).tickets, [
    { id: 'SHOP-9', source: 'manual', title: null, url: null, stateName: null, stateType: null, assignee: null },
  ]);
  assert.deepEqual(threadOf(state, ids.pinned).tickets, []);
});

test('notes: add, edit, tick and delete', async () => {
  let board = await sendOk(base, 'POST', '/api/notes', { threadId: ids.ready, text: 'Ask about **prices**\n- and photos' });
  const note = board.notes.at(-1);
  assert.match(note.id, /^n_/);
  assert.deepEqual({ ...note, id: null, createdAt: null, updatedAt: null }, {
    id: null, threadId: ids.ready, text: 'Ask about **prices**\n- and photos', done: false, createdAt: null, updatedAt: null, deletedAt: null,
  });
  board = await sendOk(base, 'POST', '/api/notes', { threadId: ids.ready, text: 'Second note' });
  const second = board.notes.at(-1);

  board = await sendOk(base, 'PATCH', `/api/notes/${note.id}`, { text: 'Prices are settled', done: true });
  assert.deepEqual((({ text, done }) => ({ text, done }))(board.notes.find((item) => item.id === note.id)), { text: 'Prices are settled', done: true });

  board = await sendOk(base, 'DELETE', `/api/notes/${second.id}`);
  const gone = board.notes.find((item) => item.id === second.id);
  assert.match(gone.deletedAt, ISO);
  assert.equal(gone.text, '', 'the text of a deleted note does not leave the server');
  assert.equal((await send(base, 'PATCH', `/api/notes/${second.id}`, { done: true })).status, 400);

  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.board.notes, board.notes);
  assert.doesNotMatch(JSON.stringify(state), /Second note/);
});

test('stages: rename, add, reorder and remove (cards go back to the inbox)', async () => {
  let board = await sendOk(base, 'PUT', '/api/stages', {
    stages: [{ id: 'waiting', name: 'Blocked' }, { id: 'next', name: 'Next' }, { name: 'Someday' }, { id: 'done', name: 'Done' }],
  });
  assert.deepEqual(board.stages.map((stage) => stage.name), ['Blocked', 'Next', 'Someday', 'Done']);
  assert.deepEqual(board.stages.map((stage) => stage.id).filter((id) => ['waiting', 'next', 'done'].includes(id)), ['waiting', 'next', 'done']);
  assert.ok(!board.stages.some((stage) => stage.id === 'doing'));
  assert.equal(board.threads[ids.ready].stage, null, 'the card of the removed stage is back in the inbox');
  assert.equal(board.threads[ids.ready].stageOrder, null);

  const added = board.stages.find((stage) => stage.name === 'Someday');
  board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { stage: added.id, stageOrder: 0.5 } });
  assert.equal(board.threads[ids.ready].stage, added.id);
  assert.deepEqual((await getJson(base, '/api/state')).board.stages, board.stages);
});

test('our data is still there after a restart on the same home', async (t) => {
  const boardBefore = (await getJson(base, '/api/state')).board;
  const again = await startServer({ port: 0, t3Home: fixture.t3Home, boardHome, noIntegrations: true, pollMs: 25 });
  t.after(() => again.close());
  assert.deepEqual((await getJson(again.url, '/api/state')).board, boardBefore);
});

// ---------- GET /api/threads/:id ----------

test('thread detail: the thread, its question, its timeline and its numbers', async () => {
  const detail = await getJson(base, `/api/threads/${enc(ids.input)}`);
  assert.deepEqual(Object.keys(detail), ['thread', 'pendingQuestions', 'timeline', 'runs', 'tokens', 'subagents', 'lastWords']);
  assert.deepEqual(detail.thread, threadOf(await getJson(base, '/api/state'), ids.input));
  assert.deepEqual(detail.pendingQuestions.map((item) => item.question), ['Which layout should the cake page use?', 'Show prices on the cards?']);
  assert.deepEqual(detail.pendingQuestions[0].options[0], { label: 'Grid', description: 'Three cakes per row' });
  assert.match(detail.pendingQuestions[0].askedAt, ISO);
  assert.equal(detail.thread.needsMe.question, 'Which layout should the cake page use?');

  const ready = await getJson(base, `/api/threads/${enc(ids.ready)}`);
  assert.deepEqual(ready.tokens, { input: 200000, output: 4500 });
  assert.equal(ready.runs.count, 1);
  assert.deepEqual(ready.timeline.map((item) => item.kind), ['user', 'assistant']);

  const waiting = await getJson(base, `/api/threads/${enc(ids.waiting)}`);
  assert.equal(waiting.subagents.length, 2);
  assert.deepEqual(Object.keys(waiting.subagents[0]).sort(), ['done', 'progress', 'status', 'title', 'total']);
});

test('thread detail: the timeline pages back with ?before=', async () => {
  const target = `/api/threads/${enc(ids.long)}`;
  const newest = await getJson(base, target);
  assert.ok(newest.timeline.length > 0 && newest.timeline.length <= 60);
  const ordinals = newest.timeline.map((item) => item.ordinal);
  assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b), 'oldest first');
  for (const item of newest.timeline) {
    assert.ok(['user', 'assistant', 'tools', 'notice', 'error', 'question'].includes(item.kind));
    assert.ok(item.text.length <= 1200);
    if (item.kind === 'tools') assert.ok(Object.values(item.tools).every((count) => count > 0));
  }
  assert.ok(newest.timeline.some((item) => item.kind === 'tools' && item.tools.Bash >= 2));
  assert.doesNotMatch(JSON.stringify(newest), /Private reasoning|xxxxxxxxxx/);

  const older = await getJson(base, `${target}?before=${ordinals[0]}`);
  assert.ok(older.timeline.length > 0);
  assert.ok(older.timeline.every((item) => item.ordinal < ordinals[0]));
  const oldest = await getJson(base, `${target}?before=${older.timeline[0].ordinal}`);
  assert.ok(oldest.timeline.every((item) => item.ordinal < older.timeline[0].ordinal));
  assert.deepEqual((await getJson(base, `${target}?before=not-a-number`)).timeline, newest.timeline);
  assert.deepEqual((await getJson(base, `${target}?before=1`)).timeline, []);
});

// ---------- GET /api/search ----------

test('search: titles first, then messages of listed threads only', async () => {
  const titleHits = await getJson(base, '/api/search?q=BREAD%20catalogue');
  assert.deepEqual(
    (({ threadId, title, role, snippet }) => ({ threadId, title, role, snippet }))(titleHits[0]),
    { threadId: ids.long, title: 'Rewrite the bread catalogue', role: 'title', snippet: 'Rewrite the bread catalogue' },
  );
  assert.ok(titleHits.findIndex((hit) => hit.role !== 'title') >= 1, 'message hits come after the title hits');

  const hits = await getJson(base, `/api/search?q=${enc(SEARCH_WORDS.latin)}`);
  assert.ok(hits.length >= 2);
  for (const hit of hits) {
    assert.deepEqual(Object.keys(hit).sort(), ['at', 'role', 'snippet', 'threadId', 'title']);
    assert.ok(['title', 'user', 'assistant'].includes(hit.role));
    assert.ok(hit.snippet.length <= 160);
    assert.ok(Object.values(ids).includes(hit.threadId));
  }
  assert.ok(hits.some((hit) => hit.threadId === ids.ready && hit.role === 'assistant'));

  const deep = await getJson(base, `/api/search?q=${enc(SEARCH_WORDS.deepCyrillic)}`);
  assert.equal(deep[0].threadId, ids.long);
  assert.match(deep[0].snippet, new RegExp(SEARCH_WORDS.deepCyrillic));
  assert.ok((await getJson(base, `/api/search?q=${enc(SEARCH_WORDS.cyrillic)}`)).length >= 1);

  for (const q of [SEARCH_WORDS.inSubagentOnly, SEARCH_WORDS.inDeletedOnly, 'icing', 'Archived scone', '', '   ', 'zzzzqqqq', '"', '*', 'NEAR(a b)']) {
    assert.deepEqual(await getJson(base, `/api/search?q=${enc(q)}`), [], `"${q}"`);
  }
  assert.deepEqual(await getJson(base, '/api/search'), []);
  assert.ok((await getJson(base, '/api/search?q=the')).length <= 40);
  assert.ok((await getJson(base, `/api/search?q=${'a'.repeat(5000)}`)).length === 0);
  assert.deepEqual((await getJson(base, '/api/state')).warnings, [], 'odd queries leave no warning behind');
});

// ---------- masking ----------

test('the fake secret never leaves the server', async () => {
  const inDatabase = new DatabaseSync(fixture.dbPath, { readOnly: true });
  const stored = inDatabase.prepare('SELECT count(*) AS n FROM orchestration_v2_projection_messages WHERE instr(payload_json, ?) > 0').get(FAKE_SECRET).n;
  inDatabase.close();
  assert.ok(stored > 0, 'the fixture really holds the secret');

  const half = FAKE_SECRET.slice(0, 18);
  const targets = [
    '/api/state',
    `/api/threads/${enc(ids.ready)}`,
    `/api/threads/${enc(ids.ready)}?before=99999999999`,
    '/api/search?q=staging',
    '/api/search?q=staging%20key',
    '/api/search?q=opening%20hours',
    `/api/search?q=${enc(FAKE_SECRET)}`,
    `/api/search?q=${enc(half)}`,
    `/api/search?q=${enc(FAKE_SECRET.slice(-12))}`,
  ];
  for (const target of targets) {
    const res = await get(base, target);
    assert.equal(res.status, 200, target);
    assert.ok(!res.text.includes(FAKE_SECRET), `${target} leaks the secret`);
    assert.ok(!res.text.includes(half), `${target} leaks half of the secret`);
    assert.ok(!res.text.includes(FAKE_SECRET.slice(-12)), `${target} leaks the end of the secret`);
  }
  const state = await getJson(base, '/api/state');
  assert.match(threadOf(state, ids.ready).lastUserText, /staging key •••• to update/);
  const detail = await getJson(base, `/api/threads/${enc(ids.ready)}`);
  assert.match(detail.timeline[0].text, /staging key •••• to update/);
  const found = await getJson(base, '/api/search?q=staging%20key');
  assert.ok(found.some((hit) => /staging key •••• to update/.test(hit.snippet)));
});

// ---------- live updates ----------

test('events: "changed" arrives after a change to our store', async (t) => {
  const events = await openEvents(base);
  t.after(() => events.close());
  assert.equal(events.status, 200);
  assert.match(events.headers['content-type'], /^text\/event-stream/);
  assert.equal(events.headers['cache-control'], 'no-store');
  assert.ok(await events.waitFor(': connected\n\n'), 'the stream opens with a comment');

  await sendOk(base, 'POST', '/api/notes', { threadId: ids.idle, text: 'Seen through the event stream' });
  assert.ok(await events.waitFor(changed('board')), `got: ${JSON.stringify(events.body())}`);

  await sendOk(base, 'POST', '/api/refresh');
  await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.idle], patch: { nextAction: 'water the plants' } });
  assert.ok(await events.waitFor(changed('board')));
});

test('events: a change that changes nothing sends nothing', async (t) => {
  const events = await openEvents(base);
  t.after(() => events.close());
  await events.waitFor(': connected\n\n');
  await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.idle], patch: { nextAction: 'water the plants' } });
  await sleep(150);
  assert.doesNotMatch(events.body(), /event: changed/);
});

test('events: "changed" arrives after T3 writes, and the state follows', async (t) => {
  const own = await startOwn(t, 'live');
  const before = await getJson(own.base, '/api/state');
  assert.equal(threadOf(before, ids.idle).title, threadOf(await getJson(base, '/api/state'), ids.idle).title);
  const events = await openEvents(own.base);
  t.after(() => events.close());
  await events.waitFor(': connected\n\n');
  await sleep(100);
  assert.doesNotMatch(events.body(), /event: changed/, 'quiet while nothing changes');

  const writer = new DatabaseSync(own.fixture.dbPath);
  writer.prepare(`UPDATE ${THREADS_TABLE} SET title = ? WHERE thread_id = ?`).run('Renamed by a second connection', ids.idle);
  writer.close();

  assert.ok(await events.waitFor(changed('t3')), `got: ${JSON.stringify(events.body())}`);
  const state = await getJson(own.base, '/api/state');
  assert.equal(threadOf(state, ids.idle).title, 'Renamed by a second connection');
  assert.ok(state.t3.dataVersion !== before.t3.dataVersion);
  assert.equal((await getJson(own.base, `/api/threads/${enc(ids.idle)}`)).thread.title, 'Renamed by a second connection');
  assert.equal((await getJson(own.base, '/api/search?q=second%20connection'))[0].threadId, ids.idle);
});

test('events: a closed page is forgotten, and too many pages are turned away', async (t) => {
  const own = await startOwn(t, 'clients');
  const open = [];
  t.after(() => open.forEach((events) => events.close()));
  for (let index = 0; index < 32; index += 1) open.push(await openEvents(own.base));
  assert.ok(open.every((events) => events.status === 200));

  const extra = await get(own.base, '/api/events');
  assert.equal(extra.status, 503);
  assert.match(extra.json().error, /too many/);

  for (const events of open.splice(0, 16)) events.close();
  await sleep(100);
  await sendOk(own.base, 'POST', '/api/folders', { name: 'After some pages closed' });
  assert.ok(await open[0].waitFor(changed('board')), 'the pages still open keep getting events');
  const next = await openEvents(own.base);
  open.push(next);
  assert.equal(next.status, 200, 'a freed place can be taken again');
});

// ---------- time ----------

test('durations move with the clock, even when T3 writes nothing', async (t) => {
  let ahead = 0;
  const own = await startOwn(t, 'clock', { server: { clock: () => Date.now() + ahead } });
  const first = await getJson(own.base, '/api/state');
  assert.equal(threadOf(first, ids.queuedOld).stuck.reason, 'queued for 3h');
  assert.equal(threadOf(first, ids.snoozed).section, 'snoozed');

  ahead = 2 * 60 * 60 * 1000;
  const later = await getJson(own.base, '/api/state');
  assert.equal(threadOf(later, ids.queuedOld).stuck.reason, 'queued for 5h');
  assert.equal(later.t3.dataVersion, first.t3.dataVersion);

  ahead = 8 * 24 * 60 * 60 * 1000;
  assert.equal(threadOf(await getJson(own.base, '/api/state'), ids.snoozed).section, 'active', 'the snooze has ended');
});

// ---------- Linear and GitHub (a stand-in, no network) ----------

test('tickets come from PRs, the title, messages and the board, and are confirmed with Linear', async (t) => {
  const fake = fakeIntegrations({
    tickets: {
      'SHOP-42': linearTicket('SHOP-42', 'Tidy the cart'),
      'SHOP-43': linearTicket('SHOP-43', 'Footer links'),
      'GARDEN-7': linearTicket('GARDEN-7', 'Cart cleanup'),
      'SHOP-50': linearTicket('SHOP-50', 'Checkout copy'),
      'SHOP-77': linearTicket('SHOP-99', 'Moved to another number'),
    },
  });
  const own = await startOwn(t, 'tickets', { server: { integrations: fake } });
  await sendOk(own.base, 'PATCH', '/api/threads/meta', { ids: [ids.manyPrs], patch: { tickets: ['SHOP-50', 'SHOP-77', 'SHOP-404'] } });

  let state = await getJson(own.base, '/api/state');
  assert.deepEqual(state.integrations.linear, { ok: true, refreshedAt: null, error: null });
  const tickets = threadOf(state, ids.manyPrs).tickets;
  assert.deepEqual(tickets.map((ticket) => [ticket.id, ticket.source]), [
    ['SHOP-42', 'pr'], ['SHOP-43', 'pr'], ['GARDEN-7', 'title'], ['SHOP-50', 'mention'], ['SHOP-99', 'manual'],
  ], 'SHOP-51 and SHOP-404 are unknown to Linear and dropped; SHOP-77 shows under its new id');
  assert.deepEqual(tickets[0], {
    id: 'SHOP-42', source: 'pr', title: 'Tidy the cart', url: 'https://linear.app/acme/issue/SHOP-42',
    stateName: 'In Progress', stateType: 'started', assignee: 'Sam Baker',
  });
  assert.deepEqual(threadOf(state, ids.ready).tickets, []);

  const tracked = fake.calls.track.at(-1);
  assert.deepEqual([...tracked.ticketIds].sort(), ['GARDEN-7', 'SHOP-404', 'SHOP-42', 'SHOP-43', 'SHOP-50', 'SHOP-51', 'SHOP-77']);
  assert.ok(tracked.prs.some((pr) => pr.repo === 'acme/bakery-site' && pr.number === 11 && pr.state === 'open' && pr.host === 'github.com'));
  assert.ok(!tracked.prs.some((pr) => pr.number === 16), 'a dismissed PR link is not tracked');

  // Linear stops answering: nothing can be confirmed, so every id is kept, bare when not cached.
  fake.linearOk = false;
  fake.emit('linear');
  state = await getJson(own.base, '/api/state');
  assert.deepEqual(threadOf(state, ids.manyPrs).tickets.map((ticket) => [ticket.id, ticket.source, ticket.title]), [
    ['SHOP-42', 'pr', 'Tidy the cart'], ['SHOP-43', 'pr', 'Footer links'], ['GARDEN-7', 'title', 'Cart cleanup'],
    ['SHOP-50', 'mention', 'Checkout copy'], ['SHOP-51', 'mention', null], ['SHOP-99', 'manual', 'Moved to another number'], ['SHOP-404', 'manual', null],
  ]);
});

test('ticket mentions are re-read only for threads whose last activity moved', async (t) => {
  const fake = fakeIntegrations({ tickets: { 'SHOP-50': linearTicket('SHOP-50', 'Checkout copy'), 'SHOP-88': linearTicket('SHOP-88', 'New ticket') } });
  const own = await startOwn(t, 'mentions', { server: { integrations: fake } });
  const mentioned = async (id) => threadOf(await getJson(own.base, '/api/state'), id).tickets.map((ticket) => ticket.id);
  assert.deepEqual(await mentioned(ids.idle), []);
  assert.ok((await mentioned(ids.manyPrs)).includes('SHOP-50'));

  const events = await openEvents(own.base);
  t.after(() => events.close());
  await events.waitFor(': connected\n\n');
  const writer = new DatabaseSync(own.fixture.dbPath);
  const insert = writer.prepare(`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES (?, ?, NULL, ?, 0, ?, ?, ?)`);
  const at = new Date().toISOString();
  // A new user message moves the idle thread's last activity; the assistant message on the other thread does not.
  insert.run('message-new-1', ids.idle, 'user', at, at, JSON.stringify({ text: 'Please look at SHOP-88 first.', createdBy: 'user' }));
  insert.run('message-new-2', ids.pinned, 'assistant', at, at, JSON.stringify({ text: 'This is about SHOP-88 as well.', createdBy: 'agent' }));
  writer.close();
  assert.ok(await events.waitFor(changed('t3')));

  assert.deepEqual(await mentioned(ids.idle), ['SHOP-88']);
  assert.deepEqual(await mentioned(ids.pinned), [], 'no re-read: this thread shows no new activity yet');
  assert.ok((await mentioned(ids.manyPrs)).includes('SHOP-50'), 'cached mentions are kept');
});

test('live pull request data replaces an older snapshot, and the lane follows', async (t) => {
  const fake = fakeIntegrations();
  const own = await startOwn(t, 'prs', { server: { integrations: fake } });
  const events = await openEvents(own.base);
  t.after(() => events.close());
  await events.waitFor(': connected\n\n');

  let thread = threadOf(await getJson(own.base, '/api/state'), ids.draftPr);
  assert.deepEqual([thread.lane, thread.prRollup, thread.prs[0].live], ['review', { open: 1, merged: 0, closed: 0, tone: 'draft' }, false]);

  fake.prs['acme/bakery-site#41'] = {
    state: 'merged', isDraft: false, review: 'approved', mergeable: null, checks: 'passing',
    title: 'Gift voucher page (final)', headBranch: 'sam/voucher', fetchedAt: new Date().toISOString(),
  };
  fake.emit('github');
  assert.ok(await events.waitFor(changed('integrations')));

  thread = threadOf(await getJson(own.base, '/api/state'), ids.draftPr);
  assert.equal(thread.lane, 'idle', 'no open PR is left, so the card leaves In review');
  assert.deepEqual(thread.prRollup, { open: 0, merged: 1, closed: 0, tone: 'merged' });
  assert.deepEqual(
    (({ state, isDraft, review, checks, title, headBranch, live, url, number }) => ({ state, isDraft, review, checks, title, headBranch, live, url, number }))(thread.prs[0]),
    { state: 'merged', isDraft: false, review: 'approved', checks: 'passing', title: 'Gift voucher page (final)', headBranch: 'sam/voucher', live: true,
      url: 'https://github.com/acme/bakery-site/pull/41', number: 41 },
  );

  // Data older than what T3 already holds is ignored.
  fake.prs['acme/bakery-site#21'] = { state: 'closed', isDraft: false, review: null, mergeable: null, checks: null, title: 'Stale', headBranch: 'x', fetchedAt: '2026-01-01T00:00:00.000Z' };
  fake.emit('github');
  const unread = threadOf(await getJson(own.base, '/api/state'), ids.unread);
  assert.deepEqual([unread.prs[0].state, unread.prs[0].live, unread.lane], ['open', false, 'review']);
});

test('POST /api/refresh forces a refresh without waiting for it, and answers with the board', async (t) => {
  const fake = fakeIntegrations();
  let finish;
  fake.refresh = (options = {}) => {
    fake.calls.refresh.push(options);
    return new Promise((resolve) => { finish = resolve; });
  };
  const own = await startOwn(t, 'refresh', { server: { integrations: fake } });
  const res = await send(own.base, 'POST', '/api/refresh');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json()), ['version', 'folders', 'stages', 'threads', 'notes', 'stack', 'prompts', 'autoTitle', 'claudeSettle']);
  assert.deepEqual(fake.calls.refresh, [{ force: true }]);
  finish();
});

// ---------- when things go wrong ----------

test('a missing database is a warning, not a crash', async (t) => {
  const own = await startOwn(t, 'no-db', { fixture: false });
  const state = await getJson(own.base, '/api/state');
  assert.deepEqual(state.threads, []);
  assert.deepEqual(state.projects, []);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /database not found/);
  assert.equal(state.board.version, 1);
  assert.equal((await get(own.base, `/api/threads/${enc(ids.ready)}`)).status, 404);
  assert.deepEqual(await getJson(own.base, '/api/search?q=bread'), []);
  assert.equal((await sendOk(own.base, 'POST', '/api/folders', { name: 'Still works' })).folders.length, 1);
  assert.ok(!fs.existsSync(path.join(own.fixture.t3Home, 'userdata')), 'nothing is created under the T3 home');
});

test('a changed T3 schema is a warning, and what can be read still shows', async (t) => {
  const dir = tempDir(t, 'drift');
  const drifted = buildFixture(path.join(dir, 't3'));
  const writer = new DatabaseSync(drifted.dbPath);
  writer.exec('DROP TABLE orchestration_v2_projection_subagents');
  writer.exec('ALTER TABLE orchestration_v2_projection_runs RENAME COLUMN requested_at TO asked_at');
  writer.close();
  const own = await startServer({ port: 0, t3Home: drifted.t3Home, boardHome: path.join(dir, 'board'), noIntegrations: true, pollMs: 25 });
  t.after(() => own.close());

  const state = await getJson(own.url, '/api/state');
  assert.equal(state.threads.length, Object.keys(ids).length);
  assert.ok(state.warnings.length >= 2);
  assert.ok(state.warnings.every((warning) => /could not be read/.test(warning)));
  assert.equal(threadOf(state, ids.ready).status, 'idle', 'without runs every thread reads as idle');
  assert.equal((await get(own.url, `/api/threads/${enc(ids.ready)}`)).status, 200);
});

test('an error inside a handler is a 500 with an {error}, and the server keeps serving', async (t) => {
  const fake = fakeIntegrations();
  let broken = true;
  const status = fake.status;
  fake.status = () => {
    if (broken) throw new Error('boom\nwith a second line');
    return status();
  };
  const lines = [];
  t.mock.method(console, 'error', (line) => lines.push(line));
  const own = await startOwn(t, 'boom', { server: { integrations: fake } });

  const res = await get(own.base, '/api/state');
  assert.equal(res.status, 500);
  assert.deepEqual(res.json(), { error: 'boom with a second line' });
  assert.equal(res.headers['cache-control'], 'no-store');
  const logged = lines.filter((line) => line.includes('GET /api/state failed'));
  assert.ok(logged.length >= 1 && logged.every((line) => !line.includes('\n')), 'one line on stderr');

  assert.equal((await get(own.base, '/')).status, 200);
  broken = false;
  assert.equal((await get(own.base, '/api/state')).status, 200);
});

// ---------- as a program ----------

function runServer(t, env) {
  const child = spawn(process.execPath, [SERVER_FILE], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const output = { out: '', err: '' };
  child.stdout.on('data', (chunk) => { output.out += chunk; });
  child.stderr.on('data', (chunk) => { output.err += chunk; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, output, exited };
}

async function listeningUrl(output, exited) {
  const done = exited.then(() => 'exited');
  for (let tries = 0; tries < 500; tries += 1) {
    const found = /^t3-board listening on (http:\/\/127\.0\.0\.1:\d+)$/m.exec(output.out);
    if (found) return found[1];
    if ((await Promise.race([done, sleep(20)])) === 'exited') break;
  }
  return assert.fail(`the server did not start: ${output.err}`);
}

test('run directly: prints its URL, serves, and stops cleanly on SIGTERM', async (t) => {
  const dir = tempDir(t, 'program');
  const own = buildFixture(path.join(dir, 't3'));
  const env = { PORT: '0', T3_HOME: own.t3Home, T3_BOARD_HOME: path.join(dir, 'board'), T3_BOARD_NO_INTEGRATIONS: '1', HOME: dir };
  const { child, output, exited } = runServer(t, env);
  const url = await listeningUrl(output, exited);
  assert.equal(output.out.trim().split('\n').length, 1, 'one line on stdout');

  // Run directly, the server is locked: /api/ needs the key cookie (from board/local-key).
  assert.equal((await request(url, { path: '/api/state' })).status, 401);
  const key = fs.readFileSync(path.join(dir, 'board', 'local-key'), 'utf8').trim();
  const res = await request(url, { path: '/api/state', headers: { cookie: `t3board_key=${key}` } });
  const state = res.json();
  assert.equal(state.threads.length, Object.keys(ids).length);
  assert.equal(state.integrations.linear.error, 'off');
  assert.ok(fs.existsSync(path.join(dir, 'board', 'board.json')));
  assert.ok(!fs.existsSync(path.join(dir, '.t3-board')), 'T3_BOARD_HOME is used, not the home folder');

  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, signal: null });
  assert.equal(output.err, '');
  await assert.rejects(get(url, '/api/state'));
});

test('run directly: a taken port or a bad PORT is one clear line and exit code 1', async (t) => {
  const dir = tempDir(t, 'taken');
  const env = { T3_HOME: path.join(dir, 't3'), T3_BOARD_HOME: path.join(dir, 'board'), T3_BOARD_NO_INTEGRATIONS: '1', HOME: dir };
  const taken = runServer(t, { ...env, PORT: String(server.port) });
  assert.deepEqual(await taken.exited, { code: 1, signal: null });
  assert.match(taken.output.err, /^\[t3-board\] could not start: that port is already in use/);
  assert.equal(taken.output.err.trim().split('\n').length, 1);

  const bad = runServer(t, { ...env, PORT: 'abc' });
  assert.deepEqual(await bad.exited, { code: 1, signal: null });
  assert.match(bad.output.err, /PORT must be a number/);
});

// ---------- read-only (keep this test last) ----------

test('the fixture database is byte-identical after everything above', async () => {
  const state = await getJson(base, '/api/state');
  assert.equal(state.threads.length, Object.keys(ids).length);
  assert.equal(sha256(fixture.dbPath), dbHashAtStart, 'while the server holds it open');
  await server.close();
  assert.equal(sha256(fixture.dbPath), dbHashAtStart, 'after the server closed it');
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.dbPath)).sort(), userdataAtStart, 'no file was added next to it');
  await assert.rejects(get(base, '/api/state'), 'the server is closed');
});

// ---------- settle and unsettle (asks T3 Code; here a stand-in answers) ----------

function fakeActions({ ok = true, refuse = [] } = {}) {
  const fake = {
    calls: [],
    status: () => (ok ? { ok: true, error: null } : { ok: false, error: 'T3 Code is not running' }),
    organize: async (threadIds, action) => {
      fake.calls.push({ ids: threadIds, action });
      if (!['settle', 'unsettle'].includes(action)) throw Object.assign(new Error('action must be settle or unsettle'), { status: 400 });
      if (!ok) throw Object.assign(new Error('T3 Code is not running'), { status: 503 });
      return { action, done: threadIds.filter((id) => !refuse.includes(id)), failed: threadIds.filter((id) => refuse.includes(id)) };
    },
  };
  return fake;
}

test('organize passes listed sessions to T3 and reports what was done', async (t) => {
  const actions = fakeActions({ refuse: [ids.idle] });
  const { base } = await startOwn(t, 'organize', { server: { actions } });
  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.t3.actions, { ok: true, error: null });
  const result = await sendOk(base, 'POST', '/api/threads/organize', { ids: [ids.ready, ids.idle], action: 'settle' });
  assert.deepEqual(result, { action: 'settle', done: [ids.ready], failed: [ids.idle] });
  assert.deepEqual(actions.calls, [{ ids: [ids.ready, ids.idle], action: 'settle' }]);
});

test('organize refuses unlisted sessions, bad actions and callers without the header', async (t) => {
  const actions = fakeActions();
  const { base } = await startOwn(t, 'organize-bad', { server: { actions } });
  for (const bad of [[hiddenIds.subagentDone], ['no-such-thread'], [], 'x', [7]]) {
    const res = await send(base, 'POST', '/api/threads/organize', { ids: bad, action: 'settle' });
    assert.ok(res.status === 400, `ids ${JSON.stringify(bad)} answered ${res.status}`);
  }
  assert.equal((await send(base, 'POST', '/api/threads/organize', { ids: [ids.ready], action: 'archive' })).status, 400);
  assert.equal((await send(base, 'POST', '/api/threads/organize', 'not json')).status, 400);
  const noHeader = await request(base, { method: 'POST', path: '/api/threads/organize', body: { ids: [ids.ready], action: 'settle' }, headers: { 'content-type': 'application/json' } });
  assert.equal(noHeader.status, 403);
  const foreign = await send(base, 'POST', '/api/threads/organize', { ids: [ids.ready], action: 'settle' }, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  assert.equal((await get(base, '/api/threads/organize')).status, 405);
  assert.deepEqual(actions.calls.map((call) => call.action), ['archive'], 'only the bad action reached the stand-in, which refused it');
});

test('without T3 Code the page is told, and organize answers 503', async (t) => {
  // The fixture has no t3 command, so the real module reports itself unavailable and never runs anything.
  const { base } = await startOwn(t, 'organize-off');
  const state = await getJson(base, '/api/state');
  assert.equal(state.t3.actions.ok, false);
  const res = await send(base, 'POST', '/api/threads/organize', { ids: [ids.ready], action: 'settle' });
  assert.equal(res.status, 503);
});

test('priority goes through the thread patch and comes back in the board', async (t) => {
  const { base } = await startOwn(t, 'remind');
  const board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { importance: 3, urgent: true, dueAt: '2031-02-03T18:00:00.000Z' } });
  const entry = board.threads[ids.ready];
  assert.deepEqual([entry.importance, entry.urgent, entry.dueAt], [3, true, '2031-02-03T18:00:00.000Z']);
  assert.equal((await send(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { importance: 5 } })).status, 400);
  assert.equal((await send(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { dueAt: 'soon' } })).status, 400);
  const cleared = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { importance: null, urgent: null, dueAt: null } });
  assert.equal(cleared.threads[ids.ready], undefined);
});

test('remindAt goes through the thread patch and comes back in the board', async (t) => {
  const { base } = await startOwn(t, 'remind');
  const board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { remindAt: '2031-02-03T09:00:00.000Z' } });
  assert.equal(board.threads[ids.ready].remindAt, '2031-02-03T09:00:00.000Z');
  assert.equal((await send(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { remindAt: 'soon' } })).status, 400);
  const state = await getJson(base, '/api/state');
  assert.equal(state.board.threads[ids.ready].remindAt, '2031-02-03T09:00:00.000Z');
  const cleared = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { remindAt: null } });
  assert.equal(cleared.threads[ids.ready], undefined);
});

// ---------- remote mode: the owner's Tailscale login only ----------

const REMOTE = { host: 'board-mac.example-tailnet.ts.net', ownerLogin: 'owner@example.test' };
const viaProxy = (login = REMOTE.ownerLogin, extra = {}) => ({ host: REMOTE.host, 'x-forwarded-for': '100.64.0.7', 'tailscale-user-login': login, ...extra });

/** A request with full control of the header lines, doubled ones included. */
function rawRequest(base, lines, body = '') {
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(base);
    const socket = net.connect(Number(port), hostname, () => socket.end(`${lines.join('\r\n')}\r\nconnection: close\r\n\r\n${body}`));
    let text = '';
    socket.on('data', (chunk) => { text += chunk; });
    socket.on('end', () => resolve(Number(text.split(' ')[1])));
    socket.on('error', reject);
  });
}

test('remote mode lets the owner in through the proxy and nobody else', async (t) => {
  const { base, boardHome } = await startOwn(t, 'remote', { server: { remote: REMOTE } });
  const hit = (headers, target = '/api/state') => request(base, { path: target, headers, setHost: false });

  assert.equal((await hit(viaProxy())).status, 200, 'the owner, through the proxy');
  assert.equal((await hit(viaProxy(), '/')).status, 200, 'the page too');
  assert.equal((await hit({ host: REMOTE.host.toUpperCase(), 'x-forwarded-for': '100.64.0.7', 'tailscale-user-login': REMOTE.ownerLogin })).status, 200, 'host names ignore case');

  assert.equal((await hit(viaProxy('someone@example.test'))).status, 403, 'another login');
  assert.equal((await hit(viaProxy('OWNER@example.test'))).status, 403, 'the login is compared exactly');
  assert.equal((await hit(viaProxy(`${REMOTE.ownerLogin}, ${REMOTE.ownerLogin}`))).status, 403, 'a joined login');
  assert.equal((await hit({ host: REMOTE.host, 'x-forwarded-for': '100.64.0.7' })).status, 403, 'no login (a tagged device)');
  assert.equal((await hit({ host: REMOTE.host })).status, 403, 'the name without the proxy');
  assert.equal((await hit(viaProxy(REMOTE.ownerLogin, { host: 'evil.example' }))).status, 403, 'another host name');
  assert.equal((await hit(viaProxy(REMOTE.ownerLogin, { host: `${REMOTE.host}:443` }))).status, 403, 'the name with a port');

  const port = new URL(base).port;
  for (const name of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'tailscale-user-login', 'tailscale-user-name', 'tailscale-headers-info']) {
    assert.equal((await hit({ host: `127.0.0.1:${port}`, [name]: REMOTE.ownerLogin })).status, 403, `local address with ${name} is not local`);
  }
  assert.equal((await hit({ host: `127.0.0.1:${port}` })).status, 200, 'plain local access still works');

  const twoLogins = await rawRequest(base, ['GET /api/state HTTP/1.1', `Host: ${REMOTE.host}`, 'X-Forwarded-For: 100.64.0.7', `Tailscale-User-Login: ${REMOTE.ownerLogin}`, `Tailscale-User-Login: ${REMOTE.ownerLogin}`]);
  assert.equal(twoLogins, 403, 'two login headers');
  const twoHosts = await rawRequest(base, ['GET /api/state HTTP/1.1', `Host: ${REMOTE.host}`, 'Host: evil.example', 'X-Forwarded-For: 100.64.0.7', `Tailscale-User-Login: ${REMOTE.ownerLogin}`]);
  assert.equal(twoHosts, 403, 'two host headers');

  const log = fs.readFileSync(path.join(boardHome, 'remote-access.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(log.some((entry) => entry.result === 'ok' && entry.login === REMOTE.ownerLogin));
  assert.ok(log.some((entry) => entry.result === 'denied' && entry.why === 'not the owner'));
  assert.equal(fs.statSync(path.join(boardHome, 'remote-access.log')).mode & 0o777, 0o600);
});

test('remote mode: changes need the page header and the board\'s own https origin', async (t) => {
  const { base } = await startOwn(t, 'remote-write', { server: { remote: REMOTE } });
  const post = (headers) => request(base, { method: 'POST', path: '/api/folders', body: { name: 'From afar' }, headers: { 'content-type': 'application/json', ...headers }, setHost: false });
  assert.equal((await post(viaProxy(REMOTE.ownerLogin, { 'x-t3-board': '1', origin: `https://${REMOTE.host}` }))).status, 200);
  assert.equal((await post(viaProxy(REMOTE.ownerLogin, { origin: `https://${REMOTE.host}` }))).status, 403, 'no page header');
  assert.equal((await post(viaProxy(REMOTE.ownerLogin, { 'x-t3-board': '1', origin: 'https://evil.example' }))).status, 403, 'another site');
  assert.equal((await post(viaProxy(REMOTE.ownerLogin, { 'x-t3-board': '1', origin: `http://${REMOTE.host}` }))).status, 403, 'plain http origin');
  assert.equal((await post(viaProxy('someone@example.test', { 'x-t3-board': '1', origin: `https://${REMOTE.host}` }))).status, 403, 'another login');
  const read = await request(base, { path: '/api/state', headers: viaProxy(REMOTE.ownerLogin, { 'sec-fetch-site': 'cross-site' }), setHost: false });
  assert.equal(read.status, 403, 'another site cannot read through the owner\'s browser');
});

test('without remote settings the Tailscale name is refused and nothing is logged', async (t) => {
  const { base, boardHome } = await startOwn(t, 'remote-off');
  const res = await request(base, { path: '/api/state', headers: viaProxy(), setHost: false });
  assert.equal(res.status, 403);
  assert.equal(fs.existsSync(path.join(boardHome, 'remote-access.log')), false);
});

test('half a remote setting or a bad host name stops the server from starting', async (t) => {
  const dir = tempDir(t, 'remote-bad');
  const fixture = buildFixture(path.join(dir, 't3'));
  const start = (remote) => startServer({ port: 0, t3Home: fixture.t3Home, boardHome: path.join(dir, 'board'), noIntegrations: true, remote });
  await assert.rejects(start({ host: REMOTE.host }), /both a host name and the owner's login/);
  await assert.rejects(start({ ownerLogin: REMOTE.ownerLogin }), /both a host name and the owner's login/);
  await assert.rejects(start({ host: 'localhost', ownerLogin: REMOTE.ownerLogin }), /is not a host name/);
  await assert.rejects(start({ host: 'bad host/..', ownerLogin: REMOTE.ownerLogin }), /is not a host name/);
});

// ---------- tags over the API ----------

test('several tags per session through the thread patch', async (t) => {
  const { base } = await startOwn(t, 'tags');
  let board = await sendOk(base, 'POST', '/api/folders', { name: 'Harbor' });
  const harbor = board.folders.find((folder) => folder.name === 'Harbor').id;
  board = await sendOk(base, 'POST', '/api/folders', { name: 'UI', parentId: harbor });
  board = await sendOk(base, 'POST', '/api/folders', { name: 'Integration', parentId: harbor });
  const ui = board.folders.find((folder) => folder.name === 'UI').id;
  const integration = board.folders.find((folder) => folder.name === 'Integration').id;

  board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready, ids.idle], patch: { addFolderIds: [ui] } });
  board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { addFolderIds: [integration] } });
  assert.deepEqual(board.threads[ids.ready].folderIds, [ui, integration]);
  assert.equal(board.threads[ids.ready].folderId, ui);
  assert.deepEqual(board.threads[ids.idle].folderIds, [ui]);
  board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready, ids.idle], patch: { removeFolderIds: [ui] } });
  assert.deepEqual(board.threads[ids.ready].folderIds, [integration]);
  assert.equal(board.threads[ids.idle], undefined);
  assert.equal((await send(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { folderIds: ['f_nope'] } })).status, 400);
  assert.equal((await send(base, 'PATCH', '/api/threads/meta', { ids: [ids.ready], patch: { folderId: ui, addFolderIds: [integration] } })).status, 400);
  const state = await getJson(base, '/api/state');
  assert.deepEqual(state.board.threads[ids.ready].folderIds, [integration]);
});

// ---------- sessions from another computer ----------

function fakeRemote({ environmentId = 'env-far-0001', name = 'Far Mac', rows = [], ok = true } = {}) {
  const listeners = new Set();
  const remote = {
    url: 'https://far.example-tailnet.ts.net', environmentId, name, rows, ok, started: 0, closed: 0,
    threadRows: () => remote.rows,
    projects: () => [{ id: 'p-far', title: 'far-project', workspaceRoot: null, pinned: false }],
    status: () => (remote.ok ? { ok: true, error: null, refreshedAt: '2030-01-01T00:00:00.000Z', expiresAt: null }
      : { ok: false, error: 'no answer (is that computer awake and on Tailscale?)', refreshedAt: '2030-01-01T00:00:00.000Z', expiresAt: null }),
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    refreshes: 0,
    refreshArgs: [],
    refresh: async (options) => { remote.refreshes += 1; remote.refreshArgs.push(options); },
    start: () => { remote.started += 1; },
    close: () => { remote.closed += 1; },
    emit: () => { for (const listener of listeners) listener(); },
  };
  return remote;
}

function farRow(id, extra = {}) {
  const at = new Date(Date.now() - 600000).toISOString();
  return {
    id, projectId: 'p-far', title: `Far ${id}`, createdAt: at, updatedAt: at, branch: null, worktreePath: null, model: 'm',
    parentThreadId: null, rootThreadId: id, relationship: null, forkedFromThreadId: null,
    settledOverride: null, settledAt: null, snoozedUntil: null, pinnedAt: null, lastVisitedAt: null, pullRequests: [],
    runStatus: 'completed', runRequestedAt: at, runStartedAt: at, runCompletedAt: at, runFailureClass: null,
    liveRunStatus: null, liveRunRequestedAt: null, oldestQueuedAt: null, runCount: 1, pendingInputCount: 0, pendingApprovalCount: 0,
    pendingQuestion: null, itemCount: 3, lastItemAt: at, pendingBackgroundCount: 0, subagentTotal: 0, subagentLive: 0,
    lastUserText: null, lastUserAt: at, lastAssistantText: null, lastAssistantTail: null, lastAssistantAt: at,
    ...extra,
  };
}

test('sessions from another computer are listed with their computer; local ones too', async (t) => {
  const remote = fakeRemote({ rows: [farRow('far-1'), farRow('far-2'), farRow(ids.ready)] });
  const { base, fixture } = await startOwn(t, 'machines', { server: { remotes: [remote], localName: 'Near Mac' } });
  assert.equal(remote.started, 1);
  let state = await getJson(base, '/api/state');
  assert.deepEqual(state.machines.map((machine) => [machine.name, machine.local, machine.ok]), [['Near Mac', true, true], ['Far Mac', false, true]]);
  assert.equal(state.machines[0].id, fixture.environmentId);
  const far = state.threads.filter((thread) => !thread.machine.local);
  assert.deepEqual(far.map((thread) => thread.id).sort(), ['far-1', 'far-2'], 'an id this computer already has is not taken from the other one');
  assert.deepEqual(far[0].machine, { id: 'env-far-0001', name: 'Far Mac', local: false });
  assert.equal(far[0].openUrl, `t3code://threads/env-far-0001/${far[0].id}`);
  assert.deepEqual(threadOf(state, ids.ready).machine, { id: fixture.environmentId, name: 'Near Mac', local: true });
  assert.ok(state.projects.some((project) => project.id === 'p-far' && project.machineId === 'env-far-0001'));
  assert.ok(state.projects.filter((project) => project.machineId === fixture.environmentId).length > 0);

  // New data over there reaches the page as a change.
  const stream = await openEvents(base);
  t.after(() => stream.close());
  await stream.waitFor(': connected\n\n');
  remote.rows = [farRow('far-1'), farRow('far-2'), farRow('far-3')];
  remote.emit();
  assert.ok(await stream.waitFor(changed('t3')));
  state = await getJson(base, '/api/state');
  assert.equal(state.threads.filter((thread) => !thread.machine.local).length, 3);

  // Our own data works for them like for any session.
  const board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: ['far-1'], patch: { nextAction: 'look at it there' } });
  assert.equal(board.threads['far-1'].nextAction, 'look at it there');

  // Without a detail reader the conversation is empty; with one it is read from there.
  let detail = await getJson(base, '/api/threads/far-1');
  assert.equal(detail.elsewhere, true);
  assert.deepEqual(detail.timeline, []);
  assert.equal(detail.thread.machine.name, 'Far Mac');
  const asked = [];
  remote.detail = async (id) => { asked.push(id); return { pendingQuestions: [], timeline: [{ ordinal: 0, kind: 'user', text: 'hello there', at: null }], runs: { count: 1, failed: 0, workSeconds: 3, lastError: null }, tokens: { input: 1, output: 2 }, subagents: [], partial: true }; };
  detail = await getJson(base, '/api/threads/far-1');
  assert.deepEqual(asked, ['far-1']);
  assert.deepEqual([detail.elsewhere, detail.partial, detail.timeline[0].text, detail.runs.count, detail.readFrom], [true, true, 'hello there', 1, 'Far Mac']);
  // Older pages are not read from there; a failure says why and keeps the panel working.
  assert.deepEqual((await getJson(base, '/api/threads/far-1?before=5')).timeline, []);
  remote.detail = async () => { throw new Error('no answer (is that computer awake and on Tailscale?)'); };
  detail = await getJson(base, '/api/threads/far-1');
  assert.deepEqual([detail.timeline, detail.elsewhereError], [[], 'no answer (is that computer awake and on Tailscale?)']);
});

test('another computer with no sender: its sessions are not settled, each says why; this Mac\'s still are', async (t) => {
  const actions = fakeActions();
  const remote = fakeRemote({ rows: [farRow('far-1')] });
  const { base } = await startOwn(t, 'machines-settle', { server: { remotes: [remote], actions } });
  const why = 'Far Mac does not send to this board yet: Settings → Other computers';
  const state = await getJson(base, '/api/state');
  const far = state.machines.find((machine) => machine.id === 'env-far-0001');
  assert.deepEqual(far.settle, { ok: false, why });
  assert.deepEqual(far.claude, { ok: null, lastSeenAt: null, error: null, state: 'none', chats: 0 });
  assert.equal(state.machines[0].settle, undefined, 'this Mac settles through T3 Code here');
  assert.deepEqual(await sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'settle' }),
    { action: 'settle', done: [], failed: ['far-1'], reasons: { 'far-1': why } });
  assert.deepEqual(await sendOk(base, 'POST', '/api/threads/organize', { ids: [ids.ready, 'far-1'], action: 'settle' }),
    { action: 'settle', done: [ids.ready], failed: ['far-1'], reasons: { 'far-1': why } });
  assert.deepEqual(actions.calls, [{ ids: [ids.ready], action: 'settle' }], 'only this Mac\'s session reached T3 Code here');
  for (const action of ['rename', 'pin', 'retitle']) {
    const res = await send(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action, title: 'x' });
    assert.equal(res.status, 400, action);
    assert.match(res.json().error, /another computer; change it in T3 Code there/);
  }
  assert.equal(remote.refreshes, 0);
});

test('a computer that cannot be read is named in a warning and keeps its last sessions', async (t) => {
  const remote = fakeRemote({ rows: [farRow('far-1')], ok: false });
  const same = fakeRemote({ rows: [farRow('same-1')] });
  const { base, fixture } = await startOwn(t, 'machines-down', { server: { remotes: [remote, same] } });
  same.environmentId = fixture.environmentId;
  same.emit();
  const state = await getJson(base, '/api/state');
  assert.ok(state.warnings.some((line) => line.startsWith('Far Mac: no answer') && line.endsWith('Showing what was read last.')), JSON.stringify(state.warnings));
  assert.ok(state.warnings.some((line) => line.includes('is this computer')));
  assert.deepEqual(state.threads.filter((thread) => !thread.machine.local).map((thread) => thread.id), ['far-1']);
  assert.equal(state.machines.length, 2, 'this computer and the far one; the address that is this computer adds nothing');
  assert.equal(state.machines[1].ok, false);
});

// ---------- the page's version ----------

test('pageVersion changes when a page file changes, and only then', async (t) => {
  const dir = tempDir(t, 'page-version');
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(path.join(publicDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>x</title>');
  fs.writeFileSync(path.join(publicDir, 'lib', 'a.js'), 'export const a = 1;');
  let now = Date.now();
  const fixture = buildFixture(path.join(dir, 't3'));
  const server = await startServer({ port: 0, t3Home: fixture.t3Home, boardHome: path.join(dir, 'board'), noIntegrations: true, pollMs: 25, publicDir, clock: () => now });
  t.after(() => server.close());
  const version = async () => (await getJson(server.url, '/api/state')).pageVersion;
  const first = await version();
  assert.match(first, /^[0-9a-f]{16}$/);
  now += 10000;
  assert.equal(await version(), first, 'nothing changed');
  fs.writeFileSync(path.join(publicDir, 'lib', 'a.js'), 'export const a = 2; // longer');
  assert.equal(await version(), first, 'looked up at most every few seconds');
  now += 10000;
  const second = await version();
  assert.notEqual(second, first, 'a changed file changes it');
  fs.writeFileSync(path.join(publicDir, 'lib', 'b.js'), 'export const b = 1;');
  now += 10000;
  assert.notEqual(await version(), second, 'a new file changes it');
});

// ---------- preview links on a session ----------

test('preview links of an open pull request reach the session; unsafe ones and merged PRs do not', async (t) => {
  const fake = fakeIntegrations();
  const live = (extra) => ({ state: 'open', isDraft: false, review: null, mergeable: 'mergeable', checks: 'passing', title: 'Gift voucher page', headBranch: 'sam/voucher', fetchedAt: new Date().toISOString(), ...extra });
  fake.prs['acme/bakery-site#41'] = live({
    previews: [
      { url: 'https://voucher.example-preview.io', host: 'voucher.example-preview.io', kind: 'app' },
      { url: 'https://voucher.api.example-preview.io', host: 'voucher.api.example-preview.io', kind: 'api' },
      { url: 'javascript:alert(1)', host: 'x', kind: 'app' },
      { url: 'http://plain.example-preview.io', host: 'plain.example-preview.io', kind: 'app' },
      'nonsense',
    ],
  });
  const own = await startOwn(t, 'previews', { server: { integrations: fake } });
  let thread = threadOf(await getJson(own.base, '/api/state'), ids.draftPr);
  assert.deepEqual(thread.prs[0].previews, [
    { url: 'https://voucher.example-preview.io', host: 'voucher.example-preview.io', kind: 'app' },
    { url: 'https://voucher.api.example-preview.io', host: 'voucher.api.example-preview.io', kind: 'api' },
  ]);
  assert.deepEqual(thread.previews.map((item) => [item.url, item.kind, item.pr, item.repo]), [
    ['https://voucher.example-preview.io', 'app', 41, 'acme/bakery-site'],
    ['https://voucher.api.example-preview.io', 'api', 41, 'acme/bakery-site'],
  ]);
  assert.deepEqual(threadOf(await getJson(own.base, '/api/state'), ids.ready).previews, [], 'a session without pull requests has none');

  fake.prs['acme/bakery-site#41'] = live({ state: 'merged', previews: [{ url: 'https://voucher.example-preview.io', host: 'voucher.example-preview.io', kind: 'app' }] });
  fake.emit('github');
  await new Promise((resolve) => setTimeout(resolve, 60));
  thread = threadOf(await getJson(own.base, '/api/state'), ids.draftPr);
  assert.deepEqual(thread.previews, [], 'merged: the preview is gone from the session');
});

test('the Today stack goes through PUT /api/stack and comes back in the board', async (t) => {
  const { base } = await startOwn(t, 'stack');
  const board = await sendOk(base, 'PUT', '/api/stack', { items: [{ kind: 'todo', text: 'Write the release note' }] });
  assert.deepEqual(board.stack.map((item) => [item.kind, item.text]), [['todo', 'Write the release note']]);
  assert.equal((await send(base, 'PUT', '/api/stack', { items: [{ kind: 'todo' }] })).status, 400);
  assert.equal((await send(base, 'PUT', '/api/stack', { items: 'x' })).status, 400);
  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.board.stack.length, 1);
  assert.ok(Array.isArray(state.myTickets));
});

// ---------- the local lock ----------

test('local lock: /api/ from this Mac needs the key cookie; /unlock with the key sets it; the page itself still loads', async (t) => {
  const { base, boardHome } = await startOwn(t, 'lock', { server: { localLock: true } });
  const keyFile = path.join(boardHome, 'local-key');
  const key = fs.readFileSync(keyFile, 'utf8').trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600, 'only the owner can read the key');

  let res = await request(base, { path: '/api/state' });
  assert.deepEqual([res.status, res.json()], [401, { error: 'locked', locked: true }]);
  res = await request(base, { path: '/api/events' });
  assert.equal(res.status, 401);
  res = await request(base, { method: 'PATCH', path: '/api/threads/meta', headers: { 'x-t3-board': '1', 'content-type': 'application/json' }, body: { ids: [ids.ready], patch: { hidden: true } } });
  assert.equal(res.status, 401, 'no change without the key');
  assert.equal((await request(base, { path: '/' })).status, 200, 'the page (code, no data) still loads, to say how to unlock');

  // A wrong key, a wrong cookie: still locked.
  assert.equal((await request(base, { path: '/unlock?code=nope' })).status, 403);
  assert.equal((await request(base, { path: '/api/state', headers: { cookie: `t3board_key=${'0'.repeat(64)}` } })).status, 401);

  // The key itself never unlocks through a link any more.
  assert.equal((await request(base, { path: `/unlock?key=${key}` })).status, 403);
  // A pairing code comes only to a caller that has the key.
  const keyCookie = `t3board_key=${key}`;
  assert.equal((await send(base, 'POST', '/api/pair/new', {})).status, 401);
  const made = await request(base, { method: 'POST', path: '/api/pair/new', headers: { cookie: keyCookie, 'x-t3-board': '1', 'content-type': 'application/json' }, body: {} });
  const code = made.json().code;
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  res = await request(base, { path: `/unlock?code=${code}` });
  assert.equal(res.status, 302);
  assert.equal(res.headers.location, '/');
  assert.equal((await request(base, { path: `/unlock?code=${code}` })).status, 403, 'a code works once');
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, /^t3board_key=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=31536000$/);
  res = await request(base, { path: '/api/state', headers: { cookie: `other=1; ${cookie.split(';')[0]}` } });
  assert.equal(res.status, 200);

  // The same key after a restart: the file is kept.
  const again = await startServer({ port: 0, t3Home: path.join(path.dirname(boardHome), 't3'), boardHome, noIntegrations: true, localLock: true });
  t.after(() => again.close());
  assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), key);
});

test('local lock: off by default for tests, on in the real settings unless T3_BOARD_NO_LOCK=1', async (t) => {
  const { base } = await startOwn(t, 'nolock');
  assert.equal((await request(base, { path: '/api/state' })).status, 200);
});

test('POST /api/threads/send reaches the send action (not the session detail route) and refuses unknown or remote sessions', async (t) => {
  const sent = [];
  const actions = { ...fakeActions(), send: async (ids, message) => { sent.push([ids, message]); return { action: 'send', done: ids, failed: [] }; } };
  const remote = fakeRemote({ rows: [farRow('far-1')] });
  const { base } = await startOwn(t, 'send', { server: { actions, remotes: [remote] } });
  const res = await send(base, 'POST', '/api/threads/send', { ids: [ids.ready], message: 'What is going on?' });
  // (the fixture's sessions run a Claude model, so a /command would go as written)
  assert.deepEqual([res.status, res.json()], [200, { action: 'send', done: [ids.ready], failed: [] }]);
  assert.deepEqual(sent, [[[ids.ready], 'What is going on?']]);
  assert.equal((await send(base, 'POST', '/api/threads/send', { ids: ['no-such'], message: 'hi' })).status, 400);
  assert.equal((await send(base, 'POST', '/api/threads/send', { ids: ['far-1'], message: 'hi' })).status, 400);
  assert.equal(sent.length, 1);
});

test('POST /api/threads/start starts a session in a project here and refuses unknown or far projects', async (t) => {
  const started = [];
  const actions = { ...fakeActions(), start: async (input) => { started.push(input); return { action: 'start', threadId: 'th_new' }; } };
  const remote = fakeRemote({ rows: [farRow('far-1')] });
  const { base } = await startOwn(t, 'start', { server: { actions, remotes: [remote] } });
  const res = await send(base, 'POST', '/api/threads/start', { projectId: projects.bakery, message: 'Debug audio', title: 'Debug audio', base: 'main' });
  assert.deepEqual([res.status, res.json()], [200, { action: 'start', threadId: 'th_new' }]);
  assert.deepEqual(started, [{ projectId: projects.bakery, message: 'Debug audio', title: 'Debug audio', base: 'main', provider: '', model: '' }]);
  assert.equal((await send(base, 'POST', '/api/threads/start', { projectId: 'no-such', message: 'hi' })).status, 400);
  assert.equal((await send(base, 'POST', '/api/threads/start', { projectId: 'p-far', message: 'hi' })).status, 400);
  assert.equal(started.length, 1);
});

test('the board home is tightened: folders 700, files 600, links left alone', async (t) => {
  const { tightenHome } = await import('../server/server.mjs');
  const home = tempDir(t, 'perms');
  fs.mkdirSync(path.join(home, 'logs'), { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'logs', 'server.log'), 'x', { mode: 0o644 });
  fs.mkdirSync(path.join(home, 'cache'), { mode: 0o755 });
  fs.writeFileSync(path.join(home, 'cache', 'linear.json'), '{}', { mode: 0o644 });
  const outside = path.join(tempDir(t, 'perms-outside'), 'other.txt');
  fs.writeFileSync(outside, 'x', { mode: 0o644 });
  fs.symlinkSync(outside, path.join(home, 'link'));
  tightenHome(home);
  const mode = (p) => fs.statSync(p).mode & 0o777;
  assert.deepEqual([mode(home), mode(path.join(home, 'logs')), mode(path.join(home, 'logs', 'server.log')), mode(path.join(home, 'cache', 'linear.json'))], [0o700, 0o700, 0o600, 0o600]);
  assert.equal(mode(outside), 0o644, 'a link to something outside is not followed');
});


test('local lock with remote mode on: faked Tailscale headers sent straight to the port do not get past it', async (t) => {
  const { base, boardHome } = await startOwn(t, 'lock-remote', { server: { localLock: true, remote: REMOTE } });
  const key = fs.readFileSync(path.join(boardHome, 'local-key'), 'utf8').trim();
  const faked = viaProxy();
  let res = await request(base, { path: '/api/state', headers: faked });
  assert.deepEqual([res.status, res.json().error], [401, 'locked'], 'the owner\'s login header alone is not enough');
  res = await request(base, { method: 'POST', path: '/api/threads/send', headers: { ...faked, 'x-t3-board': '1', 'content-type': 'application/json', origin: `https://${REMOTE.host}` }, body: { ids: [ids.ready], message: 'hi' } });
  assert.equal(res.status, 401, 'and nothing can be sent to an agent');
  // The other Mac pairs with a code typed on the locked page; its cookie is Secure (https only).
  const made = await request(base, { method: 'POST', path: '/api/pair/new', headers: { cookie: `t3board_key=${key}`, 'x-t3-board': '1', 'content-type': 'application/json' }, body: {} });
  res = await request(base, { method: 'POST', path: '/api/pair', headers: { ...faked, 'x-t3-board': '1', 'content-type': 'application/json', origin: `https://${REMOTE.host}` }, body: { code: made.json().code.toLowerCase().replace('-', ' ') } });
  assert.equal(res.status, 200);
  const cookie = res.headers['set-cookie'][0];
  assert.match(cookie, /; Secure$/);
  res = await request(base, { path: '/api/state', headers: { ...faked, cookie: cookie.split(';')[0] } });
  assert.equal(res.status, 200);
});

test('pairing: codes run out, work once, and ten wrong tries close pairing for a while', async () => {
  const { createPairing } = await import('../server/server.mjs');
  let now = 1_000_000;
  const pairing = createPairing(() => now);
  const a = pairing.make();
  assert.equal(pairing.use(a), true);
  assert.equal(pairing.use(a), false);
  const old = pairing.make();
  now += 11 * 60 * 1000;
  assert.equal(pairing.use(old), false, 'ten minutes and it is gone');
  const good = pairing.make();
  for (let i = 0; i < 10; i += 1) assert.equal(pairing.use(`WRONG-${i}AAA`), false);
  assert.equal(pairing.use(good), false, 'after ten wrong tries even a good code waits');
  now += 11 * 60 * 1000;
  assert.equal(pairing.use(pairing.make()), true, 'and works again later');
});

test('POST /api/open-link: opens http(s) links on this Mac only, and nothing else', async (t) => {
  const opened = [];
  const { base } = await startOwn(t, 'openlink', { server: { openLink: async (url) => { opened.push(url); }, remote: REMOTE } });
  let res = await send(base, 'POST', '/api/open-link', { url: 'https://linear.app/team/issue/ABC-123/x' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json(), { opened: true });
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', '-a Calculator', 'https://user:pw@example.test/', 42, '']) {
    assert.equal((await send(base, 'POST', '/api/open-link', { url })).status, 400, String(url));
  }
  res = await request(base, { method: 'POST', path: '/api/open-link', headers: { 'content-type': 'application/json' }, body: { url: 'https://example.test/' } });
  assert.equal(res.status, 403, 'needs the x-t3-board header');
  res = await request(base, { method: 'POST', path: '/api/open-link', headers: { ...viaProxy(), ...WRITE, origin: `https://${REMOTE.host}` }, body: { url: 'https://example.test/' } });
  assert.equal(res.status, 409, 'from the other Mac it would open on the wrong screen');
  assert.deepEqual(opened, ['https://linear.app/team/issue/ABC-123/x']);
});

test('POST /api/open-link is off unless the server is given an opener', async (t) => {
  const { base } = await startOwn(t, 'openlink-off');
  assert.equal((await send(base, 'POST', '/api/open-link', { url: 'https://example.test/' })).status, 409);
});

test('models: the ones sessions here used lately, most used first; a start takes only one of them', async (t) => {
  const started = [];
  const actions = { ...fakeActions(), start: async (input) => { started.push(input); return { action: 'start', threadId: 'th_new' }; } };
  const { base } = await startOwn(t, 'start-model', { server: { actions } });
  const state = await getJson(base, '/api/state');
  assert.ok(Array.isArray(state.models));
  const known = state.models[0];
  assert.ok(known, 'the fixture sessions name a model');
  assert.deepEqual(Object.keys(known).sort(), ['count', 'model', 'provider']);
  let res = await send(base, 'POST', '/api/threads/start', { projectId: projects.bakery, message: 'hi', provider: known.provider, model: known.model });
  assert.equal(res.status, 200);
  assert.deepEqual([started[0].provider, started[0].model], [known.provider, known.model]);
  for (const odd of [{ provider: known.provider, model: 'made-up' }, { provider: '--json', model: known.model }, { provider: '', model: known.model }]) {
    res = await send(base, 'POST', '/api/threads/start', { projectId: projects.bakery, message: 'hi', ...odd });
    assert.equal(res.status, 400, JSON.stringify(odd));
  }
  assert.equal(started.length, 1);
});

test('topModels: most used first, then by name, at most eight', async () => {
  const { topModels } = await import('../server/server.mjs');
  const use = new Map();
  for (let i = 0; i < 10; i += 1) use.set(`p\nm${i}`, { provider: 'p', model: `m${i}`, count: i % 3 });
  const top = topModels(use);
  assert.equal(top.length, 8);
  assert.deepEqual(top.slice(0, 3).map((item) => item.model), ['m2', 'm5', 'm8']);
});

test('GET /api/agent-hints: the board\'s folder for this Mac, even before the key; nothing for the other Mac', async (t) => {
  const { base } = await startOwn(t, 'hints', { server: { localLock: true, remote: REMOTE } });
  const res = await get(base, '/api/agent-hints');
  assert.equal(res.status, 200);
  assert.equal(res.json().folder, REPO);
  const far = await get(base, '/api/agent-hints', viaProxy());
  assert.equal(far.status, 200);
  assert.deepEqual(far.json(), { folder: null, remote: true });
});

test('agent pairing: a page asks, a caller with the key approves that id, the page collects the cookie once', async (t) => {
  const { base, boardHome } = await startOwn(t, 'pair-ask', { server: { localLock: true } });
  const key = fs.readFileSync(path.join(boardHome, 'local-key'), 'utf8').trim();
  const asked = await request(base, { method: 'POST', path: '/api/pair/ask', headers: WRITE, body: {} });
  assert.equal(asked.status, 200);
  const { id } = asked.json();
  assert.match(id, /^[0-9a-f]{32}$/);
  let res = await request(base, { method: 'POST', path: '/api/pair/collect', headers: WRITE, body: { id } });
  assert.equal(res.status, 202, 'not approved yet');
  assert.equal(res.headers['set-cookie'], undefined);
  assert.equal((await request(base, { method: 'POST', path: '/api/pair/approve', headers: WRITE, body: { id } })).status, 401, 'approving needs the key');
  assert.equal((await request(base, { method: 'POST', path: '/api/pair/approve', headers: { ...WRITE, cookie: `t3board_key=${key}` }, body: { id: 'f'.repeat(32) } })).status, 404);
  assert.equal((await request(base, { method: 'POST', path: '/api/pair/approve', headers: { ...WRITE, cookie: `t3board_key=${key}` }, body: { id } })).status, 200);
  res = await request(base, { method: 'POST', path: '/api/pair/collect', headers: WRITE, body: { id } });
  assert.equal(res.status, 200);
  assert.match(res.headers['set-cookie'][0], /^t3board_key=[0-9a-f]{64}; HttpOnly; SameSite=Strict/);
  assert.equal((await request(base, { method: 'POST', path: '/api/pair/collect', headers: WRITE, body: { id } })).status, 410, 'once only');
  assert.equal((await request(base, { method: 'POST', path: '/api/pair/ask', headers: { 'content-type': 'application/json' }, body: {} })).status, 403, 'needs the page header');
});

test('POST /api/bug: a new session in the board\'s own project, with what the board knows; no copy of the code: needsClone', async (t) => {
  const started = [];
  const actions = { ...fakeActions(), start: async (input) => { started.push(input); return { action: 'start', threadId: 'th_bug' }; }, addProject: async () => ({}) };
  const { base, boardHome } = await startOwn(t, 'bug', { server: { actions, bugRepoRoot: '/tmp/fixture/bakery-site' } });
  fs.mkdirSync(path.join(boardHome, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(boardHome, 'logs', 'server.err.log'), `boom: token ghp_${'a'.repeat(36)} refused\n`);
  let res = await send(base, 'POST', '/api/bug', { text: '', context: {} });
  assert.equal(res.status, 400);
  res = await send(base, 'POST', '/api/bug', { text: 'The list goes blank after a drag', context: { view: '#view=smart:today', app: '0.2.0', errors: ['12:00:01 Cannot read "kids"'] } });
  assert.equal(res.status, 200);
  assert.equal(res.json().threadId, 'th_bug');
  assert.match(res.json().openUrl, /^t3code:\/\/threads\/[^/]+\/th_bug$/);
  const [call] = started;
  assert.equal(call.projectId, projects.bakery);
  assert.equal(call.base, 'main', 'in a new worktree from main');
  assert.equal(call.title, 'Bug: The list goes blank after a drag');
  assert.match(call.message, /> The list goes blank after a drag/);
  assert.match(call.message, /Mac app 0\.2\.0/);
  assert.match(call.message, /Cannot read "kids"/);
  assert.match(call.message, /gh pr create/);
  assert.match(call.message, /boom: token/);
  assert.doesNotMatch(call.message, /ghp_a{36}/, 'tokens in the log are masked');
  assert.equal((await send(base, 'POST', '/api/bug', { text: 'again', context: {} })).status, 429, 'one every 20 seconds');

  const empty = path.join(tempDir(t, 'no-checkout'), 'board-copy');
  fs.mkdirSync(empty);
  const other = await startOwn(t, 'bug-none', { server: { actions, bugRepoRoot: empty } });
  res = await send(other.base, 'POST', '/api/bug', { text: 'x', context: {} });
  assert.equal(res.status, 409);
  assert.equal(res.json().needsClone, true);
});

test('bug screenshots: checked by their bytes, saved for this user only, at most four, old reports cleaned up', async (t) => {
  const { saveBugImages } = await import('../server/server.mjs');
  const home = tempDir(t, 'bug-shots');
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]).toString('base64');
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]).toString('base64');
  const now = Date.parse('2026-03-10T12:00:00Z');
  const files = saveBugImages(home, [{ data: `data:image/png;base64,${png}` }, { data: jpeg }], now);
  assert.deepEqual(files.map((file) => path.basename(file)), ['screenshot-1.png', 'screenshot-2.jpg']);
  assert.equal(fs.statSync(files[0]).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(files[0])).mode & 0o777, 0o700);
  assert.throws(() => saveBugImages(home, [{ data: Buffer.from('<svg onload=alert(1)>').toString('base64') }], now), /not a PNG/);
  assert.throws(() => saveBugImages(home, Array.from({ length: 5 }, () => ({ data: png })), now), /at most 4/);
  assert.deepEqual(saveBugImages(home, [], now), []);
  // 31 days later the first report is gone.
  saveBugImages(home, [], now + 31 * 86400_000 + fs.statSync(path.dirname(files[0])).mtimeMs - now);
  assert.equal(fs.existsSync(path.dirname(files[0])), false);
});

test('POST /api/bug with screenshots: the agent gets their paths', async (t) => {
  const started = [];
  const actions = { ...fakeActions(), start: async (input) => { started.push(input); return { action: 'start', threadId: 'th_shot' }; }, addProject: async () => ({}) };
  const { base, boardHome } = await startOwn(t, 'bug-shot-route', { server: { actions, bugRepoRoot: '/tmp/fixture/bakery-site' } });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2_000_000)]).toString('base64');
  const res = await send(base, 'POST', '/api/bug', { text: 'Blank page', context: {}, images: [{ name: 'a.png', data: png }] });
  assert.equal(res.status, 200, 'over 1 MB is fine on this route');
  const shot = started[0].message.match(/ {2}- (\/\S+screenshot-1\.png)/)?.[1];
  assert.ok(shot && shot.startsWith(path.join(boardHome, 'bug-reports')), started[0].message);
  assert.ok(fs.existsSync(shot));
});

// ---------- Claude Code sessions (made-up transcripts in a temp folder, never ~/.claude) ----------

const claudeId = (key) => `claude:${claudeIds[key]}`;

function hashTree(dir) {
  const out = {};
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = sha256(full);
    }
  };
  walk(dir);
  return out;
}

/** A server that reads the made-up transcripts; resolves once they are listed. */
async function startClaude(t, name, { server = {}, refreshMs } = {}) {
  const dir = tempDir(t, `${name}-claude`);
  const claude = buildClaudeFixture(dir);
  const filesAtStart = hashTree(claude.home);
  const reader = refreshMs ? openClaudeSessions({ home: claude.home, mask: maskSecrets, refreshMs }) : undefined;
  const own = await startOwn(t, name, { server: reader ? { claude: reader, ...server } : { claudeHome: claude.home, ...server } });
  let state;
  for (let tries = 0; tries < 300; tries += 1) {
    state = await getJson(own.base, '/api/state');
    if (state.threads.some((thread) => thread.source === 'claude')) break;
    await sleep(10);
  }
  return { ...own, claude, filesAtStart, state };
}

test('Claude Code sessions are listed with T3 ones, marked, on this Mac, in a project', async (t) => {
  const { state, fixture } = await startClaude(t, 'claude-list');
  const listed = state.threads.filter((thread) => thread.source === 'claude');
  assert.deepEqual(listed.map((thread) => thread.id).sort(), shownClaudeIds.map((id) => `claude:${id}`).sort());
  assert.ok(state.threads.some((thread) => thread.id === ids.ready && thread.source === undefined), 'T3 sessions are still there');
  const cli = threadOf(state, claudeId('cli'));
  assert.deepEqual(cli.machine, { id: fixture.environmentId, name: cli.machine.name, local: true });
  assert.equal(cli.projectId, projects.bakery, 'a folder inside a T3 project belongs to it');
  assert.equal(cli.openUrl, `claude://resume?session=${claudeIds.cli}`);
  assert.match(cli.claude.resume, /^cd '\/tmp\/fixture\/bakery-site\/web' && claude --resume c1a0de00-/);
  assert.deepEqual(cli.prs.map((pr) => `${pr.repo}#${pr.number}`), ['example-org/bakery-site#42']);
  const asks = threadOf(state, claudeId('asks'));
  assert.equal(asks.lane, 'needs-me');
  assert.equal(asks.projectId, 'claude-project:/work/greenhouse');
  const own = state.projects.find((project) => project.id === asks.projectId);
  assert.deepEqual([own.title, own.source, own.machineId], ['greenhouse', 'claude', fixture.environmentId]);
  assert.equal(threadOf(state, claudeId('fork')).parentThreadId, claudeId('cli'));
  assert.deepEqual(state.warnings, []);
});

test('Claude Code session detail comes from its transcript; an unknown one is 404', async (t) => {
  const { base } = await startClaude(t, 'claude-detail');
  const detail = await getJson(base, `/api/threads/${enc(claudeId('cli'))}`);
  assert.equal(detail.thread.id, claudeId('cli'));
  assert.deepEqual(detail.timeline.map((entry) => entry.kind), ['user', 'tools', 'assistant', 'user', 'assistant']);
  assert.deepEqual([detail.runs, detail.tokens, detail.partial], [null, { input: 1200, output: 340 }, false]);
  const asks = await getJson(base, `/api/threads/${enc(claudeId('asks'))}`);
  assert.equal(asks.pendingQuestions[0].question, 'Raised beds or ground beds?');
  const busy = await getJson(base, `/api/threads/${enc(claudeId('busy'))}`);
  assert.equal(busy.subagents.length, 2);
  assert.equal((await get(base, `/api/threads/${enc('claude:00000000-0000-0000-0000-000000000000')}`)).status, 404);
  assert.equal((await get(base, `/api/threads/${enc(`claude:${claudeIds.t3}`)}`)).status, 404, 'a session T3 Code ran is not listed twice');
});

test('T3 Code actions but Settle are refused for a Claude Code session; the board\'s own data works', async (t) => {
  const actions = { ...fakeActions(), send: async () => { throw new Error('must not be called'); }, start: async () => { throw new Error('must not be called'); } };
  const { base, state } = await startClaude(t, 'claude-guards', { server: { actions } });
  for (const action of ['rename', 'retitle', 'pin', 'unpin', 'archive']) {
    const res = await send(base, 'POST', '/api/threads/organize', { ids: [claudeId('cli')], action, title: 'x' });
    assert.equal(res.status, 400, action);
    assert.match(res.json().error, /Claude Code session: only Settle and Unsettle work here/);
  }
  const mixed = await send(base, 'POST', '/api/threads/organize', { ids: [ids.ready, claudeId('cli')], action: 'pin' });
  assert.equal(mixed.status, 400, 'one Claude Code session refuses a pin for the whole call');
  assert.deepEqual(actions.calls, []);
  assert.deepEqual((await getJson(base, '/api/state')).board.claudeSettle, {}, 'nothing was marked');
  const sent = await send(base, 'POST', '/api/threads/send', { ids: [claudeId('asks')], message: 'Raised' });
  assert.equal(sent.status, 400);
  assert.match(sent.json().error, /Claude Code/);
  const claudeProject = state.projects.find((project) => project.source === 'claude');
  const started = await send(base, 'POST', '/api/threads/start', { projectId: claudeProject.id, message: 'Hello' });
  assert.equal(started.status, 400);
  assert.match(started.json().error, /Claude Code/);

  const folder = (await sendOk(base, 'POST', '/api/folders', { name: 'Greenhouse' })).folders[0];
  let board = await sendOk(base, 'PATCH', '/api/threads/meta', { ids: [claudeId('cli'), claudeId('asks')], patch: { addFolderIds: [folder.id], stage: 'doing', importance: 2, hidden: false } });
  assert.deepEqual(board.threads[claudeId('cli')].folderIds, [folder.id]);
  assert.equal(board.threads[claudeId('asks')].stage, 'doing');
  board = await sendOk(base, 'POST', '/api/notes', { threadId: claudeId('cli'), text: 'Try it in the big oven' });
  assert.ok(board.notes.some((note) => note.threadId === claudeId('cli')));
  board = await sendOk(base, 'PUT', '/api/stack', { items: [{ id: 'k_claude01', kind: 'thread', threadId: claudeId('busy'), text: null }] });
  assert.equal(board.stack[0].threadId, claudeId('busy'));
  const later = await getJson(base, '/api/state');
  assert.deepEqual(later.board.threads[claudeId('cli')].folderIds, [folder.id]);
});

// ---------- Settle and Unsettle for Claude Code chats: the board's own mark (claudesettle.mjs) ----------

const organizeOk = (base, ids, action) => sendOk(base, 'POST', '/api/threads/organize', { ids, action });

test('Settle and Unsettle a Claude Code chat: the board\'s own mark, T3 Code not asked, kept across a restart', async (t) => {
  const actions = fakeActions({ ok: false });
  const { base, server, boardHome, claude, filesAtStart, fixture } = await startClaude(t, 'claude-settle', { server: { actions } });
  const cli = claudeId('cli');
  const old = claudeId('old');
  assert.equal(threadOf(await getJson(base, '/api/state'), old).section, 'settled', 'forty days quiet: settled by itself');

  assert.deepEqual(await organizeOk(base, [cli], 'settle'), { action: 'settle', done: [cli], failed: [] });
  assert.deepEqual(actions.calls, [], 'T3 Code is not asked (and may even be down)');
  let state = await getJson(base, '/api/state');
  let row = threadOf(state, cli);
  assert.deepEqual([row.section, row.lane, row.claude.settle], ['settled', 'done', 'settled']);
  assert.match(row.settledAt, ISO);
  assert.deepEqual(Object.keys(state.board.claudeSettle), [cli]);
  assert.equal(state.board.claudeSettle[cli].state, 'settled');
  assert.equal(state.board.claudeSettle[cli].lastActivityAt, row.lastActivityAt, 'the chat\'s own last activity, so another clock never matters');

  assert.deepEqual(await organizeOk(base, [cli], 'unsettle'), { action: 'unsettle', done: [cli], failed: [] });
  state = await getJson(base, '/api/state');
  row = threadOf(state, cli);
  assert.deepEqual([row.section, row.lane, row.claude.settle], ['active', 'review', null], 'back as it was; no mark left');
  assert.deepEqual(state.board.claudeSettle, {});

  // Settled by itself (quiet for 30 days): Unsettle keeps it open with an "open" mark.
  await organizeOk(base, [old], 'unsettle');
  state = await getJson(base, '/api/state');
  row = threadOf(state, old);
  assert.deepEqual([row.section, row.lane, row.claude.settle], ['active', 'idle', 'open']);
  assert.equal(state.board.claudeSettle[old].state, 'open');
  assert.match(fs.readFileSync(path.join(boardHome, 'board.json'), 'utf8'), new RegExp(`"${old}"`), 'in board.json');

  await server.close();
  const again = await startServer({ port: 0, t3Home: fixture.t3Home, boardHome, claudeHome: claude.home, noIntegrations: true, pollMs: 25, actions });
  t.after(() => again.close());
  for (let tries = 0; tries < 300 && !(await getJson(again.url, '/api/state')).threads.some((thread) => thread.id === old); tries += 1) await sleep(10);
  row = threadOf(await getJson(again.url, '/api/state'), old);
  assert.deepEqual([row.section, row.claude.settle], ['active', 'open'], 'the mark survives a restart');
  // Settle again: no mark needed, it is settled by itself.
  await organizeOk(again.url, [old], 'settle');
  state = await getJson(again.url, '/api/state');
  assert.deepEqual([threadOf(state, old).section, threadOf(state, old).claude.settle], ['settled', null]);
  assert.deepEqual(state.board.claudeSettle, {});
  assert.deepEqual(hashTree(claude.home), filesAtStart, 'Claude Code\'s files are never written');
});

test('one Settle for T3 Code sessions and Claude Code chats: T3 ids go to T3 Code, the chats get the mark', async (t) => {
  const actions = fakeActions({ refuse: [ids.idle] });
  const { base } = await startClaude(t, 'claude-settle-mixed', { server: { actions } });
  const cli = claudeId('cli');
  const asks = claudeId('asks');
  const result = await organizeOk(base, [ids.ready, ids.idle, cli, asks, cli], 'settle');
  assert.deepEqual(actions.calls, [{ ids: [ids.ready, ids.idle], action: 'settle' }], 'only the T3 Code ids, once each');
  assert.deepEqual(result, { action: 'settle', done: [ids.ready, cli, asks], failed: [ids.idle] });
  const state = await getJson(base, '/api/state');
  assert.equal(threadOf(state, asks).lane, 'done', 'a chat waiting on the owner settles too');
  assert.equal(threadOf(state, asks).needsMe, null);
});

test('T3 Code down: a mixed Settle still settles the chats and names the T3 Code sessions that failed', async (t) => {
  const actions = fakeActions({ ok: false });
  const { base } = await startClaude(t, 'claude-settle-t3-down', { server: { actions } });
  const cli = claudeId('cli');
  const result = await organizeOk(base, [ids.ready, cli], 'settle');
  assert.deepEqual(result.done, [cli]);
  assert.deepEqual(result.failed, [ids.ready]);
  assert.match(result.reasons[ids.ready], /not running/);
  assert.equal(threadOf(await getJson(base, '/api/state'), cli).section, 'settled');
  // Alone, T3 Code's error is the answer, as before.
  assert.equal((await send(base, 'POST', '/api/threads/organize', { ids: [ids.ready], action: 'settle' })).status, 503);
});

test('a mixed Settle whose chat marks cannot be written changes nothing in T3 Code either', async (t) => {
  const actions = fakeActions();
  const { base, boardHome } = await startClaude(t, 'claude-settle-full', { server: { actions } });
  await organizeOk(base, [claudeId('cli')], 'settle');
  // board.json already holds the most marks the board keeps (written by hand here, as another copy might).
  const file = path.join(boardHome, 'board.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (let n = 0; n < 5000; n += 1) saved.claudeSettle[`claude:filler-${n}`] = { ...saved.claudeSettle[claudeId('cli')] };
  fs.writeFileSync(file, JSON.stringify(saved));
  const res = await send(base, 'POST', '/api/threads/organize', { ids: [ids.ready, claudeId('asks')], action: 'settle' });
  assert.equal(res.status, 400);
  assert.match(res.json().error, /at most 5000/);
  assert.deepEqual(actions.calls, [], 'the error is the whole answer, so T3 Code was not asked');
});

test('new activity in a settled Claude Code chat brings it back to Open; the tidying drops the spent mark', async (t) => {
  const { base, claude } = await startClaude(t, 'claude-settle-activity', { refreshMs: 30, server: { claudeTidyMs: 40 } });
  const id = claudeIds.interrupted;
  await organizeOk(base, [claudeId('interrupted')], 'settle');
  assert.equal(threadOf(await getJson(base, '/api/state'), claudeId('interrupted')).section, 'settled');
  const line = { type: 'user', sessionId: id, uuid: 'u-new', cwd: CLAUDE_FOLDERS.quote, entrypoint: 'cli', gitBranch: 'main', timestamp: new Date().toISOString(), promptSource: 'typed', turnOrigin: 'human', message: { role: 'user', content: 'One more: sort by colour too.' } };
  fs.appendFileSync(claude.files[id], `${JSON.stringify(line)}\n`);
  let state;
  for (let tries = 0; tries < 300; tries += 1) {
    state = await getJson(base, '/api/state');
    if (threadOf(state, claudeId('interrupted')).section !== 'settled' && Object.keys(state.board.claudeSettle).length === 0) break;
    await sleep(10);
  }
  const row = threadOf(state, claudeId('interrupted'));
  assert.notEqual(row.section, 'settled', 'open again by itself');
  assert.equal(row.claude.settle, null);
  assert.deepEqual(state.board.claudeSettle, {}, 'the tidying dropped the mark it moved past');
});

test('a line added to a Claude Code transcript reaches open pages as a change', async (t) => {
  const { base, claude } = await startClaude(t, 'claude-events', { refreshMs: 30 });
  const stream = await openEvents(base);
  t.after(() => stream.close());
  await stream.waitFor(': connected\n\n');
  fs.appendFileSync(claude.files[claudeIds.interrupted], `${JSON.stringify({ type: 'custom-title', sessionId: claudeIds.interrupted, customTitle: 'Recipe cards by season' })}\n`);
  assert.ok(await stream.waitFor(changed('t3'), 5000));
  const state = await getJson(base, '/api/state');
  assert.equal(threadOf(state, claudeId('interrupted')).title, 'Recipe cards by season');
});

test('the fake secret never leaves the server from a Claude Code transcript; the transcripts are byte-identical', async (t) => {
  const { base, server, claude, filesAtStart } = await startClaude(t, 'claude-leak');
  assert.ok(fs.readFileSync(claude.files[claudeIds.cli], 'utf8').includes(FAKE_SECRET), 'the fixture really holds the secret');
  const half = FAKE_SECRET.slice(0, 18);
  const targets = [
    '/api/state',
    ...shownClaudeIds.map((id) => `/api/threads/${enc(`claude:${id}`)}`),
    `/api/threads/${enc(claudeId('cli'))}?before=99999999999`,
    `/api/threads/${enc(claudeId('cli'))}?before=200`,
    '/api/search?q=rye',
    `/api/search?q=${enc(FAKE_SECRET)}`,
    `/api/search?q=${enc(half)}`,
  ];
  for (const target of targets) {
    const res = await get(base, target);
    assert.equal(res.status, 200, target);
    assert.ok(!res.text.includes(FAKE_SECRET), `${target} leaks the secret`);
    assert.ok(!res.text.includes(half), `${target} leaks half of the secret`);
    assert.ok(!res.text.includes(FAKE_SECRET.slice(-12)), `${target} leaks the end of the secret`);
  }
  const detail = await getJson(base, `/api/threads/${enc(claudeId('cli'))}`);
  assert.match(detail.timeline[0].text, /staging key •••• to update/);
  assert.deepEqual(hashTree(claude.home), filesAtStart, 'while the server reads them');
  await server.close();
  assert.deepEqual(hashTree(claude.home), filesAtStart, 'after the server closed');
});

test('no claudeHome: no Claude Code sessions (tests and the mock never read ~/.claude)', async (t) => {
  const { base } = await startOwn(t, 'claude-off');
  const state = await getJson(base, '/api/state');
  assert.ok(state.threads.every((thread) => thread.source !== 'claude'));
});

// ---------- Claude Code chats from another Mac (made-up "Test Mac B"; see senders.mjs) ----------

const A_REMOTE = { host: 'board.example.ts.net', ownerLogin: 'owner@example.test' };
const fromB = (extra = {}) => ({
  host: A_REMOTE.host, 'x-forwarded-for': B_IP, 'tailscale-user-login': A_REMOTE.ownerLogin,
  'x-t3-board': '1', 'content-type': 'application/json', ...extra,
});

/** One call through the push door, as B's sender makes it (B's own Tailscale address, no browser headers). */
function push(base, route, body = {}, { token, headers = {}, method = 'POST' } = {}) {
  return request(base, {
    method,
    path: `/api/push/${route}`,
    body: method === 'GET' ? undefined : { protocol: 1, machine: MAC_B, ...body },
    headers: { ...fromB(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    setHost: false,
  });
}

/** A one-time code from the page, then B joins with it: B's token. */
async function joinB(base, machine = MAC_B) {
  const { code } = await sendOk(base, 'POST', '/api/senders/code', {});
  const res = await push(base, 'join', { code, machine, ips: [] });
  assert.equal(res.status, 200, res.text);
  return res.json().token;
}

async function startA(t, name, server = {}) {
  return startOwn(t, name, { server: { remote: A_REMOTE, localName: 'Board Mac', ...server } });
}

test('push door: only a let-in Mac, through Tailscale, never a browser', async (t) => {
  const { base, boardHome } = await startA(t, 'push-door');
  const code = (await sendOk(base, 'POST', '/api/senders/code', {})).code;

  const local = await request(base, { method: 'POST', path: '/api/push/join', body: { protocol: 1, code, machine: MAC_B }, headers: WRITE });
  assert.equal(local.status, 403, 'a caller on this Mac without the Tailscale headers');
  assert.equal(local.json().error, 'from another Mac only');
  assert.equal((await push(base, 'join', { code }, { headers: { 'tailscale-user-login': 'someone@example.test' } })).status, 403, 'not the owner');
  const doubled = await rawRequest(base, [
    'POST /api/push/join HTTP/1.1', `host: ${A_REMOTE.host}`, `tailscale-user-login: ${A_REMOTE.ownerLogin}`, `tailscale-user-login: ${A_REMOTE.ownerLogin}`,
    'x-t3-board: 1', 'content-type: application/json', 'content-length: 2',
  ], '{}');
  assert.equal(doubled, 403, 'two login headers');
  assert.equal((await push(base, 'join', { code }, { headers: { origin: `https://${A_REMOTE.host}` } })).status, 403, 'a browser (Origin)');
  assert.equal((await push(base, 'join', { code }, { headers: { 'sec-fetch-site': 'same-origin' } })).status, 403, 'a browser (Sec-Fetch-Site)');
  assert.equal((await push(base, 'join', { code }, { headers: { 'x-t3-board': '0' } })).status, 403);
  assert.equal((await push(base, 'join', { code }, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await push(base, 'join', {}, { method: 'GET' })).status, 405);
  assert.equal((await push(base, 'nope', {})).status, 404);
  const old = await push(base, 'join', { code, protocol: 2 });
  assert.equal(old.status, 426);
  assert.equal(old.json().error, 'update the sender: t3-board send update');

  // The code was not used by any of the refused calls.
  const joined = await push(base, 'join', { code, ips: ['100.101.0.9'] });
  assert.equal(joined.status, 200, joined.text);
  const { token, board } = joined.json();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(board, { name: 'Board Mac' });
  assert.equal((await push(base, 'join', { code })).status, 403, 'a code works once');
  assert.ok(!fs.readFileSync(path.join(boardHome, 'senders.json'), 'utf8').includes(token));

  const noToken = await push(base, 'rows', { version: 'v1', rows: [] });
  assert.equal(noToken.status, 401);
  assert.equal(noToken.json().removed, true);
  assert.equal((await push(base, 'rows', { version: 'v1', rows: [] }, { token: 'A'.repeat(43) })).status, 401, 'a wrong token');
  assert.equal((await push(base, 'rows', { version: 'v1', rows: [] }, { token: `${token}x` })).status, 401, 'a malformed token');
  assert.equal((await push(base, 'rows', { machine: MAC_C, version: 'v1', rows: [] }, { token })).status, 403, 'B\'s token for machine C');
  const big = await push(base, 'wait', { version: 'v1', pad: 'x'.repeat(20 * 1024) }, { token });
  assert.equal(big.status, 413, 'wait takes 16 KB at most');
  // The headers above are what any program on this Mac can send to 127.0.0.1: with the token it gets in.
  // The token is the lock; the Tailscale check is only a second one.
  const ok = await push(base, 'rows', { version: 'v1', rows: [bRow(1)] }, { token });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.json(), { ok: true, version: 'v1', dropped: 0 });

  assert.equal((await push(base, 'join', { code: (await sendOk(base, 'POST', '/api/senders/code', {})).code, machine: { id: (await getJson(base, '/api/state')).t3.environmentId, name: 'Me' } })).status, 409, 'the board\'s own Mac cannot join');

  // Leaving drops the token.
  assert.equal((await push(base, 'leave', {}, { token })).status, 200);
  assert.equal((await push(base, 'rows', { version: 'v2', rows: [] }, { token })).status, 401);
});

test('the push door is closed without remote mode, and the join code needs it', async (t) => {
  const { base } = await startOwn(t, 'push-off');
  assert.equal((await send(base, 'POST', '/api/senders/code', {})).status, 409);
  const res = await request(base, { method: 'POST', path: '/api/push/join', body: { protocol: 1 }, headers: fromB(), setHost: false });
  assert.equal(res.status, 403, 'no remote mode: the Tailscale host is not let in at all');
});

test('/api/senders/code needs the key cookie, and gives the line for the other Mac', async (t) => {
  const { base, boardHome } = await startA(t, 'senders-lock', { localLock: true });
  assert.equal((await send(base, 'POST', '/api/senders/code', {})).status, 401);
  const key = fs.readFileSync(path.join(boardHome, 'local-key'), 'utf8').trim();
  const res = await send(base, 'POST', '/api/senders/code', {}, { cookie: `t3board_key=${key}` });
  assert.equal(res.status, 200);
  const { code, minutes, command } = res.json();
  assert.equal(minutes, 10);
  assert.ok(command.endsWith(`/bin/t3-board send on https://${A_REMOTE.host} ${code}`));
  assert.ok(command.startsWith('mkdir -p ~/.t3-board/sender-app && curl -fsSL https://'));
  // The push door itself needs no cookie (B has none), only its token.
  const joined = await push(base, 'join', { code });
  assert.equal(joined.status, 200, joined.text);
  const token = joined.json().token;
  assert.equal((await push(base, 'rows', { version: 'v1', rows: [bRow(1)] }, { token })).status, 200);
  assert.equal((await send(base, 'DELETE', `/api/senders/${MAC_B.id}`, undefined)).status, 401, 'stop showing needs the key too');
  assert.equal((await send(base, 'DELETE', `/api/senders/${MAC_B.id}`, undefined, { cookie: `t3board_key=${key}` })).status, 200);
  assert.equal((await push(base, 'rows', { version: 'v2', rows: [] }, { token })).status, 401, 'stopped: B is told it was removed');
});

test('merge: B\'s rows carry machine B, sit in B\'s T3 project by folder or a folder project of B, and the local copy wins', async (t) => {
  const dir = tempDir(t, 'merge-claude');
  const claude = buildClaudeFixture(dir);
  const remote = fakeRemote({ environmentId: MAC_B.id, name: 'Test Mac B (T3 Code)' });
  remote.projects = () => [{ id: 'p-b-app', title: 'app', workspaceRoot: '/work/test-mac-b', pinned: false }];
  const { base } = await startA(t, 'merge', { remotes: [remote], claudeHome: claude.home });
  for (let tries = 0; tries < 300 && !(await getJson(base, '/api/state')).threads.some((thread) => thread.source === 'claude'); tries += 1) await sleep(10);
  const token = await joinB(base);
  const events = await openEvents(base);
  t.after(() => events.close());
  const duplicate = bRow(9, { id: `claude:${claudeIds.cli}`, claude: { sessionId: claudeIds.cli, cwd: '/work/test-mac-b/app' }, title: 'B says it is mine' });
  const rows = [bRow(1, { cwd: '/work/test-mac-b/app' }), bRow(2, { cwd: '/elsewhere/notes' }), duplicate];
  assert.equal((await push(base, 'rows', { version: 'v1', rows }, { token })).status, 200);
  assert.ok(await events.waitFor(changed('t3')), 'a push sends "changed"');

  const state = await getJson(base, '/api/state');
  const one = threadOf(state, `claude:${bSession(1)}`);
  assert.deepEqual(one.machine, { id: MAC_B.id, name: 'Test Mac B (T3 Code)', local: false });
  assert.equal(one.source, 'claude');
  assert.equal(one.projectId, 'p-b-app', 'B\'s T3 project whose folder holds the chat');
  assert.equal(one.asOf, null, 'fresh');
  assert.equal(one.openUrl, `claude://resume?session=${bSession(1)}`);
  assert.equal(one.claude.resume, `cd '/work/test-mac-b/app' && claude --resume ${bSession(1)}`);
  const two = threadOf(state, `claude:${bSession(2)}`);
  assert.equal(two.projectId, `claude-project:${MAC_B.id}:/elsewhere/notes`);
  const project = state.projects.find((item) => item.id === two.projectId);
  assert.equal(project.machineId, MAC_B.id);
  assert.equal(project.source, 'claude');
  const mine = threadOf(state, `claude:${claudeIds.cli}`);
  assert.equal(mine.machine.local, true, 'the copy on this Mac wins');
  assert.notEqual(mine.title, 'B says it is mine');
  const b = state.machines.find((machine) => machine.id === MAC_B.id);
  assert.equal(b.name, 'Test Mac B (T3 Code)');
  assert.deepEqual(Object.keys(b.claude), ['ok', 'lastSeenAt', 'error', 'state', 'chats']);
  assert.deepEqual([b.claude.ok, b.claude.state, b.claude.chats], [true, 'sending', 2], 'the copy on this Mac is not counted for B');
  const here = state.machines[0];
  assert.deepEqual([here.claude.state, here.claude.ok, here.claude.chats], ['local', true, shownClaudeIds.length]);
  assert.deepEqual(b.settle, { ok: false, why: 'Test Mac B (T3 Code)\'s sender cannot settle yet: on that Mac run t3-board send update' }, 'no wait said it can');
  assert.equal(state.machines.filter((machine) => machine.id === MAC_B.id).length, 1, 'one entry for B');
});

test('a sender without T3 Code gets its own computer entry; stale rows are aged and say as of when', async (t) => {
  const dir = tempDir(t, 'stale-senders');
  let now = Date.now();
  const senders = openSenders({ home: dir, clock: () => now });
  const { base } = await startA(t, 'stale', { senders, clock: () => now });
  const token = await joinB(base);
  await push(base, 'rows', { version: 'v1', rows: [bRow(1, { runStatus: 'running', liveRunStatus: 'running' })] }, { token });
  let state = await getJson(base, '/api/state');
  assert.equal(threadOf(state, `claude:${bSession(1)}`).status, 'working');
  const entry = state.machines.find((machine) => machine.id === MAC_B.id);
  assert.deepEqual({ ...entry, refreshedAt: null, claude: { ...entry.claude, lastSeenAt: null } },
    { id: MAC_B.id, name: 'Test Mac B', local: false, ok: true, error: null, refreshedAt: null, expiresAt: null, claude: { ok: true, lastSeenAt: null, error: null, state: 'sending', chats: 1 }, claudeOnly: true });
  assert.deepEqual(state.machines[0].claude, { ok: null, lastSeenAt: null, error: null, state: 'off', chats: 0, why: 'switched off on this Mac (T3_BOARD_NO_CLAUDE=1)' });

  now += 11 * 60_000;
  senders.check();
  state = await getJson(base, '/api/state');
  const aged = threadOf(state, `claude:${bSession(1)}`);
  assert.equal(aged.status, 'idle', 'nothing pulses as working while B is quiet');
  assert.match(aged.asOf, ISO);
  const stale = state.machines.find((machine) => machine.id === MAC_B.id);
  assert.equal(stale.ok, false);
  assert.equal(stale.claude.ok, false);
  assert.equal(stale.claude.state, 'stale');
  assert.match(stale.claude.error, /^last heard \d{2}:\d{2}$/);
  assert.ok(state.warnings.some((line) => /^Test Mac B: its Claude Code chats were last heard at \d{2}:\d{2} \(asleep or offline\?\); showing what was read then\.$/.test(line)), state.warnings.join('\n'));
});

test('another Mac\'s Claude Code chat settles and unsettles on this board; B is never asked', async (t) => {
  const actions = fakeActions();
  const { base } = await startA(t, 'b-settle', { actions });
  const token = await joinB(base);
  const now = Date.now();
  const first = bRow(1, { now });
  const quiet = bRow(2, { now, minutesAgo: 40 * 24 * 60 });
  quiet.settledOverride = 'settled';
  quiet.settledAt = new Date(now - 10 * 86_400_000).toISOString();
  assert.equal((await push(base, 'rows', { version: 'v1', rows: [first, quiet] }, { token })).status, 200);
  const one = `claude:${bSession(1)}`;
  const two = `claude:${bSession(2)}`;
  assert.deepEqual(await organizeOk(base, [one], 'settle'), { action: 'settle', done: [one], failed: [] });
  await organizeOk(base, [two], 'unsettle');
  let state = await getJson(base, '/api/state');
  assert.deepEqual([threadOf(state, one).section, threadOf(state, one).claude.settle], ['settled', 'settled']);
  assert.deepEqual([threadOf(state, two).section, threadOf(state, two).claude.settle], ['active', 'open']);
  // B sends again (its rows replace the last ones in full): the marks still apply.
  assert.equal((await push(base, 'rows', { version: 'v2', rows: [first, quiet] }, { token })).status, 200);
  state = await getJson(base, '/api/state');
  assert.equal(threadOf(state, one).section, 'settled');
  assert.equal(threadOf(state, two).section, 'active');
  // Activity on B after the settle (B's own clock, compared with B's own clock): open again.
  assert.equal((await push(base, 'rows', { version: 'v3', rows: [bRow(1, { now: now + 60_000 }), quiet] }, { token })).status, 200);
  assert.equal(threadOf(await getJson(base, '/api/state'), one).section, 'active');
  assert.deepEqual(actions.calls, []);
  for (const action of ['rename', 'pin']) assert.equal((await send(base, 'POST', '/api/threads/organize', { ids: [one], action, title: 'x' })).status, 400);
});

test('A restarts while B sleeps: B\'s unread T3 Code and its sender are one computer, with one warning', async (t) => {
  const dir = tempDir(t, 'sender-remote-link');
  let now = Date.now();
  const clock = () => now;
  const home = path.join(dir, 'senders');
  const awake = fakeRemote({ environmentId: MAC_B.id, name: 'Test Mac B (T3 Code)' });
  const first = await startA(t, 'link-awake', { senders: openSenders({ home, clock }), remotes: [awake], clock });
  const token = await joinB(first.base);
  assert.equal((await push(first.base, 'rows', { version: 'v1', rows: [bRow(1)] }, { token })).status, 200);
  assert.equal((await getJson(first.base, '/api/state')).machines.filter((machine) => machine.id === MAC_B.id).length, 1);
  await first.server.close();

  // The board starts again while B sleeps: B's T3 Code was never read, so its id is not known yet.
  now += 11 * 60_000;
  const asleep = fakeRemote({ environmentId: null, name: 'Test Mac B (T3 Code)', ok: false });
  const second = await startA(t, 'link-asleep', { senders: openSenders({ home, clock }), remotes: [asleep], clock });
  const state = await getJson(second.base, '/api/state');
  const bs = state.machines.filter((machine) => machine.name.startsWith('Test Mac B'));
  assert.equal(bs.length, 1, JSON.stringify(state.machines));
  assert.equal(bs[0].id, MAC_B.id, 'the id its chats carry');
  assert.equal(bs[0].ok, false);
  assert.equal(bs[0].claude.ok, false);
  assert.equal(bs[0].claudeOnly, undefined);
  const lines = state.warnings.filter((line) => line.startsWith('Test Mac B'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /no answer/);
  const chat = state.threads.find((thread) => thread.id === `claude:${bSession(1)}`);
  assert.deepEqual(chat.machine, { id: MAC_B.id, name: 'Test Mac B (T3 Code)', local: false });
});

test('chat contents: the panel asks through B\'s open wait, with `before`; a timeout gives the saved copy or an error', async (t) => {
  const dir = tempDir(t, 'detail-senders');
  let now = Date.now();
  const senders = openSenders({ home: dir, clock: () => now, detailMs: 300 });
  const { base } = await startA(t, 'detail', { senders });
  const token = await joinB(base);
  await push(base, 'rows', { version: 'v1', rows: [bRow(1), bRow(2)] }, { token });
  const id = `claude:${bSession(1)}`;

  // B answers: the newest page, then an older one.
  for (const before of [null, 2000]) {
    const waiting = push(base, 'wait', { version: 'v1' }, { token });
    const panel = get(base, `/api/threads/${enc(id)}${before === null ? '' : `?before=${before}`}`);
    const asked = (await waiting).json();
    assert.equal(asked.want.length, 1);
    assert.deepEqual({ sessionId: asked.want[0].sessionId, before: asked.want[0].before }, { sessionId: bSession(1), before });
    const answer = await push(base, 'detail', { reqId: asked.want[0].reqId, sessionId: bSession(1), before, detail: bDetail(1, { text: before ? 'older' : 'newest' }) }, { token });
    assert.equal(answer.status, 200, answer.text);
    const detail = (await panel).json();
    assert.equal(detail.elsewhere, true);
    assert.equal(detail.readFrom, 'Test Mac B');
    assert.equal(detail.canPage, true);
    assert.match(detail.readAt, ISO);
    assert.equal(detail.timeline[0].text, `${before ? 'older' : 'newest'} 1.0`);
    assert.equal(detail.thread.id, id);
  }

  // No answer in time: the saved newest page, with a note.
  const quiet = await getJson(base, `/api/threads/${enc(id)}`);
  assert.equal(quiet.timeline[0].text, 'newest 1.0');
  assert.match(quiet.elsewhereNote, /^Test Mac B did not answer \(asleep or offline\?\); showing what was read at \d{2}:\d{2}$/);
  assert.equal(quiet.canPage, false);
  // Nothing saved for chat 2: the error line.
  const none = await getJson(base, `/api/threads/${enc(`claude:${bSession(2)}`)}`);
  assert.equal(none.elsewhereError, 'no answer: is Test Mac B awake and online?');
  assert.deepEqual(none.timeline, []);

  // Stale: the saved copy at once, with when it was read.
  now += 2 * 60_000;
  senders.check();
  const started = Date.now();
  const saved = await getJson(base, `/api/threads/${enc(id)}`);
  assert.ok(Date.now() - started < 250, 'a stale Mac is not waited for');
  assert.equal(saved.timeline[0].text, 'newest 1.0');
  assert.match(saved.readAt, ISO);
  assert.match(saved.elsewhereNote, /did not answer/);
});

test('viewer: this Mac, B by its Tailscale address, or unknown', async (t) => {
  const { base, fixture } = await startA(t, 'viewer', { selfIps: ['100.70.0.1'] });
  await joinB(base);
  const viewer = async (forwarded) => (await request(base, { path: '/api/state', headers: { host: A_REMOTE.host, 'tailscale-user-login': A_REMOTE.ownerLogin, 'x-forwarded-for': forwarded }, setHost: false })).json().viewer;
  assert.deepEqual((await getJson(base, '/api/state')).viewer, { machineId: fixture.environmentId });
  assert.deepEqual(await viewer('100.70.0.1'), { machineId: fixture.environmentId }, 'this Mac through its own Tailscale address');
  assert.deepEqual(await viewer(B_IP), { machineId: MAC_B.id });
  assert.deepEqual(await viewer('100.99.0.9'), { machineId: null });
});

test('the board restarts with the same home: B\'s rows and token are still there', async (t) => {
  const dir = tempDir(t, 'restart');
  const fixture = buildFixture(path.join(dir, 't3'));
  const boardHome = path.join(dir, 'board');
  const options = { port: 0, t3Home: fixture.t3Home, boardHome, noIntegrations: true, pollMs: 25, remote: A_REMOTE };
  const first = await startServer(options);
  const token = await joinB(first.url);
  assert.equal((await push(first.url, 'rows', { version: 'boot-1', rows: [bRow(1), bRow(2)] }, { token })).status, 200);
  await first.close();
  const second = await startServer(options);
  t.after(() => second.close());
  const state = await getJson(second.url, '/api/state');
  assert.deepEqual(state.threads.filter((thread) => thread.machine.id === MAC_B.id).map((thread) => thread.id).sort(), [`claude:${bSession(1)}`, `claude:${bSession(2)}`].sort());
  const wait = await push(second.url, 'wait', { version: 'boot-2' }, { token });
  assert.equal(wait.status, 200);
  assert.deepEqual(wait.json(), { resend: true }, 'another version: B sends its rows again');
});

// ---------- Settle on another Mac, carried out there by its sender (a stand-in B drives the push door) ----------

/** A board with B's T3 Code read (a stand-in) and B let in as a sender; B's rows pushed, so its waits are held. */
async function boardWithFarB(t, name, { rows = [farRow('far-1'), farRow('far-2')], organizeMs = 2000, organizeRunMs = 2000, waitMs = 3000, clock = Date.now, ...server } = {}) {
  const dir = tempDir(t, `${name}-senders`);
  const remote = fakeRemote({ environmentId: MAC_B.id, name: 'Test Mac B', rows });
  const senders = openSenders({ home: dir, clock, waitMs, organizeMs, organizeRunMs });
  const started = await startA(t, name, { remotes: [remote], senders, clock, ...server });
  const token = await joinB(started.base);
  assert.equal((await push(started.base, 'rows', { version: 'v1', rows: [bRow(1)] }, { token })).status, 200);
  return { ...started, remote, senders, token };
}

/** B's wait, as its sender sends it: with `can` and its T3 Code's state when given. Resolves with the answer. */
async function waitOfB(base, token, extra = { can: ['organize'], t3: { ok: true, error: null } }) {
  const res = await push(base, 'wait', { version: 'v1', ...extra }, { token });
  assert.equal(res.status, 200, res.text);
  return res.json();
}

const farState = async (base) => (await getJson(base, '/api/state')).machines.find((machine) => machine.id === MAC_B.id);

test('Settle on another Mac: queued on its sender\'s wait, carried out there, answered per id; its list is read again', async (t) => {
  const { base, token, remote } = await boardWithFarB(t, 'far-settle');
  assert.equal((await farState(base)).settle.ok, false, 'no wait has said it can yet');
  // A wait that says it can: held, since nothing waits for it.
  const first = waitOfB(base, token);
  await sleep(50);
  assert.deepEqual((await farState(base)).settle, { ok: true, why: null });
  const organizing = sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1', 'far-2'], action: 'settle' });
  const answer = await first;
  assert.equal(answer.organize.length, 1);
  const job = answer.organize[0];
  assert.deepEqual([job.action, job.ids], ['settle', ['far-1', 'far-2']]);
  assert.match(job.reqId, /^[0-9a-f]{24}$/);
  // B answers: one done, one refused with T3 Code's words, and an id it was never asked about (ignored).
  const posted = await push(base, 'organize', { reqId: job.reqId, done: ['far-1', 'far-9'], failed: ['far-2'], reasons: { 'far-2': 'still running background commands' } }, { token });
  assert.equal(posted.status, 200, posted.text);
  assert.deepEqual(await organizing, { action: 'settle', done: ['far-1'], failed: ['far-2'], reasons: { 'far-2': 'still running background commands' } });
  assert.ok(remote.refreshes >= 1, 'B\'s T3 Code list was asked for again at once');
  assert.ok(remote.refreshArgs.every((options) => options?.fresh === true), 'a read that started before the change does not count');
  // The same answer twice is refused: the request is gone.
  assert.equal((await push(base, 'organize', { reqId: job.reqId, done: ['far-1'] }, { token })).status, 410);
  // An answer that says it could not run at all fails every id with that reason.
  const second = waitOfB(base, token);
  await sleep(30);
  const again = sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'unsettle' });
  const job2 = (await second).organize[0];
  assert.equal(job2.action, 'unsettle');
  assert.equal((await push(base, 'organize', { reqId: job2.reqId, done: ['far-1'], error: 'T3 Code did not answer' }, { token })).status, 200);
  assert.deepEqual(await again, { action: 'unsettle', done: [], failed: ['far-1'], reasons: { 'far-1': 'T3 Code did not answer' } });
});

test('Settle on another Mac: never picked up in time fails as asleep or offline, and is not handed out later', async (t) => {
  // B's last wait ran out and no new one came: the job waits on the queue.
  const { base, token, remote } = await boardWithFarB(t, 'far-timeout', { organizeMs: 300, waitMs: 60 });
  assert.deepEqual(await waitOfB(base, token), {});
  const before = remote.refreshes;
  const result = await sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'settle' });
  assert.deepEqual(result, { action: 'settle', done: [], failed: ['far-1'], reasons: { 'far-1': 'Test Mac B did not answer (asleep or offline?)' } });
  assert.equal(remote.refreshes, before, 'nothing reached B: nothing to read again');
  assert.deepEqual(await waitOfB(base, token, { can: ['organize'], t3: { ok: true, error: null }, version: 'v0' }), { resend: true });
  // An answer for a request that is gone is refused, and still reads B's list (it may have happened there).
  assert.equal((await push(base, 'organize', { reqId: 'a'.repeat(24), done: ['far-1'] }, { token })).status, 410);
  assert.equal(remote.refreshes, before + 1);
});

test('Settle on another Mac: once B has the job, its slow answer (past the pick-up time) is still the answer', async (t) => {
  // B's sender may take a while: a token from `t3`, the call, the revoke, maybe behind another call.
  const { base, token } = await boardWithFarB(t, 'far-slow', { organizeMs: 200, organizeRunMs: 3000 });
  const held = waitOfB(base, token);
  await sleep(30);
  const organizing = sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'settle' });
  const job = (await held).organize[0];
  await sleep(500);
  assert.equal((await push(base, 'organize', { reqId: job.reqId, done: ['far-1'] }, { token })).status, 200);
  assert.deepEqual(await organizing, { action: 'settle', done: ['far-1'], failed: [] });
});

test('Settle on another Mac: B has the job but never answers: says so (not asleep), and a late answer is still taken', async (t) => {
  const { base, token, remote } = await boardWithFarB(t, 'far-late', { organizeMs: 200, organizeRunMs: 300 });
  const held = waitOfB(base, token);
  await sleep(30);
  const result = await sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'settle' });
  assert.deepEqual(result, { action: 'settle', done: [], failed: ['far-1'], reasons: { 'far-1': 'Test Mac B got it but has not answered yet; it may still happen there: look again in a minute' } });
  const job = (await held).organize[0];
  const before = remote.refreshes;
  assert.equal((await push(base, 'organize', { reqId: job.reqId, done: ['far-1'] }, { token })).status, 200, 'no "no such request" on B for a job it was given');
  assert.equal(remote.refreshes, before + 1, 'it happened there: read again');
  assert.equal((await push(base, 'organize', { reqId: job.reqId, done: ['far-1'] }, { token })).status, 410, 'once only');
});

test('Settle on another Mac: an old sender, a stale one, or T3 Code down there is refused before asking', async (t) => {
  let now = Date.now();
  const { base, token, senders } = await boardWithFarB(t, 'far-ready', { clock: () => now, waitMs: 400 });
  // A wait that says nothing about what it can: an older sender.
  const plain = waitOfB(base, token, {});
  await sleep(30);
  const old = await sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'settle' });
  assert.match(old.reasons['far-1'], /^Test Mac B's sender cannot settle yet: on that Mac run t3-board send update$/);
  // A wait that says it can, but T3 Code there is not running.
  const down = waitOfB(base, token, { can: ['organize', 'launch-rockets'], t3: { ok: false, error: 'T3 Code is not running' } });
  assert.deepEqual(await plain, {}, 'a new wait ends the older one');
  await sleep(30);
  const state = await farState(base);
  assert.deepEqual(state.settle, { ok: false, why: 'Test Mac B: T3 Code is not running' });
  assert.deepEqual((await sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action: 'settle' })).reasons, { 'far-1': 'Test Mac B: T3 Code is not running' });
  assert.deepEqual(senders.list()[0].can, ['organize'], 'only known capabilities are kept');
  // Quiet for a minute: stale.
  now += 2 * 60_000;
  senders.check();
  assert.deepEqual((await farState(base)).settle, { ok: false, why: 'Test Mac B did not answer (asleep or offline?)' });
  assert.deepEqual((await sendOk(base, 'POST', '/api/threads/organize', { ids: ['far-2'], action: 'unsettle' })).reasons, { 'far-2': 'Test Mac B did not answer (asleep or offline?)' });
  await down;
});

test('Settle on another Mac mixed with this Mac\'s sessions and Claude Code chats: each part done its own way', async (t) => {
  const actions = fakeActions();
  const { base, token } = await boardWithFarB(t, 'far-mixed', { actions });
  const held = waitOfB(base, token);
  await sleep(30);
  const chat = `claude:${bSession(1)}`;
  const organizing = sendOk(base, 'POST', '/api/threads/organize', { ids: [ids.ready, 'far-1', chat], action: 'settle' });
  const job = (await held).organize[0];
  assert.deepEqual(job.ids, ['far-1'], 'only B\'s T3 Code sessions go to B');
  assert.equal((await push(base, 'organize', { reqId: job.reqId, done: ['far-1'] }, { token })).status, 200);
  assert.deepEqual(await organizing, { action: 'settle', done: [ids.ready, 'far-1', chat], failed: [] });
  assert.deepEqual(actions.calls, [{ ids: [ids.ready], action: 'settle' }]);
  assert.equal(threadOf(await getJson(base, '/api/state'), chat).section, 'settled', 'the chat got the board\'s own mark');
});

test('Settle on another Mac: other actions, and more than 50 of its sessions at once, are refused', async (t) => {
  const many = Array.from({ length: 51 }, (_, i) => farRow(`far-${i + 1}`));
  const { base, token } = await boardWithFarB(t, 'far-refused', { rows: many, waitMs: 1000 });
  const held = waitOfB(base, token);
  await sleep(30);
  for (const action of ['rename', 'pin', 'unpin', 'retitle', 'send']) {
    const res = await send(base, 'POST', '/api/threads/organize', { ids: ['far-1'], action, title: 'x' });
    assert.equal(res.status, 400, action);
  }
  const res = await send(base, 'POST', '/api/threads/organize', { ids: many.map((row) => row.id), action: 'settle' });
  assert.equal(res.status, 400);
  assert.match(res.json().error, /at most 50 sessions of Test Mac B at once/);
  const send50 = await send(base, 'POST', '/api/threads/send', { ids: ['far-1'], message: 'hello' });
  assert.equal(send50.status, 400, 'writing to it stays refused');
  // Nothing was queued for B: its held wait ends empty.
  assert.deepEqual(await held, {});
  // The organize door takes 64 KB at most.
  assert.equal((await push(base, 'organize', { reqId: 'x', pad: 'x'.repeat(70 * 1024) }, { token })).status, 413);
  assert.equal((await push(base, 'organize', { reqId: 'x' })).status, 401, 'no token, no door');
});
