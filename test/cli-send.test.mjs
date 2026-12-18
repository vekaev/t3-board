// `t3-board send …` end to end with stand-ins: launchctl, security (the Keychain) and curl are small scripts in a
// temp folder, HOME is a temp folder, and "the board" is a fake answering in this process. Nothing real is loaded,
// stored or called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAC_B } from './senderfixture.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 't3-board');
const TOKEN = 'T'.repeat(20) + 'k'.repeat(23);

function stub(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return file;
}

/** A temp HOME with stand-ins; `run(args)` runs the CLI there. */
function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 't3-board-cli-send-'));
  t.after(async () => {
    fs.rmSync(path.join(root, 'loaded'), { force: true }); // ends the stand-in agent first
    await new Promise((resolve) => setTimeout(resolve, 400));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const home = path.join(root, 'home');
  const boardHome = path.join(home, '.t3-board');
  const stubs = path.join(root, 'stubs');
  const t3Home = path.join(root, 't3');
  fs.mkdirSync(stubs, { recursive: true });
  fs.mkdirSync(path.join(t3Home, 'userdata'), { recursive: true });
  fs.writeFileSync(path.join(t3Home, 'userdata', 'environment-id'), `${MAC_B.id}\n`);
  const log = path.join(root, 'calls.log');
  // launchctl: remembers "loaded". Loading it starts a stand-in agent that, like the real one, keeps writing a new
  // lastOkAt (every 0.2 s, while loaded) as the board answers. "enable" takes 1.2 s, as on a busy Mac: wait-first
  // then starts more than a second after the load, and must still see an answer.
  stub(stubs, 'launchctl', `echo "launchctl $*" >> "${log}"
case "$1" in
  print) [ -f "${root}/loaded" ] ;;
  bootstrap) touch "${root}/loaded"; mkdir -p "$T3_BOARD_HOME"
    ( while [ -f "${root}/loaded" ] && [ -d "$T3_BOARD_HOME" ]; do
        printf '{"target":"x","lastOkAt":"%s","lastError":null,"rows":3,"protocol":1,"removed":false}' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" > "$T3_BOARD_HOME/sender-state.tmp" && mv -f "$T3_BOARD_HOME/sender-state.tmp" "$T3_BOARD_HOME/sender-state.json"
        sleep 0.2
      done ) > /dev/null 2>&1 &
    ;;
  bootout) rm -f "${root}/loaded" ;;
  enable) sleep 1.2 ;;
  *) exit 0 ;;
esac`);
  // security: one item, kept in a file.
  const keychain = path.join(root, 'keychain');
  const security = stub(stubs, 'security', `echo "security $*" >> "${log}"
case "$1" in
  -i) cat > "${keychain}" ;;
  find-generic-password) [ -f "${keychain}" ] || exit 44; sed -n 's/.* -w "\\(.*\\)"$/\\1/p' "${keychain}" ;;
  delete-generic-password) rm -f "${keychain}" ;;
esac`);
  // curl: the board's answer to /api/senders/code is whatever ${root}/code-answer holds.
  stub(stubs, 'curl', `echo "curl $*" >> "${log}"
for arg in "$@"; do case "$arg" in */api/senders/code) cat "${root}/code-answer"; exit 0 ;; esac; done
exit 0`);
  const env = {
    HOME: home,
    T3_BOARD_HOME: boardHome,
    T3_HOME: t3Home,
    T3_BOARD_ROOT: REPO,
    T3_BOARD_MACHINE_NAME: MAC_B.name,
    T3_BOARD_SECURITY: security,
    T3_BOARD_TAILSCALE: '/usr/bin/false',
    T3_BOARD_SEND_WAIT_S: '5',
    PATH: `${stubs}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
  };
  const run = (args) => new Promise((resolve) => {
    execFile(CLI, args, { env, timeout: 30_000 }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }));
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return { root, home, boardHome, keychain, env, run, calls };
}

/** A stand-in for the board's push door: join (one code) and leave. */
async function fakeBoard(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      seen.push({ path: req.url, headers: req.headers, body: parsed });
      res.setHeader('content-type', 'application/json');
      if (req.url === '/api/push/join' && parsed.code === 'ABCD-EFGH') res.end(JSON.stringify({ token: TOKEN, board: { name: 'Board Mac' } }));
      else if (req.url === '/api/push/join') { res.statusCode = 403; res.end(JSON.stringify({ error: 'this code is wrong, used or too old: copy a new command from the board' })); }
      else if (req.url === '/api/push/leave') res.end(JSON.stringify({ ok: true }));
      else { res.statusCode = 404; res.end('{}'); }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

test('send on lets this Mac in, stores the token in the Keychain only, loads the agent; status and off', async (t) => {
  const box = sandbox(t);
  const board = await fakeBoard(t);

  const on = await box.run(['send', 'on', board.url, 'ABCD-EFGH']);
  assert.equal(on.code, 0, on.stderr);
  assert.match(on.stdout, /Joined Board Mac/);
  assert.match(on.stdout, /Sending 3 Claude Code chats to Board Mac\./);
  assert.ok(!on.stdout.includes(TOKEN) && !on.stderr.includes(TOKEN), 'the token is never printed');

  const join = board.seen.find((call) => call.path === '/api/push/join');
  assert.deepEqual(join.body.machine, MAC_B, 'B is known by its T3 Code environment id');
  assert.equal(join.body.protocol, 1);
  assert.equal(join.headers['x-t3-board'], '1');
  assert.equal(join.headers.origin, undefined);

  assert.match(fs.readFileSync(box.keychain, 'utf8'), new RegExp(`add-generic-password -U -s "t3-board-sender" -a "${board.url}" -w "${TOKEN}"`));
  assert.ok(!box.calls().includes(TOKEN), 'the token goes to the Keychain on stdin, never in the arguments');

  const config = path.join(box.boardHome, 'sender.json');
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(config, 'utf8'));
  assert.equal(saved.target, board.url);
  assert.deepEqual(saved.machine, MAC_B);
  assert.deepEqual(saved.board, { name: 'Board Mac' });
  assert.ok(!fs.readFileSync(config, 'utf8').includes(TOKEN));

  const plist = fs.readFileSync(path.join(box.home, 'Library', 'LaunchAgents', 'com.t3-board.sender.plist'), 'utf8');
  assert.match(plist, /<string>[^<]*server\/sender\.mjs<\/string>\s*<string>run<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
  assert.match(plist, /<key>ThrottleInterval<\/key><integer>30<\/integer>/);
  assert.match(plist, new RegExp(`<key>T3_BOARD_HOME</key><string>${box.boardHome}</string>`));
  assert.ok(!plist.includes('ELECTRON_RUN_AS_NODE'), 'Node itself runs it here');
  assert.match(box.calls(), /launchctl bootstrap gui\/\d+ .*com\.t3-board\.sender\.plist/);

  const status = await box.run(['send', 'status']);
  assert.equal(status.code, 0, status.stderr);
  assert.match(status.stdout, /sender: on \(com\.t3-board\.sender\)/);
  assert.match(status.stdout, new RegExp(`sending to: Board Mac \\(${board.url.replace(/[.]/g, '\\.')}\\) as Test Mac B`));
  assert.match(status.stdout, /chats sent: 3/);
  assert.match(status.stdout, /last answer: \d+ s ago/);

  const doctor = await new Promise((resolve) => execFile(process.execPath, [path.join(REPO, 'server', 'sender.mjs'), 'doctor'], { env: box.env }, (error, stdout) => resolve(stdout)));
  assert.match(doctor, /^ok {3}sender: sending to Board Mac, answered \d+ s ago\n$/);

  const off = await box.run(['send', 'off']);
  assert.equal(off.code, 0, off.stderr);
  assert.match(off.stdout, /no longer sent to Board Mac/);
  const leave = board.seen.find((call) => call.path === '/api/push/leave');
  assert.equal(leave.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!fs.existsSync(box.keychain), 'the Keychain item is dropped');
  assert.match(box.calls(), /launchctl bootout gui\/\d+\/com\.t3-board\.sender/);
  assert.ok(fs.existsSync(path.join(box.boardHome, 'sender.plist.off')));
  assert.ok(!fs.existsSync(path.join(box.home, 'Library', 'LaunchAgents', 'com.t3-board.sender.plist')));
  assert.ok(!fs.existsSync(config) && fs.existsSync(`${config}.off`));

  const after = await box.run(['send', 'status']);
  assert.match(after.stdout, /sender: off/);
  assert.match(after.stdout, /sending: off/);
});

test('send on with a wrong code says why and installs nothing', async (t) => {
  const box = sandbox(t);
  const board = await fakeBoard(t);
  const on = await box.run(['send', 'on', board.url, 'WRONG-CODE']);
  assert.notEqual(on.code, 0);
  assert.match(on.stderr, /this code is wrong, used or too old/);
  assert.ok(!fs.existsSync(path.join(box.home, 'Library', 'LaunchAgents', 'com.t3-board.sender.plist')));
  assert.ok(!fs.existsSync(box.keychain));
  assert.ok(!fs.existsSync(path.join(box.boardHome, 'sender.json')));

  const usage = await box.run(['send', 'on', 'https://board.example.ts.net']);
  assert.notEqual(usage.code, 0);
  assert.match(usage.stderr, /usage: t3-board send on https:/);
  const bad = await box.run(['send', 'on', 'http://board.example.ts.net', 'ABCD-EFGH']);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /give the board's address like https:/);
});

test('send on with a wrong code while already sending loads the old agent again', async (t) => {
  const box = sandbox(t);
  const board = await fakeBoard(t);
  assert.equal((await box.run(['send', 'on', board.url, 'ABCD-EFGH'])).code, 0);
  const plist = path.join(box.home, 'Library', 'LaunchAgents', 'com.t3-board.sender.plist');
  const before = fs.readFileSync(plist, 'utf8');

  const again = await box.run(['send', 'on', board.url, 'USED-CODE']);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /this code is wrong, used or too old/);
  assert.match(again.stderr, /still sending as before/);
  assert.ok(fs.existsSync(path.join(box.root, 'loaded')), 'the agent that was sending is loaded again');
  assert.equal(fs.readFileSync(plist, 'utf8'), before, 'its file is the same');
  const status = await box.run(['send', 'status']);
  assert.match(status.stdout, /sender: on \(com\.t3-board\.sender\)/);
});

test('send code on the board\'s Mac prints the line for the other Mac, or why there is none', async (t) => {
  const box = sandbox(t);
  fs.mkdirSync(box.boardHome, { recursive: true });
  fs.writeFileSync(path.join(box.boardHome, 'local-key'), `${'a'.repeat(64)}\n`, { mode: 0o600 });
  const command = 'mkdir -p ~/.t3-board/sender-app && curl -fsSL https://codeload.github.com/x/y | tar -xz -C ~/.t3-board/sender-app --strip-components 1 && ~/.t3-board/sender-app/bin/t3-board send on https://board.example.ts.net ABCD-EFGH';
  fs.writeFileSync(path.join(box.root, 'code-answer'), JSON.stringify({ code: 'ABCD-EFGH', minutes: 10, command }));
  const ok = await box.run(['send', 'code']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /Run this in Terminal on the other Mac \(valid 10 minutes, once\):/);
  assert.ok(ok.stdout.includes(command));
  assert.match(box.calls(), /curl .*-b t3board_key=a{64} .*\/api\/senders\/code/);

  fs.writeFileSync(path.join(box.root, 'code-answer'), JSON.stringify({ error: 'remote mode is off, so the other Mac could not reach this board' }));
  const off = await box.run(['send', 'code']);
  assert.notEqual(off.code, 0);
  assert.match(off.stderr, /remote mode is off/);
});
