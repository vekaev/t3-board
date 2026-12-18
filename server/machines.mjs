// The other computers the board reads: their addresses live in <boardHome>/machines.json,
// their access tokens in the macOS Keychain (service "t3-board", account = the address).
//
//   node server/machines.mjs list
//   node server/machines.mjs add <address> --token-file <file> [--name "Name"]
//   node server/machines.mjs remove <address>
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanMachineUrl } from './t3remote.mjs';

const SERVICE = 't3-board';
// Tests point this at a stand-in (test/cli-send.test.mjs); the real Keychain otherwise.
const SECURITY = process.env.T3_BOARD_SECURITY || '/usr/bin/security';
const MAX_MACHINES = 8;

function fileOf(boardHome) {
  return path.join(boardHome, 'machines.json');
}

/** `[{ url, name }]`; a missing or broken file is an empty list (broken: with a warning). */
export function loadMachines(boardHome) {
  const file = fileOf(boardHome);
  if (!fs.existsSync(file)) return { machines: [], warning: null };
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const seen = new Set();
    const machines = [];
    for (const item of Array.isArray(saved) ? saved : []) {
      const url = cleanMachineUrl(item?.url);
      if (!url || seen.has(url) || machines.length >= MAX_MACHINES) continue;
      seen.add(url);
      machines.push({ url, name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : null });
    }
    return { machines, warning: null };
  } catch {
    return { machines: [], warning: 'machines.json could not be read, so no other computers are shown.' };
  }
}

function saveMachines(boardHome, machines) {
  fs.mkdirSync(boardHome, { recursive: true });
  const temp = `${fileOf(boardHome)}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(machines, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, fileOf(boardHome));
}

/** The token for an address, or null. Read at each use, so a new token needs no restart. */
export function keychainToken(url, service = SERVICE) {
  return new Promise((resolve) => {
    execFile(SECURITY, ['find-generic-password', '-s', service, '-a', url, '-w'], { timeout: 5000 }, (error, stdout) => {
      resolve(error ? null : String(stdout).trim() || null);
    });
  });
}

// Through `security -i` and its stdin, so the secret never shows in the process list.
export function storeToken(service, account, secret) {
  return new Promise((resolve, reject) => {
    if ([service, account, secret].some((value) => typeof value !== 'string' || /["\\\n\r]/.test(value))) {
      reject(new Error('the token or the address has characters that cannot be stored'));
      return;
    }
    const child = spawn(SECURITY, ['-i'], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('the Keychain refused the token'))));
    child.stdin.end(`add-generic-password -U -s "${service}" -a "${account}" -w "${secret}"\n`);
  });
}

export function dropToken(service, account) {
  try { execFileSync(SECURITY, ['delete-generic-password', '-s', service, '-a', account], { stdio: 'ignore' }); } catch { /* none stored */ }
}

export async function addMachine(boardHome, { url, name = null, token }) {
  const clean = cleanMachineUrl(url);
  if (!clean) throw new Error('give the address like https://name.tailnet.ts.net');
  const secret = String(token ?? '').trim();
  if (secret.length < 20) throw new Error('that does not look like an access token');
  const { machines } = loadMachines(boardHome);
  const rest = machines.filter((machine) => machine.url !== clean);
  if (rest.length >= MAX_MACHINES) throw new Error(`at most ${MAX_MACHINES} other computers`);
  await storeToken(SERVICE, clean, secret);
  saveMachines(boardHome, [...rest, { url: clean, name: name ? String(name).trim().slice(0, 60) : null }]);
  return clean;
}

export function removeMachine(boardHome, url) {
  const clean = cleanMachineUrl(url);
  const { machines } = loadMachines(boardHome);
  saveMachines(boardHome, machines.filter((machine) => machine.url !== clean));
  if (clean) dropToken(SERVICE, clean);
}

/** This computer's name as the owner knows it ("Anna's MacBook Pro"). */
export function localMachineName() {
  try {
    const name = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 3000 }).trim();
    if (name) return name.slice(0, 60);
  } catch { /* not macOS, or not allowed */ }
  return os.hostname().replace(/\.local$/, '').slice(0, 60);
}

async function main(argv) {
  const boardHome = process.env.T3_BOARD_HOME || path.join(os.homedir(), '.t3-board');
  const [command, address, ...rest] = argv;
  const option = (flag) => (rest.includes(flag) ? rest[rest.indexOf(flag) + 1] : null);
  if (command === 'list') {
    const { machines } = loadMachines(boardHome);
    for (const machine of machines) console.log(`${machine.url}${machine.name ? `  (${machine.name})` : ''}  token: ${(await keychainToken(machine.url)) ? 'saved' : 'MISSING'}`);
    if (machines.length === 0) console.log('No other computers.');
  } else if (command === 'add' && address && option('--token-file')) {
    const token = fs.readFileSync(option('--token-file'), 'utf8');
    console.log(`Added ${await addMachine(boardHome, { url: address, name: option('--name'), token })}. Restart the board to read it.`);
  } else if (command === 'remove' && address) {
    removeMachine(boardHome, address);
    console.log('Removed. Restart the board.');
  } else {
    console.error('usage: machines.mjs list | add <address> --token-file <file> [--name "Name"] | remove <address>');
    process.exitCode = 2;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => { console.error(`Could not do that: ${error.message}`); process.exitCode = 1; });
}
