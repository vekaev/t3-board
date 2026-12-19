# T3 Board, for agents

T3 Board is a local page (http://127.0.0.1:3774) for every T3 Code session on a Mac: tags, a list, a Kanban
board, a Today stack, pull requests and Linear tickets. It reads T3 Code's database read-only and runs as a
login item. People usually ask an agent to install it or to fix what the page reports, so this file says how.

## Install it for someone

1. Needs a Mac with T3 Code (opened at least once) and Node 24 or newer (`node -v`; else `brew install node`).
2. Clone the repo where they keep code (for example `~/t3-board`) and run, from that folder:

   ```sh
   bin/t3-board setup
   ```

   It installs the login item (starts at login, restarts if it stops), opens the board in the default browser
   already let in, and prints the checks. It asks no questions.
3. Read the check lines. `ok` needs nothing. For each `fix` line, do what it says; the optional ones are
   Linear tickets (`linear`) and live pull request state (`gh`). Run `bin/t3-board doctor` again to confirm.
4. Give them the Mac app (next section): it opens the board in its own window with no browser and no pairing.

## The Mac app

The release copy updates itself; prefer it:

```sh
curl -fsSL -o /tmp/T3-Board.zip https://github.com/vekaev/t3-board/releases/latest/download/T3-Board.zip
ditto -x -k /tmp/T3-Board.zip ~/Applications && open ~/Applications/"T3 Board.app"
```

Or build it from this checkout (that copy never updates itself):

```sh
mac/build.sh --install     # builds "T3 Board.app" and puts it in ~/Applications
```

Needs Xcode's command line tools (`xcode-select --install`). The app uses the board already running (the
login item from `setup`; when it is starting, it waits up to 30 s for it, and it hands the port back to it later if it had to start its own copy) or starts its own copy of the server while it is open, and lets itself in with the
board's key file: no pairing code. Links open in the default browser. It is signed ad hoc: on a Mac that did not
build it, right-click → Open the first time. Updates: T3 Board → Check for Updates… (also every six hours);
publishing one is `mac/release.sh <version> notes.md` on the publisher's Mac (it holds the signing key).

**The board of another Mac.** When the board runs on another Mac that is reachable over Tailscale (README, "Open it
from another Mac"), the app can show that board instead: T3 Board → Board Address…, type
`https://<that-mac>.<tailnet>.ts.net`, Open. The app then starts no server here; the board's page asks for a pairing
code once (make one on the board's Mac with `bin/t3-board pair`, or approve the page's request there with
`bin/t3-board pair --approve <id>`), and the app stays paired after that. Links still open in this Mac's default
browser. Board Address… → Use This Mac goes back. Only https addresses are taken, and none on this Mac (127.0.0.1,
localhost): the app's key cookie for this Mac's board would reach them.

## Letting a browser in (the page says "This browser has no key for the board yet")

The board answers only browsers that were let in once. The page's **Copy a request for your agent** gives you a
request id; approve it and the page lets itself in within seconds, nothing to paste:

```sh
bin/t3-board pair --approve <id>
```

Without an id, make a code instead, in the board's folder:

```sh
bin/t3-board pair --copy
```

It puts a one-time code on the clipboard (valid 10 minutes, once). Tell the person to paste it into the page's
code field: a pasted code lets the browser in at once. For their default browser, `bin/t3-board open` lets it
in directly with no code.

## Linear and GitHub

- `linear` is github.com/schpet/linear-cli: `brew install schpet/tap/linear`. Logging in needs a Linear
  personal API key (Linear → Settings → Security & access → Personal API keys). Ask the person to make one;
  never create keys yourself. Pass it on stdin so it stays out of shell history and the chat:
  `linear auth login` and let them paste it, or `printf '%s' "$KEY" | linear auth login`.
  Check: `linear team list --json --no-input`.
- `gh`: `brew install gh`, then `gh auth login` (they finish it in the browser). Check: `gh auth status`.
  `doctor` also names each GitHub organization that refuses the account (two-factor rules, SSO): its pull requests
  do not show until the person fixes that in their GitHub settings; logging in again does not help.
- The board notices within about a minute; or `bin/t3-board stop && bin/t3-board start`.

## T3 Code's `t3` command

Settle, rename, send to the agent and start a session go through T3 Code's own `t3` command. The board looks
in `~/.t3/bin/t3` (T3 Code Nightly installs it there), then on the PATH. Reading sessions works without it.

## Another Mac's Claude Code chats (the sender)

The board's Mac shows another Mac's Claude Code chats when that Mac runs the sender (`server/sender.mjs`; see
"Claude Code chats from another Mac" in `docs/ARCHITECTURE.md`). It needs remote mode on the board's Mac.

- **Install**: on the board's Mac, `bin/t3-board send code` prints one line (valid 10 minutes, once). Run that line in
  Terminal on the other Mac. It ends with "Sending N Claude Code chats to <board>".
- **Check, on the other Mac**: `~/.t3-board/sender-app/bin/t3-board send status` (last answer, chats sent, last
  problem) and `… doctor` (one `sender` line); its log is `~/.t3-board/logs/sender.log`.
- **Fix**: "removed" means the board stopped showing it (or it joined again elsewhere): copy a new line from the board
  and run it. "update the sender": `… send update`. No answer: is the board's Mac awake and both on Tailscale as the
  board's owner? "install Node 24": `brew install node`, or install T3 Code (its runtime is used).
- **Settle for that Mac's T3 Code sessions** is carried out there by the sender (only Settle and Unsettle, through
  that Mac's own T3 Code). Greyed out on the board? Its tooltip says why: "does not send to this board yet" → install
  the sender as above; "did not answer" → wake that Mac; "cannot settle yet" → `… send update` there; a T3 Code error →
  open T3 Code on that Mac. Each request is one `organize:` line in its `sender.log`.
- **Stop**: `… send off` on that Mac, or "Stop showing" in the board's Settings.

## A bug report from the bug button

A session that starts with "Bug report from T3 Board's bug button" runs in a git worktree of this repo. Reproduce
first (`npm test`, or `node dev/mock-server.mjs` and a headless browser for the page), fix it with a test that
fails before the fix, then push a branch and open a pull request against this repo's origin. Test only on the
fixtures and invented data.

## This repo is public

Never commit names, emails, machine names, network addresses, tokens, keys, real session titles or real tickets;
tests and screenshots use invented data. Run `dev/privacy-check` before every push (it also reads the maintainer's
private list of personal details when present). `docs/PLAN.md` names features and decisions only, never people or
private conversations. See `CONTRIBUTING.md`.

## Maintainers: commits and merges

Commits in this repo use the neutral identity (`git config user.name vekaev`, `user.email
54939386+vekaev@users.noreply.github.com` in the checkout). Merge a pull request locally (`git merge --no-ff`,
then push) instead of the merge button or `gh pr merge`: GitHub stamps its own merges with the account's profile
name.

## Never

- Put the board's key (`~/.t3-board/local-key`) in a URL, a message or a log. Pairing codes are the way in.
- Write to T3 Code's files under `~/.t3`. The board only reads them.
- Delete `~/.t3-board`: it holds the person's tags, notes and stack (`board.json`, with backups).

## Working on the code

Read `docs/ARCHITECTURE.md` (rules, data, API) and `docs/PLAN.md` first. `npm test` runs every test on a
made-up copy of T3 Code's data; `node dev/mock-server.mjs` serves the page with invented data on port 3791.
No dependencies, no build step.
