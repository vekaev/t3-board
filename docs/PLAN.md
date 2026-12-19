# Plan

What the board does today, what is still open, and ideas for later. How it works is in `docs/ARCHITECTURE.md`;
how to run it is in `README.md`. This repo is public: entries here name features and decisions, never people,
machines, accounts or private conversations.

## Built

- **Sessions, all in one place.** Every T3 Code session on this Mac, read from T3 Code's database (read-only),
  with its status, last activity, pull requests (live state from `gh`), Linear tickets (from `linear`) and preview
  links posted by CI. Sessions from another computer through its T3 Code API with a read-only token.
- **List and board.** A sortable list (activity, created, title, status, project, tag, reminder, priority; both
  directions), sections by computer, project, tag or status; a Kanban board by status, own columns or tag.
- **Tags with subtags.** A session can carry several; drag onto a tag to add one. Colours and emoji guessed from
  the name, both changeable.
- **Session panel.** Title, project, branch, status, link chips (PRs, tickets, preview), Open / Today / Settle,
  priority, reminder, tags, stage, notes, where it stands, the conversation.
- **Today.** A stack worked one at a time (sessions, Linear tickets, to-dos), subtasks to any depth (the + on a row,
  Tab / Shift+Tab, drag onto the lower part of a task), a pool to pull from, and a new T3 Code session for a task in
  a chosen project and model. A long title or hint shows in full, on as many lines as it needs.
- **Actions in T3 Code.** Settle / Unsettle, rename, pin, send a message, start a session; through T3 Code's own API
  or `t3` command, never its files. New titles after the 3rd run, off until switched on.
- **Mac app.** Its own window and Dock icon, no browser and no pairing on this Mac; uses the running board or starts its own;
  links go to the default browser. After a restart it waits for the login item instead of taking its port. Updates itself from this repo's releases after checking an Ed25519 signature.
  Board Address… shows the board of another Mac over Tailscale (https only, paired once with a code).
- **Three ways to open it.** The Mac app (download from the releases), any browser at http://127.0.0.1:3774, or
  the page installed from Chrome or Safari; Settings → App in the Dock offers the app's download next to the install.
- **Phone layout.** The whole board in a phone's browser over Tailscale, or added to the Home Screen: tabs at the
  bottom, the session as a page of its own, menus as sheets, a long press for the menu, no dragging.
- **Made for agents.** `AGENTS.md`, `bin/t3-board setup` / `doctor` / `pair --approve`, "Copy for your agent" on
  every problem the board shows, and a bug button that starts a T3 Code session to fix the bug and open a PR.
- **Claude Code sessions.** The Claude Code sessions on this Mac (`~/.claude/projects`, read-only, not the ones T3
  Code ran) in the same lists with a small Claude mark; titles, archived, scheduled runs and side sessions from the
  Claude app's own list; forks and side sessions nested; a click opens the session in the Claude app; Open keeps them
  30 days. Not yet: a mark on search hits, searching inside transcripts.
- **Claude Code chats from the other Mac** (asked 2026-12-18: "I have two MacBooks but I don't see it on my other
  Mac"). The other Mac runs a small sender that only calls out to the board over Tailscale: one line pasted from
  Settings → Other computers, a one-time code. Its chats show with that Mac's name, and while it sleeps they stay, marked
  "as of 14:02", with what was read last. A click opens a Claude Code chat only on the Mac it lives on; from the other
  Mac the board says "On <Mac>" and offers "Copy resume command". The conversation is read from that Mac when the
  panel opens ("Load earlier" too). "Stop showing" removes it.
- **Settle a Claude Code chat** (asked 2026-12-18: "why I can't settle it or archive"). Settle went only through T3
  Code, which does not know these chats, and the board never writes Claude Code's files. Now Settle and Unsettle work
  for Claude Code chats (this Mac's and the other Mac's) from every place that offers them (menu, panel, phone, the bar
  for many, `e`), also mixed with T3 Code sessions; the mark is kept in the board's own data. New activity in a settled
  chat brings it back to Open by itself. Unsettle keeps a chat open that was archived in the Claude app or quiet for a
  month, until it is archived again or quiet for another month. Rename, pin and send stay with Claude Code.
- **Claude Code in the health list, and Settle for the other Mac's sessions** (asked 2026-12-18: "add in health that
  Claude Code is connected to this device"; "I cannot [settle] because it says it's running on a different device",
  by ear). The status list now has a Claude Code line under every computer: how many chats this Mac shows (or off and
  why), "sending" for the other Mac, amber when it went quiet, and "not connected" with the join command
  for a computer whose chats do not come in (a phone says to do it from that Mac's browser); the left bar's computers
  say the same. Settle and Unsettle now work for the other Mac's T3 Code sessions: the board hands them to that Mac's
  sender, which asks its own T3 Code (a two-minute token, revoked after), so this Mac holds no write access there.
  Without a sender, or while it sleeps, the button is greyed out and says why. Not yet tried on two real Macs.
- **Safety.** 127.0.0.1 only, a key cookie for the API, pairing for other browsers, no cross-site access, secrets
  masked in previews and in bug reports.

## Open

- **Claude Code chats from the other Mac, and Settle there**: built, not yet tried on two real Macs (the 20 s wait
  through Tailscale, the Keychain from the login item, T3 Code's runtime, Settle and Unsettle of the other Mac's
  sessions through its sender with T3 Code's two-minute token). See "Built".
- **Keep this Mac reachable** (asked 2026-12-17: "sometimes I lose connection to T3 Code and Tailscale and can't
  get access from my other MacBook"; "an auto checker for the liveness of T3 Code and Tailscale"; "never turn off,
  only if it dies", on battery). Why it dropped: the Mac slept on battery after one idle minute or with the lid
  closed. Building `t3-board keepawake on`: no idle sleep while it runs, and every minute Tailscale, T3 Code and the
  board are brought back; the lid needs a root setting, done by hand.
- Reminders when no board window is open (today they show only while the page or app is open).
- Masking of titles and branch names in what the remote door returns; shorter paths in `/api/state`.
- An MCP endpoint on the board server, read-only tools first.
- A Developer ID signature for the Mac app, so it opens without right-click → Open.

## Owner decides later

- **"Open on <other Mac>" from the board's Mac** for that Mac's Claude Code chats: an `open` field in the sender's
  wait answer and a new action on that Mac. Today the panel offers "Copy resume command" there instead.

## Ideas for later

- More actions from the board (snooze, archive); writing a Linear ticket's status back.
- Tuning priority: the "deadline is close" window (48 hours), whether a passed deadline rings like a reminder.
