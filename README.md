<div align="center">

<img src="docs/icon.png" width="112" alt="T3 Board icon" />

# T3 Board

**Every T3 Code session on one page.**

A local board for everything your agents are doing in T3 Code: which session needs you, which is stuck, which has a
pull request waiting, and what you work on next. Tags, a list, a Kanban board and a Today stack, with each session's
pull requests, Linear tickets and preview links. A native Mac app over a small local server: no account, nothing
leaves your Mac.

[![Mac app](https://img.shields.io/badge/Mac%20app-native-F05138?style=flat-square&logo=apple&logoColor=white)](#get-started)
[![macOS](https://img.shields.io/badge/macOS%2013%2B-universal-000000?style=flat-square&logo=apple&logoColor=white)](#get-started)
[![Node](https://img.shields.io/badge/Node-24%2B-3C873A?style=flat-square&logo=nodedotjs&logoColor=white)](#get-started)
[![T3 Code](https://img.shields.io/badge/T3%20Code-read--only-2B66E0?style=flat-square)](#the-read-only-promise)
[![Agents](https://img.shields.io/badge/agents-install%20%26%20fix-F36C24?style=flat-square)](AGENTS.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-3a3a3a?style=flat-square)](LICENSE)
[![Status: early](https://img.shields.io/badge/status-early-F36C24?style=flat-square)](#status)

</div>

![T3 Board: the list with a session open](docs/screenshots/list.png)

<p align="center">
  <img src="docs/screenshots/today.png" width="49%" alt="Today: a stack of tasks with subtasks, and a pool of sessions and tickets" />
  <img src="docs/screenshots/board.png" width="49%" alt="The board: sessions in columns by status" />
</p>

<sub>Screenshots on invented data (`node dev/mock-server.mjs`).</sub>

## Features

- **Every session, its state at a glance.** Needs you, asked you, stuck, failed, working, in review, waiting, limit
  hit: worked out from T3 Code's own data, with the question it asks or the reason it stopped.
- **Tags with subtags, a list and a board.** A session can carry several tags; drag it onto one. Sort by activity,
  priority or deadline, group by computer, project, tag or status, or see it all as a Kanban board.
- **Today.** A stack of tasks worked one at a time: sessions, your Linear tickets or plain to-dos, with subtasks to
  any depth (Tab / Shift+Tab, or drag onto a task). Start a new T3 Code session for a task, in the project and model
  you pick.
- **Pull requests, tickets, previews.** Live PR state from `gh` (checks, reviews, conflicts), Linear tickets from
  `linear`, and the preview links CI posted, on every row and at the top of the session panel.
- **Act without switching.** Open in T3 Code, Settle, rename, pin, send the agent a ready message, set a priority, a
  deadline or a reminder, and write notes and a next step per session.
- **A Mac app that updates itself.** Its own window and Dock icon, no browser, no pairing; links go to your default
  browser. Release copies check the GitHub releases and update in place, with a signature check.
- **A bug button that fixes bugs.** Describe what went wrong (the bug icon at the bottom left), paste or drop
  screenshots (drop one anywhere on the board to start a report): a new T3 Code session in the board's own code gets them with the page's recent errors and the
  server's last log lines, finds
  the cause, fixes it with a test and opens a pull request.
- **Claude Code sessions too.** The sessions Claude Code keeps on this Mac (`~/.claude/projects`, read only) show in
  the same lists with a small orange mark: status, the question it asks, pull requests, subagents and the
  conversation. Not the ones T3 Code ran (those are listed already) nor scheduled runs. Settle and Unsettle work for
  them as for any session, kept in the board's own data (Claude Code is not changed; new activity in a settled chat
  brings it back); they cannot be renamed, pinned or sent to from the board. A click opens them in the Claude app
  (`claude://resume`), with the app's own titles, and the ones archived there count as settled. "Copy resume command" puts `cd '<folder>' && claude --resume <id>` on the
  clipboard for a terminal.
- **Made for agents.** Ask Claude Code or Codex to install it: `AGENTS.md`, `bin/t3-board setup` and `doctor` do the
  rest, and every problem the board shows comes with a "Copy for your agent" request.

## Get started

Three ways to open it; they share the same board and data:

| | How | Good for |
|---|---|---|
| **Mac app** | download [T3-Board.zip](https://github.com/vekaev/t3-board/releases/latest/download/T3-Board.zip), unzip into Applications | its own window, no pairing, links in your default browser, updates itself |
| **Any browser** | open http://127.0.0.1:3774 (`bin/t3-board open` lets the browser in) | a quick look, or from another Mac over Tailscale |
| **Installed page** | Chrome: Install T3 Board in the address bar; Safari: File → Add to Dock | an app window without the Mac app |

The Mac app starts the board itself while it is open. For the browser and the installed page the server has to run:
`bin/t3-board setup` below runs it at login (or keep the Mac app open).

**Ask your agent** (Claude Code, Codex…): *"install T3 Board from github.com/vekaev/t3-board"*. It follows
[`AGENTS.md`](AGENTS.md) and asks you only for logins.

**The Mac app**, from the latest release (needs Node 24):

```bash
curl -fsSLO https://github.com/vekaev/t3-board/releases/latest/download/T3-Board.zip
ditto -x -k T3-Board.zip ~/Applications && open ~/Applications/"T3 Board.app"
```

It is signed ad hoc: the first time, right-click it → Open. It checks for new versions every six hours (T3 Board →
Check for Updates…).

**From source**, with the server running at login:

```bash
git clone https://github.com/vekaev/t3-board && cd t3-board
bin/t3-board setup          # login item, this browser let in, then what is missing
mac/build.sh --install      # the Mac app, built here (needs Xcode's command line tools)
```

Optional extras: Linear tickets need [`linear`](https://github.com/schpet/linear-cli) (`brew install
schpet/tap/linear`, then `linear auth login`); live pull request state needs `gh auth login`. `bin/t3-board doctor`
says what is set up.

| Command | What it does |
|---|---|
| `bin/t3-board setup` | first install: login item, this browser let in, then the checks |
| `bin/t3-board doctor` | what works and what is missing, with the fix for each |
| `bin/t3-board open` | open the board in the browser (starts the server when needed) |
| `bin/t3-board pair --approve <id>` | let in the page whose "Copy for your agent" request names that id |
| `bin/t3-board pair --copy` | a one-time code for another browser, put on the clipboard |
| `bin/t3-board start` · `stop` · `status` · `logs` | the server |
| `bin/t3-board install` · `uninstall` | run it at login, or stop doing so (your data stays) |
| `mac/build.sh --install` | build the Mac app into `~/Applications` (`--zip`: a zip to hand over) |
| `mac/release.sh 0.2.0 notes.md` | publish a release that installed apps update to |

Settings, all optional, as environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3774` | port on 127.0.0.1 |
| `T3_HOME` | `~/.t3` | where T3 Code keeps its data |
| `T3_BOARD_HOME` | `~/.t3-board` | where the board keeps its own data |
| `T3_BOARD_NO_INTEGRATIONS` | not set | `1` = never call `linear` or `gh` |
| `T3_BOARD_NO_ACTIONS` | not set | `1` = switch every action off, so the board changes nothing in T3 Code |

## For AI agents

[`AGENTS.md`](AGENTS.md) tells an agent how to install the board, let a browser in and fix what it reports, without
ever handling the board's key. On the page, the pairing screen, the Linear and GitHub warnings and the status list
each have a **Copy for your agent** button: a ready request with the real paths, to paste into Claude Code or Codex.

## Your data

| What | Where |
|---|---|
| T3 Code's sessions | `~/.t3/userdata/statev2.sqlite`, read only |
| Your tags, columns, notes, next actions, reminders, hidden sessions, the Today stack, tickets attached by hand, settled Claude Code chats | `~/.t3-board/board.json` |
| The last 10 earlier versions of that file | `~/.t3-board/backups/` |
| What Linear and GitHub last said | `~/.t3-board/cache/` |
| Server logs | `~/.t3-board/logs/` |
| Another Mac's Claude Code chats (the list, and the newest page of up to 50 chats, kept 30 days) | `~/.t3-board/pushed/` (one folder per Mac: `rows.json`, `details/`); "Stop showing" in Settings deletes that Mac's folder |
| Which other Macs may send them (a hash of each one's token, never the token) | `~/.t3-board/senders.json` |
| On a Mac that sends its chats: where to, and how the last send went | that Mac's `~/.t3-board/sender.json`, `sender-state.json` and `logs/sender.log`; its token in the login keychain, `t3-board-sender`; `send off` removes the token |
| View settings (theme, open view, panel width) | the browser or the app, for this page only |
| The Mac app's update signing key (release builds only) | the publisher's login keychain, `t3-board-update-key` |

Nothing is ever deleted for good: a deleted tag or note is only marked as deleted in `board.json`.

## The read-only promise

- T3 Code's database is opened read-only. No code writes the database, and the `t3` command is never used to read.
- The database file itself is never written. SQLite keeps a small lock file next to it (`statev2.sqlite-shm`) that every reader marks while it reads; that is all.
- Linear and GitHub are only read. The board never creates, edits or comments.
- Claude Code's transcripts (`~/.claude/projects/*/*.jsonl`) are only read, never written. Settling a Claude Code chat is the board's own mark in `board.json`.
- What changes something in T3 Code goes through T3 Code itself, never its files: **Settle / Unsettle**, **rename**, **pin**, **send to the agent** and **start a session**, by its own API or its `t3` command, as when you do it there. For an API call the board gets an access token that lasts two minutes at most and is revoked right after; nothing is stored. New titles after a session's 3rd run are off until you switch them on.
- If T3 Code changes its database in an update, the board shows a warning and whatever it can still read. It does not crash.

## Safety

- The server listens on `127.0.0.1` only and refuses requests made for any other host name.
- Other websites cannot read or change anything: every change needs a header only this page sends, and no cross-site access is allowed.
- Message previews are masked: anything that looks like a key, token or password is shown as `••••`.

## Open it from another Mac (optional)

The board can answer one person on your Tailscale network: you.

1. On the Mac that runs the board: `tailscale serve --bg --https=443 http://127.0.0.1:3774`
2. Save `~/.t3-board/remote.json` with this Mac's Tailscale name and your Tailscale login:
   `{ "host": "<this-mac>.<your-tailnet>.ts.net", "ownerLogin": "<your login>" }`
3. Restart the board (`bin/t3-board stop`, then `start`), and open `https://<this-mac>.<your-tailnet>.ts.net/` on the other Mac.

Or use the Mac app on the other Mac: T3 Board → Board Address…, type that address, Open. It pairs once with a code
(`bin/t3-board pair` on the Mac that runs the board) and opens links in that Mac's default browser. Board Address… →
Use This Mac goes back to its own board.

Any other login, and any device without one, gets a refusal. Who came is written to `~/.t3-board/remote-access.log`. To switch it off: delete `remote.json` first, then `tailscale serve --https=443 off` (in that order: keep awake, below, puts the address back while `remote.json` is there).

**Keep it reachable.** A Mac that sleeps answers no one. `bin/t3-board keepawake on` keeps this Mac from idle sleep
(also on battery; the screen still turns off) and checks every minute that Tailscale is on, T3 Code is open and the
board answers, bringing back what stopped; what it cannot fix (a Tailscale login) comes as a notification.
While it is on, Tailscale switched off is switched on again and a quit T3 Code is reopened (the installed
build, Nightly or release; `T3_KEEPAWAKE_T3_APP` names another). `bin/t3-board keepawake status` shows the last
check, `off` switches it off. Closing the lid still puts the Mac to
sleep; to stay awake with the lid closed too: `sudo pmset -a disablesleep 1` (back: `0`).

## Sessions from another computer (optional)

The board can also list the sessions of a T3 Code on another computer, and says on which computer each session lives.

1. On the other computer: T3 Code → Settings → Sharing & access → switch on **Tailscale HTTPS**.
2. On the other computer, in Terminal, make a read-only access token and copy it:
   `~/.t3/bin/t3 auth session issue --scope orchestration:read --ttl 30d --label "t3-board" --token-only`
3. On the computer that runs the board, save the token in a file, then:
   `node server/machines.mjs add https://<other-mac>.<your-tailnet>.ts.net --token-file <file>` and delete the file.
4. Restart the board.

The token is kept in the macOS Keychain. It can only read. For those sessions the board shows status, pull requests and tickets; it does not show their conversations, and the token never changes anything there. Settle and Unsettle of those sessions work from the board only when that computer also runs the sender (next section): the sender does it there, through that Mac's own T3 Code. Without it, the Settle button is greyed out and says why. `node server/machines.mjs list` shows the saved computers, `remove <address>` forgets one. To end the access for good, revoke the token on the other computer (`t3 auth session list`, then `t3 auth session revoke <id>`).

## Show another Mac's Claude Code chats (optional)

The board reads Claude Code chats from the Mac it runs on. To show another Mac's too, that Mac runs a small sender
that only calls out to the board over Tailscale (needs "Open it from another Mac" above). On the board's Mac run
`bin/t3-board send code` (or use Settings → Other computers), then paste the one line it prints into Terminal on the
other Mac, within 10 minutes. It fetches the sender, lets that Mac in once and keeps sending; it needs Node 24 or
T3 Code on that Mac. Its chats then show with that Mac's name, and stay readable from what was read last while it
sleeps. On that Mac the command lives in `~/.t3-board/sender-app` (it is not on the PATH there):
`~/.t3-board/sender-app/bin/t3-board send status` shows what it sends, `… send off` stops it. "Stop showing" in the
board's Settings removes it from the board.

The sender also settles and unsettles that Mac's T3 Code sessions when you press Settle on the board: the board
passes the request on through the sender's open connection, and the sender asks its own T3 Code (a token made for that
one call, two minutes at most, revoked right after; one line per request in its log). It does nothing else. A sender
installed before this needs `… send update` on that Mac.

The status list (the "Live" mark in the top bar) has a Claude Code line under every computer: "Claude Code: 12 chats"
for this Mac (or "off" and why), "sending, last heard 10s ago" for a Mac that sends, amber "last heard 14:02 (asleep
or offline?)" when it went quiet, and "not connected" with the join command for a computer whose chats do not come in
(on a phone: do that from that Mac's browser). The left bar's Computers list shows the same in its tooltips.

## Keyboard shortcuts

| Key | What it does |
|---|---|
| `j` / `↓`, `k` / `↑` | next, previous session |
| `←` / `→` | previous or next column (board) |
| `Enter` | open the detail panel |
| `o` | open the session in T3 Code |
| `/` | search |
| `t` (or `m`) | tags |
| `p` | priority and deadline |
| `w` | add to Today |
| `n` | new note |
| `r` | remind me to check |
| `e` | settle or unsettle (a Claude Code chat: on the board) |
| `g` then `l` | list |
| `g` then `b` | board |
| `Esc` | close the menu, selection or panel |
| `?` | show this list |

A click on a session opens it in T3 Code and shows it in the detail panel; Cmd-click only shows it in the panel. Settings → "Click on a session" changes that: T3 Code only, or the panel only. The arrows next to "T3 Board" (or `⌘[` and `⌘]`) go back and forward through the views you visited. Option-click adds one to the selection, Shift-click selects a range. Drag sessions onto a tag, or between your own columns on the board.

## Tests

```sh
npm test
```

The tests build a small copy of T3 Code's database in a temp folder. They never read `~/.t3` or `~/.t3-board`.

## Docs

[`AGENTS.md`](AGENTS.md) install and fix, for agents · [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) rules, data
and the JSON API · [`docs/PLAN.md`](docs/PLAN.md) what is done and what is next · `dev/mock-server.mjs` the page on
invented data (port 3791).

## Status

Early, used daily by its author. Contributions welcome: see [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

MIT, see [`LICENSE`](LICENSE).
