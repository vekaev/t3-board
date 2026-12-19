# t3-board architecture

A local page for all T3 Code sessions: folders, list, Kanban, preview, notes. One Node process, no build step, no npm dependencies.

```
browser (public/, Preact + htm, no build)
   |  GET /api/state, /api/threads/:id, /api/search     POST/PATCH/DELETE own data
   |  GET /api/events (SSE: "changed")
server/server.mjs  (127.0.0.1:3774 only)
   |-- server/t3db.mjs          read-only reader of ~/.t3/userdata/statev2.sqlite
   |-- server/derive.mjs        pure rules: status, lane, stuck, needs-me, labels, masking
   |-- server/store.mjs         OUR data: ~/.t3-board/board.json (folders, notes, stages)
   |-- server/integrations.mjs  Linear (linear CLI) + GitHub (gh CLI), cached, optional
   |-- server/t3actions.mjs     the one thing we ask T3 Code to change: settle / unsettle
   |-- server/t3remote.mjs      sessions on another computer, through its T3 Code API (read-only token)
   |-- server/machines.mjs      which other computers: <home>/machines.json + tokens in the Keychain
   |-- server/claudecode.mjs    Claude Code sessions on this Mac: read-only reader of ~/.claude/projects/*/*.jsonl
   |-- server/claudesettle.mjs  Settle / Unsettle for Claude Code chats: the board's own mark (pure rules)
   |-- server/senders.mjs       Claude Code chats another Mac sends: tokens, join codes, cleaning, <home>/pushed/
   ^
   |  POST /api/push/* (token; through tailscale serve only)
server/sender.mjs  (on the other Mac, LaunchAgent com.t3-board.sender) reads its own ~/.claude and pushes;
   it also settles / unsettles that Mac's own T3 Code sessions when the board asks through its long-poll

server/keepawake.mjs  (its own LaunchAgent com.t3-board.keepawake, not part of the server)
   keeps this Mac reachable: no idle sleep; Tailscale, T3 Code and the board brought back
```

## Rules that must never break

1. **T3 Code's data is read-only.** The database is opened only with `new DatabaseSync(path, { readOnly: true })`. No code path writes to anything under `~/.t3`. No `t3` CLI calls for reading (even `t3 thread list` writes an auth row). A test proves a write attempt throws.
   **The exceptions, asked for by the owner on 2026-11-24: Settle / Unsettle, and the title (Rename, "New title from T3 Code").** New titles by themselves (`server/autotitle.mjs`, every minute in the real server): after a session's 3rd run the board asks for `regenerateTitle` once, only when T3 Code's own `titleRenamed` is not set, `lastTitleRegeneration` and `titleRegeneration` are empty, the 3rd run ended after the rule was switched on (`board.autoTitle.since`), and the board did not ask before (`board.autoTitle.done`). Up to 5 a minute; on this computer only. Settings → Titles switches it (`PUT /api/titles`) and offers the catch-up for older open sessions (`POST /api/titles/catch-up`, 50 at a time); `/api/state` carries `titles: { enabled, waiting }`. Pin and unpin ("Pin in T3 Code", and the pin next to a title, which shows Unpin on hover) send `thread.pin` / `thread.unpin`. Sending a message ("Send to the agent…", `POST /api/threads/send`) runs T3 Code's own `t3 thread send <id> -` with the text on stdin (never in the arguments), one call per session, local sessions only; T3 queues it as the next turn of a busy session and interrupts nothing. The ready messages live in `board.prompts` (`PUT /api/prompts`; null = the page's defaults in `public/lib/prompts.js`: `/situation`, `/resolve-pr-comments` and `/council`, the owner's own skills from ~/agent-tools). A click on one sends it at once; the server rewrites a leading `/command` to `$command` for a Codex session (`commandFor`, by its model name). Renaming sends `thread.metadata.update` with `title` (one session, at most 200 characters) or `regenerateTitle: true` (T3 Code writes the title itself), through the same short-lived token and WebSocket as settling. `server/t3actions.mjs` asks T3 Code to do it through T3's own WebSocket API (`orchestration.dispatchCommand` with `thread.settle` / `thread.unsettle`), exactly what T3's own Settle sends. For each call it mints an access token with `t3 auth session issue --scope orchestration:operate --ttl 2m`, uses it once and revokes it; nothing is stored. Only listed sessions are accepted, at most 50 per call, one call at a time. No other action may be added to that file without the owner asking for it. Settling in T3 also closes that session's terminals and runs the project's settle script, if it has one.
   What "read-only" means for a WAL database (checked with `lsof` and on a WAL copy of the fixture): the database file is held read-only and its bytes never change, and the `-wal` file's bytes never change either. SQLite still opens `-wal` and `-shm` read/write for every reader and marks its read position in `-shm` (the shared lock index), so `lsof` shows mode `u` on those two. `sqlite3 "file:…?mode=ro"` does the same.
2. **Local only.** The server binds `127.0.0.1`. Every request must have a `Host` of `127.0.0.1:<port>` or `localhost:<port>`; anything else gets 403 (DNS rebinding). Every non-GET request must carry header `x-t3-board: 1` and, when an `Origin` header is present, it must be our own origin (CSRF). No CORS headers are ever sent.
   On top of that, every `/api/` request (reads too) is refused with 403 when the browser says it comes from elsewhere: a `Sec-Fetch-Site` other than `same-origin` / `none`, or an `Origin` that is not ours. Tools that send neither header (curl) are let through.
   **Remote mode (off unless configured; asked for by the owner on 2026-11-24 to reach the board from a second Mac).** The server still binds `127.0.0.1` only. `tailscale serve --bg --https=443 http://127.0.0.1:3774` on this Mac is the one way in from the network. A request is remote when its `Host` is exactly the configured name; it is let in only when it carries exactly one `Tailscale-User-Login` header equal to the owner's login (tailscaled removes any copy a client sends and writes the real one; tagged devices get none). A request for the local address that carries any proxy header (`X-Forwarded-*`, `Forwarded`, `Tailscale-*`) is not local and is refused. Two `Host` headers are refused. In remote mode the page's origin is `https://<name>`, and the same header and origin checks apply. Who was let in and who was refused goes to `<T3_BOARD_HOME>/remote-access.log` (one JSON line per caller per hour, mode 600). It must stay an HTTP-mode `tailscale serve`: a TCP forward or any other forwarder to the port would hand out local access. **Lock (since 2026-11-24; for every caller since the security review the same night):** every caller of `/api/`, on this Mac or through Tailscale, must send the cookie `t3board_key`, equal to `<T3_BOARD_HOME>/local-key` (64 hex characters, mode 600, made on first start). A request sent straight to 127.0.0.1 can carry the same `Host` and `Tailscale-User-Login` as one that came through `tailscale serve`, so those headers alone never let anyone in; the login check stays as a second lock for the Tailscale door. A browser gets the cookie with a one-time pairing code: `POST /api/pair/new` (needs the cookie already; `t3-board pair` / `t3-board open` read the key file) makes one, valid 10 minutes and once; `GET /unlock?code=` or `POST /api/pair { code }` (from the locked page) sets the cookie (HttpOnly, SameSite=Strict, a year, `Secure` through Tailscale). Ten wrong codes close pairing for 10 minutes. The key itself is never put in a link. `T3_BOARD_NO_LOCK=1` turns the lock off; tests start the server without it unless they pass `localLock: true`. Known: browsers also send the cookie to other servers on 127.0.0.1 (other ports), and a program running as the owner can read the key file.
   **Other computers (asked for by the owner on 2026-11-24).** The board only ever calls out to them: `GET <address>/.well-known/t3/environment` (no token), `GET /api/orchestration/shell?omitIdleSubagents=1` and `GET /api/auth/session` with `Authorization: Bearer <token>` and `x-t3-orchestration-protocol: 2`. The token has the scope `orchestration:read` only, is made by the owner on that computer, lives in the macOS Keychain (service `t3-board`, account = the address), is read at each call and never reaches the page, the logs or `machines.json`. Nothing is written on the other computer through that token. **The only write path to another Mac goes through its own sender and T3 Code's own API** (asked for on 2026-12-18: "it says it's running on a different device"): Settle and Unsettle of its sessions are handed to that Mac's sender (`server/sender.mjs`) through its long-poll, and the sender runs them there with the unchanged `server/t3actions.mjs` (a 2-minute `orchestration:operate` token minted by that Mac's own `t3` command, used once, revoked). This board never holds a write token for another Mac. Every other action on its sessions (rename, pin, new title, send) stays refused. See "Settle on another Mac" under the sender section. Since 2026-11-24 also: `POST /api/auth/websocket-ticket/rpc` and a WebSocket subscription `orchestration.subscribeShell` (the first chunk is ignored, any later chunk makes the board fetch the list at once, debounced 0.4 s; while it is up the poll runs once a minute; it reopens after 2, 5, 15, 60 s), and `GET /api/orchestration/threads/:id/bounded` when the detail panel opens one of its sessions (`detailFromProjection` maps it to the local detail shape; reasoning and checkpoints left out, text cut and masked like local text; `partial` when older history was not sent; no "Load earlier" for these).
   **The push door (asked for by the owner on 2026-12-18: another Mac's Claude Code chats).** `/api/push/*` is the one
   place that takes calls without the key cookie: the other Mac has none. It is checked before the cookie, and every call
   must be POST, come through the Tailscale door (`caller.remote`; 403 "from another Mac only" otherwise), carry
   `x-t3-board: 1`, carry no `Origin` and no `Sec-Fetch-Site` (no browser can call it), be `application/json` and say
   `protocol: 1` (426 "update the sender" otherwise). Every call but `join` needs `Authorization: Bearer <43 base64url
   characters>`: A hashes it (sha256) and compares it in constant time with each stored hash (at most 8 Macs); unknown
   is 401 `{ removed: true }`, a token used for another Mac's id is 403. **The token is the lock**: the Tailscale check
   there is a second lock only, since a program on this Mac can send the same `Host` and `Tailscale-User-Login` to
   127.0.0.1 (a test documents that such a program with a token gets in). `join` instead needs a one-time code made
   behind the key cookie (`POST /api/senders/code`, 10 minutes, once; 10 wrong codes in 10 minutes close joining). The
   door only stores rows and answers; it starts nothing on this Mac. See "Claude Code chats from another Mac (sender)".
   `organize` (64 KB) takes the same checks: it only answers a Settle / Unsettle this board asked that Mac for.
3. **Previews are masked.** Message text can hold pasted keys. Every text that leaves the server from T3 messages goes through `maskSecrets()`.
4. **Schema drift is survivable.** T3 Code updates nightly. If a query fails, `/api/state` still answers with `warnings: [...]` and whatever could be read; the page shows the warning. No crash loop.
5. **Our store is small and safe.** One JSON file, written atomically (temp file + rename), with a rolling backup of the previous 10 versions. Nothing is hard-deleted: folders and notes get `deletedAt`.
6. Tests never touch the real database or `~/.t3-board`: they build a fixture database in a temp folder and set `T3_BOARD_HOME` / `T3_HOME`.

## Configuration (env)

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `3774` | port on 127.0.0.1 (`0` = any free port, for tests) |
| `T3_HOME` | `~/.t3` | T3 Code home; database is `$T3_HOME/userdata/statev2.sqlite`, environment id is the text of `$T3_HOME/userdata/environment-id` |
| `T3_BOARD_HOME` | `~/.t3-board` | our data: `board.json`, `backups/`, `cache/linear.json`, `cache/github.json` |
| `T3_BOARD_NO_INTEGRATIONS` | unset | `1` = never call `linear` or `gh` |
| `T3_BOARD_NO_ACTIONS` | unset | `1` = Settle / Unsettle are switched off; the board changes nothing in T3 Code |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's home; its sessions are read from `$CLAUDE_CONFIG_DIR/projects` (see "Claude Code sessions") |
| `T3_BOARD_NO_CLAUDE` | unset | `1` = no Claude Code sessions on the board |
| `T3_BOARD_REMOTE_HOST` + `T3_BOARD_OWNER_LOGIN` | unset | remote mode (rule 2): this Mac's Tailscale name and the owner's Tailscale login. Both or neither. The same two values can live in `<T3_BOARD_HOME>/remote.json` as `{ "host", "ownerLogin" }`; the environment wins |
| `T3_BOARD_TAILSCALE` | first of `/usr/local/bin/tailscale`, `/opt/homebrew/bin/tailscale`, the app's binary | the command `tailscale ip` runs with (the board's own addresses for `viewer`; the sender's reported ones) |
| `T3_BOARD_MACHINE_NAME` | the computer name | the sender: the name the board shows for this Mac |
| `T3_BOARD_SECURITY` | `/usr/bin/security` | tests only: a stand-in for the Keychain command (`test/cli-send.test.mjs`) |
| `T3_BOARD_SEND_WAIT_S` | `20` | tests only: how long `send on` waits for the sender's first answer |

## What T3 Code stores (verified 2026-11-24, build 0.1.10-nightly.20261112)

- `orchestration_v2_projection_threads(thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json)`. Payload keys used: `branch`, `worktreePath`, `modelSelection.model`, `pullRequests[]` (`host, repository, number, url, source, snapshot{state,isDraft,checksState,reviewDecision,title,mergeability,mergedAt,closedAt,headBranch,baseBranch,updatedAt,syncedAt}`), `lineage{parentThreadId, relationshipToParent, rootThreadId, sideChat}`, `forkedFrom{type,threadId}`, `settledOverride`, `settledAt`, `snoozedUntil`, `snoozedAt`, `pinnedAt`, `pinOrderKey`, `lastVisitedAt`, `archivedAt`, `createdBy`, `creationSource`.
- Listed threads = `deleted_at IS NULL`, payload `archivedAt` null, `lineage.relationshipToParent` is not `'subagent'`, `lineage.sideChat` is not 1. Forks are listed. (178 listed of 905; 726 are subagent threads.)
- `orchestration_v2_projection_runs(run_id, thread_id, ordinal, status, requested_at, completed_at, payload_json{startedAt, queueHeld})`. Status: queued, preparing, starting, running, waiting, completed, cancelled, failed, interrupted, rolled_back.
- `orchestration_v2_projection_runtime_requests(runtime_request_id, thread_id, node_id, kind, status, created_at)`. Pending question text is on the paired turn item (`turn_items.node_id = runtime_requests.node_id`, type `user_input_request`, payload `$.questions[] = {header, question, options[]{label,description}, multiSelect}`).
- `orchestration_v2_projection_messages(message_id, thread_id, role, created_at, updated_at, payload_json{text, createdBy})`. A user-role row is a real user message only when `$.createdBy` is `'user'` (or absent).
- `orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, node_id, ordinal, type, status, payload_json)`: the timeline; order by `ordinal` inside one thread. Never filter by `type` without `thread_id` (full scan, seconds). Never ship raw payloads (one item is 668 KB).
- `orchestration_v2_projection_turn_item_counts(thread_id, run_key, item_count)`: `sum(item_count)` = item total.
- `orchestration_v2_projection_subagents(thread_id, child_thread_id, status, payload_json{title, progress, workflow{agents[].state}})`.
- `orchestration_v2_projection_provider_turns(thread_id, payload_json{turnTokenUsage{inputTokens, outputTokens}})`.
- `orchestration_v2_message_search`: FTS5 trigram, contentless (`snippet()` is NULL). MATCH needs each token quoted and at least 3 characters: `'"toast" "menu"'`. Join `messages.rowid = search.rowid`, build the snippet from message text.
- `projection_projects(project_id, title, workspace_root, deleted_at, archived_at, pinned_at)`.
- Change signal: `PRAGMA data_version` on a connection that stays open (0.03 ms) rises on every T3 commit.
- `threads.updated_at` is NOT last activity (bulk bumps exist). Last activity = max(latest real user message time, latest run requested/started/completed), falling back to `updated_at`.
- Plans/todo lists: T3 has the table but it is empty for Claude sessions; v1 does not show step progress.
- Open a thread in the desktop app: `t3code://threads/<environmentId>/<encodeURIComponent(threadId)>`. No auth. `http://127.0.0.1:3773/...` needs pairing, so we do not link to it.

Reference queries that were run and timed against the real database (read them before writing SQL):
`board.sql` and `derive.mjs` (thread list + status, 7 ms), `a_all.sql` (last user/assistant text for all threads, 4 ms), `b_conv.sql`/`b_timeline.sql` (timeline), `c_pending.sql` (pending question), `e_fts.sql` (search), `f_runs.sql` (run history, tokens, last error), `sub.sql` (subagents). Paths are given in the build brief; they live outside the repo because they quote private data.

## Derived fields (server/derive.mjs, pure and unit-tested)

**status** (first match wins, mirrors T3's `resolveSidebarThreadStatus`):
1. `approval`: a pending runtime request whose kind is not `user_input`/`auth_refresh`
2. `input`: a pending `user_input` request (even while a run is live)
3. `working`: newest live run is queued (not held), preparing, starting, running or waiting
4. `waiting`: presented run ended (not failed) but the thread has live subagents or pending background items
5. `limited`: presented run failed with error class `usage_limit`; `failed`: presented run failed otherwise
6. `ready`: presented run completed, interrupted, cancelled or rolled_back
7. `idle`: no run at all

Presented run = newest by ordinal that is not a held queued run (`status='queued'` and `$.queueHeld = 1`).

**section** (T3's own shelf): `snoozed` (snoozedUntil in the future) > `settled` (`settledOverride === 'settled'`) > `pinned` (`pinnedAt`) > `active`.

**unread**: status `ready`, `lastVisitedAt` set, and presented run `completedAt > lastVisitedAt`.

**stuck** (`null` or `{reason}`), only for threads that are not settled:
- status `working` and the run was requested more than 60 minutes ago with no turn item newer than 30 minutes: "running with no progress for Xh"
- a queued run older than 60 minutes: "queued for Xh" (held queued runs count; a queued run waiting behind a run that is in flight does not, the rule above watches that one)
- status `failed` / `limited`: "last run failed" / "stopped by the usage limit"
- presented run `interrupted`: "interrupted"
- the last message is a real user message strictly newer than the presented run's request time, no assistant message came after it, and nothing is running: "your last message got no answer" (needs a presented run; a message that started the run has the run's own timestamp and does not count)

Durations are floored and switch to days at 24 h ("queued for 1d"), like `timeLabel`.

**needsMe** (`null` or `{reason, question}`), only for threads that are not settled:
- status `approval` or `input`: reason "asked you a question", `question` = the pending question text
- status `ready`, and the last assistant message ends with a question (its last non-empty line ends in `?`), and no user message came after it: reason "ended on a question", `question` = that last line

**lane** (the automatic Kanban column), first match wins:
`done` (section settled) > `needs-me` (needsMe) > `stuck` (stuck) > `working` (status working/waiting) > `review` (at least one open PR) > `idle` (everything else).

**prRollup** (`null` when no PRs): `{open, merged, closed, tone}` where tone is the worst of the open PRs: `failing` (checks failing or conflicting) > `changes` (changes requested) > `review` (review required / no decision) > `approved` (approved; checks may still be pending) > `draft` (a draft that is not failing, conflicting or asked to change); when none are open: `merged` if all merged else `closed`. PR links with `source = 'stack-dismissed'` are ignored.

**ticket ids**: strict regex built from the Linear team keys (longest first), upper case required in titles and messages, lower case allowed in branch names. Sources in priority order: PR head branch, PR title, thread title (`source: 'pr' | 'title'`), then message mentions (`source: 'mention'`, at most 5 per thread, linear.app URLs first). Every id is confirmed against Linear when the integration works; unknown ids are dropped (see "How the server puts a thread together" below for what happens when Linear is off).

**maskSecrets(text)**: replaces with `••••` any of: `sk-`/`sk_live`/`pk_live`/`ghp_`/`gho_`/`github_pat_`/`xox[baprs]-`/`AKIA…`/`lin_api_…` style tokens, `Bearer <token>`, JWT-looking `eyJ…\.…\.…`, PEM blocks, `password|passwd|secret|token|api[_-]?key\s*[:=]\s*<value>`, and any unbroken run of 32+ characters from `[A-Za-z0-9_\-+/=]` that contains both letters and digits and does not read as words (file paths, branch names and long identifiers are made of word-like pieces and are left alone). UUIDs, git SHAs (40 hex) and URLs' path parts are left alone when they are not next to a secret keyword.

## API (JSON; every response `cache-control: no-store`)

Every answer (files too) carries `content-security-policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://avatars.githubusercontent.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer` and `cross-origin-resource-policy: same-origin`. The policy forbids inline scripts, so the page has none (`public/theme.js` sets the theme before the first paint).

Errors are `{ "error": "one line" }`: 400 bad input or bad JSON, 403 wrong host / missing header / other site, 404 unknown path or id, 405 wrong method (with an `allow` header), 413 body over 1 MB, 500 anything thrown in a handler (one line on stderr, the server keeps serving), 503 more than 32 open event streams.

Files under `public/` are served with `cache-control: no-cache` and an `ETag`, so an edit shows on reload. Only GET and HEAD; no path leaves `public/` (`..`, encoded slashes, dotfiles and symlinks that point outside are 404).

### `GET /api/state`
```jsonc
{
  "generatedAt": "2026-11-25T03:10:00.000Z",
  "pageVersion": "9f2c0a17b3d4e5f6",   // a fingerprint of the files under public/; an open tab that sees it change reloads itself
  "t3": { "environmentId": "…", "dbPath": "…", "dataVersion": 12,
          "actions": { "ok": true, "error": null } },   // can Settle work right now? (t3 command present, T3 Code running)
  "machines": [ { "id": "<environmentId>", "name": "Anna's MacBook Pro", "local": true, "ok": true, "error": null, "refreshedAt": null, "expiresAt": null,
                  "claude": { "ok": true, "lastSeenAt": null, "error": null, "state": "local", "chats": 12 } } ],
                // this computer first; then one per saved computer (ok false + error when it cannot be read; expiresAt = its token's end)
                // every computer has "claude" (the health list's Claude Code line): state "local" (this Mac; chats = how many show),
                // "off" (this Mac, with "why": switched off by T3_BOARD_NO_CLAUDE, or no ~/.claude/projects; ok null),
                // "sending" (another Mac's sender heard from in the last minute), "stale" (ok false, error "last heard 14:02"),
                // "none" (a computer whose T3 Code the board reads but whose chats do not come in; ok null)
                // a Mac known only from its sender is its own entry, with ok/error/refreshedAt from that and "claudeOnly": true
                // every other computer whose T3 Code the board reads has "settle": { "ok": true, "why": null } or
                // { "ok": false, "why": "Travel Mac does not send to this board yet: Settings → Other computers" } (see "Settle on another Mac")
  "viewer": { "machineId": "<environmentId>" },   // the computer the asking page is on (null: unknown); per request
  "warnings": ["text shown in the page"],
  "integrations": {
    "linear": { "ok": true, "refreshedAt": "…", "error": null },
    "github": { "ok": true, "refreshedAt": "…", "error": null }
  },
  "projects": [ { "id": "…", "title": "harbor-api", "workspaceRoot": "/Users/…", "pinned": true } ],
  "threads": [ Thread ],
  "board": Board
}
```

`Thread`:
```jsonc
{
  "id": "f1094162-…", "projectId": "…", "title": "…",
  "createdAt": "…", "updatedAt": "…", "lastActivityAt": "…",
  "status": "ready",              // approval | input | working | waiting | failed | limited | ready | idle
  "section": "pinned",            // pinned | active | snoozed | settled
  "lane": "review",               // needs-me | stuck | working | review | idle | done
  "unread": false,
  "stuck": null,                  // or { "reason": "queued for 3h" }
  "needsMe": null,                // or { "reason": "asked you a question", "question": "…" }
  "pinned": true, "settledAt": null, "snoozedUntil": null,
  "branch": "mockups/report-widgets", "worktreePath": null, "model": "claude-fable-5-2",
  "parentThreadId": null, "rootThreadId": "f1094162-…", "isFork": false,
  "itemCount": 467, "runCount": 37,
  "lastRun": { "status": "completed", "requestedAt": "…", "completedAt": "…" },   // or null
  "subagents": { "running": 0, "total": 12 },
  "lastUserText": "… (<= 280 chars, masked)", "lastUserAt": "…",
  "lastAssistantText": "… (<= 280 chars, masked)", "lastAssistantAt": "…",
  "prs": [ { "repo": "example-org/harbor-api", "number": 79, "url": "…", "title": "…",
             "state": "open",         // open | merged | closed
             "isDraft": true, "checks": "passing",      // passing | failing | pending | null
             "review": null,          // approved | changes_requested | review_required | null
             "mergeable": "mergeable",// mergeable | conflicting | null
             "headBranch": "fix/…", "live": false, "syncedAt": "…" } ],
  "prRollup": { "open": 1, "merged": 0, "closed": 0, "tone": "draft" },
  "tickets": [ { "id": "ABC-123", "source": "pr", "title": "…", "url": "…",
                 "stateName": "In Progress", "stateType": "started", "assignee": "…" } ],
  "openUrl": "t3code://threads/<env>/<id>"
}
```
`threads` holds every listed thread (settled ones too), newest `lastActivityAt` first. A Claude Code chat another Mac sent
has `machine` = that Mac and `asOf` (ISO, when that Mac was last heard; null while it is heard from).

How the server puts a thread together (`server/server.mjs`):
- T3 rows go through `deriveThread`. The list is rebuilt when the 1 s poll saw a new `data_version`, and at least every 60 s, because some fields depend on the clock ("queued for 3h", a snooze that ends).
- Pull requests: when the GitHub cache holds a PR and its `fetchedAt` is not older than T3's own `syncedAt`, its state, draft flag, checks, review, mergeable, title and head branch replace T3's snapshot, `live` is `true` and `syncedAt` is the fetch time. `prRollup` and the `review` / `idle` lane are then worked out again. A `url` that is not http(s) is sent as `null`.
- Tickets: ids found in PR branches and titles, the thread title and message mentions (messages are re-read only for threads whose `lastActivityAt` moved), plus the ids attached by hand in `board.threads[id].tickets` (`source: 'manual'`). While Linear answers (`integrations.linear.ok`), an id that is not in the Linear cache is dropped (unknown to Linear, or asked a few seconds ago and not answered yet; it appears with the next `changed` event). While it does not (off, logged out, failing), nothing can be confirmed, so every id is kept; one that is not in the cache has `title`, `url`, `stateName`, `stateType` and `assignee` set to `null`. A ticket that moved shows under its current id.

`Board` (the whole of `board.json`, minus deleted notes' text):
```jsonc
{
  "version": 1,
  "folders": [ { "id": "f_ab12", "parentId": null, "name": "Harbor pilot", "color": null, "icon": null,
                 "order": 0, "createdAt": "…", "deletedAt": null } ],
  "stages":  [ { "id": "next", "name": "Next" }, { "id": "doing", "name": "Doing" },
               { "id": "waiting", "name": "Waiting" }, { "id": "done", "name": "Done" } ],
  "threads": { "<threadId>": { "folderId": "f_ab12", "folderIds": ["f_ab12", "f_cd34"], "stage": "doing", "stageOrder": 0,
                               "nextAction": "ask Dan about the menu", "hidden": false,
                               "tickets": ["PROD-1"], "remindAt": "2026-11-26T17:00:00.000Z",
                               "updatedAt": "…" } },
  "notes":   [ { "id": "n_x1", "threadId": "…", "text": "markdown-ish text", "done": false,
                 "createdAt": "…", "updatedAt": "…", "deletedAt": null } ],
  // Settle / Unsettle of Claude Code chats (see "Settle and Unsettle" under "Claude Code sessions"); written by the
  // server only, through POST /api/threads/organize and the once-a-minute tidying.
  "claudeSettle": { "claude:<sessionId>": { "state": "settled", "at": "…", "lastActivityAt": "…",
                                             "archived": false, "goneAt": null } }
}
```
- A thread with no `stage` sits in the implicit first column "Inbox" (`stage: null`).
- A fork with no folder of its own shows in its root thread's folder (resolved in the page).
- Folder depth limit 6, name 1–64 chars, no cycles. Deleting a folder tombstones it; its threads and subfolders show one level up; restore brings everything back.

### `GET /api/threads/:id`
```jsonc
{
  "thread": Thread,
  "pendingQuestions": [ { "header": "…", "question": "…", "options": [ { "label": "…", "description": "…" } ], "askedAt": "…" } ],
  "timeline": [ { "ordinal": 37000012, "kind": "user" | "assistant" | "tools" | "notice" | "error" | "question",
                  "text": "<= 1200 chars, masked", "at": "…",
                  "tools": { "Bash": 4, "Edit": 2 } } ],   // only on kind "tools": consecutive tool items collapsed into one row
  "runs": { "count": 37, "failed": 0, "workSeconds": 3902, "lastError": null },
  "tokens": { "input": 42100000, "output": 294000 },
  "subagents": [ { "title": "…", "status": "completed", "progress": "…", "done": 5, "total": 5 } ]
}
```
A Claude Code chat on another Mac (see "Claude Code chats from another Mac") adds `elsewhere: true`, `readFrom` (its Mac),
`readAt`, `canPage` (true when it came from that Mac just now, so `?before=` works), and either `elsewhereNote` (the saved
copy; that Mac did not answer) or `elsewhereError` (nothing to show).
Timeline = the last 60 visible turn items of the thread (`reasoning` and `checkpoint` items are skipped), oldest first, tool items collapsed into one row whose `text` reads like "Bash ×2, Edit" and whose `ordinal` is that of its first item. `?before=<ordinal>` pages back (a value that is not a number means "from the newest"). Unknown id, or a thread that is not listed (subagent, side chat, archived, deleted): 404. The `:id` is URL-encoded by the page; real ids contain `:` and `%`.

### `GET /api/search?q=text`
Title matches first (case-insensitive substring over listed threads), then message matches from the FTS table (each token of 3+ chars quoted; shorter tokens ignored for FTS). `[{ "threadId", "title", "role": "title"|"user"|"assistant", "at", "snippet" (masked, <= 160 chars) }]`, at most 40, and at most 3 message hits per thread. For a title hit, `at` is the thread's `lastActivityAt` and `snippet` is the title. The query is cut at 200 characters; an empty one answers `[]`.

### `GET /api/events` (Server-Sent Events)
`event: changed` with `data: {"what":"t3"|"board"|"integrations"|"page"}` whenever the T3 database (`PRAGMA data_version` polled every 1 s, thread list re-read at most once per second), our store, or integration caches change. A comment line every 20 s keeps the connection alive, and the stream opens with `: connected`. A write that changes nothing sends no event. At most 32 streams are open at once (the next gets 503); a closed page is forgotten at once. The page reacts by refetching `/api/state` (and the open detail).

### Our data (all need header `x-t3-board: 1`; all answer with the updated `Board`; bad input: 400 `{error}`)

An unknown folder or note id in the path is 404. A bad id inside a body (`parentId`, `folderId`, `stage`) is 400, and so is changing a deleted folder or note. A failed write to disk is 500. Bodies are JSON, at most 1 MB (413).

| Call | Body |
|---|---|
| `POST /api/folders` | `{ name, parentId? }` |
| `PATCH /api/folders/:id` | `{ name?, parentId?, color?, icon?, order? }` (`icon`: `null` = guessed from the name, `"none"` = no emoji, or one emoji) |
| `DELETE /api/folders/:id` | tombstone |
| `POST /api/folders/:id/restore` | |
| `PATCH /api/threads/meta` | `{ ids: [threadId…], patch: { folderIds?, addFolderIds?, removeFolderIds?, folderId?, stage?, stageOrder?, nextAction?, hidden?, tickets?, remindAt?, importance?, urgent?, dueAt?, starredAt? } }` (multi-select moves in one write; `null` clears a field). Tags, one way per patch: `folderIds` sets the whole list, `addFolderIds` / `removeFolderIds` change it per session, the older `folderId` sets exactly one (or none). `remindAt` is the time the owner wants to be reminded to look at the session: a full ISO time with its zone (`2026-11-26T17:00:00.000Z`), saved as UTC; anything looser is a 400. `importance` is 0 to 3, `urgent` true or false, `dueAt` a deadline in the same form as `remindAt`, `starredAt` when the board's star was given (same form; null takes it off) |
| `POST /api/threads/organize` | `{ ids: [threadId…], action: "settle" \| "unsettle" }`. **For T3 Code sessions not our data: asks T3 Code** (rule 1). Another computer's T3 Code sessions take only settle and unsettle (anything else: 400 "that session lives on another computer; change it in T3 Code there"), at most 50 per computer per call (400); each computer's ids go to its own sender and wait up to 15 s; when it cannot (no sender, quiet, an old sender, T3 Code down there) or does not answer, those ids are in `failed` with the reason in `reasons` ("<Mac> does not send to this board yet: Settings → Other computers", "<Mac> did not answer (asleep or offline?)"); this Mac's sessions and the chats still go through (see "Settle on another Mac"). Claude Code chats (`claude:` ids, this Mac's and another Mac's) take only settle and unsettle (any other action with one of them: 400 "a Claude Code session: only Settle and Unsettle work here; …"); for them the board writes its own mark in `board.claudeSettle` and asks nothing (see "Settle and Unsettle" under "Claude Code sessions"), at most 500 a call. One call may mix both: the T3 Code ids go to T3 Code, the chats get the mark, `done` lists both. When T3 Code cannot be asked (503 / 502) in a mixed call, the chats are still settled and the T3 Code ids are in `failed` with that error in `reasons`; alone, T3 Code's error is the answer as before. Answers `{ action, done: [ids], failed: [ids] }`, plus `reasons: { id: text }` when T3 Code said why it refused (`refusalReason`, from its Exit frame; e.g. a session still running background commands is not settled), not the `Board`. The page shows that reason in the error toast (`public/lib/refusal.js`). 400 for an unlisted id or another action, 503 when T3 Code is not running (no runtime file, or its process is gone), 502 when it does not answer at all. `failed` means T3 gave no yes for that session within the wait (8 s plus half a second per session, 30 s at most): refused, unknown, or still busy |
| `POST /api/notes` | `{ threadId, text }` |
| `PATCH /api/notes/:id` | `{ text?, done? }` |
| `DELETE /api/notes/:id` | tombstone |
| `PUT /api/stages` | `{ stages: [{ id?, name }] }` (rename, add, remove, reorder; threads of a removed stage go back to Inbox) |
| `POST /api/refresh` | force a Linear + GitHub refresh now. Answers at once with the `Board` and does not wait for the network; new data arrives as a `changed` event |

## Module interfaces (so the parts can be written in parallel)

```js
// server/t3db.mjs
export function openT3({ t3Home }) -> T3
//   T3.dataVersion() -> number
//   T3.environmentId -> string
//   T3.projects() -> Project[]
//   T3.threadRows() -> RawThread[]            // one row per listed thread, everything derive.mjs needs, incl. last user/assistant text
//   T3.threadDetail(threadId, { before }) -> { pendingQuestions, timeline, runs, tokens, subagents } | null
//   T3.search(q, { limit }) -> SearchHit[]    // message hits only; snippets already masked (masked before the cut, so no half of a secret survives)
//   T3.messageTexts({ threadIds }?) -> Iterable<{ threadId, role, text }>   // real user + assistant messages of listed threads, for ticket mentions; with threadIds only those threads (cheap)
//   T3.dbPath, T3.warnings (string[], the same array for the life of the reader)
//   T3.close()
// threadRows() is ordered by updated_at; the server sorts by lastActivityAt. threadDetail() text arrives masked.
// Every method catches SQL errors per query and reports them through T3.warnings (string[]), returning empty data.

// server/derive.mjs
export function deriveThread(raw, { now, environmentId }) -> Thread   // without tickets and live PR data
export function maskSecrets(text) -> string
export function buildTicketRegex(teamKeys) -> { strict: RegExp, branch: RegExp }
export function extractTicketIds({ title, prs, messages }, regex) -> [{ id, source }]
export function prRollup(prs) -> {...} | null
export function timeLabel(iso, now) -> "now" | "7m" | "3h" | "5d"

// server/store.mjs
export function openStore({ home }) -> Store
//   Store.board() -> Board
//   Store.createFolder({name,parentId}) / updateFolder(id, patch) / deleteFolder(id) / restoreFolder(id)
//   Store.patchThreads(ids, patch) / addNote({threadId,text}) / updateNote(id, patch) / deleteNote(id) / setStages(stages)
//   Store.setClaudeSettle({ [claudeId]: mark | null })   // the server's Settle / Unsettle marks of Claude Code chats (shape checked only)
//   Store.onChange(fn)
//   Store.warnings (getter), Store.close()
// Every mutator returns the updated Board. onChange(fn) returns an unsubscribe and calls fn({ external }).
// Mutators validate and throw `Object.assign(new Error(msg), { status: 400 })` on bad input (404 for an unknown folder or note id, 500 when the file cannot be written).
// setStages takes the array itself. `stageOrder` is any finite number (the page writes fractions between neighbours).

// server/integrations.mjs
export function createIntegrations({ home, disabled, run = execFile wrapper }) -> Integrations
//   Integrations.teamKeys() -> string[]                 // cached; [] when linear is unavailable
//   Integrations.tickets(ids) -> Map<id, Ticket>        // from cache; schedules a refresh for unknown ids
//   Integrations.livePr(repo, number) -> partial PR | undefined   // from cache
//   Integrations.track({ ticketIds, prs })              // what to keep fresh
//   Integrations.refresh({ force }) -> Promise          // Linear every 5 min, GitHub every 5 min, never in parallel with itself
//   Integrations.status() -> { linear: {ok, refreshedAt, error}, github: {...} }
//   Integrations.onChange(fn)                           // fn('linear' | 'github'), returns an unsubscribe; also fires when ok/error changes
//   Integrations.close()
// tickets(), livePr(), teamKeys() and track() start a background refresh by themselves when one is due, so tests pass
// `disabled: true` or a fake `run`. livePr gives { state, isDraft, review, mergeable, checks, title, headBranch, fetchedAt }.
// Before the first refresh the status is { ok: false, refreshedAt: null, error: null }; switched off it is error 'off'.
// Only read-only calls: `linear team list --json --no-input`, `linear api --no-input` (GraphQL query on stdin), `gh api graphql -f query=…`.
```

```js
// server/server.mjs
export async function startServer({ port, t3Home, boardHome, noIntegrations, pollMs }) -> { url, port, close() }
//   port 0 = any free port. t3Home and boardHome are required (the program fills them from the environment).
//   For tests only: `integrations` (a ready-made object), `clock`, `publicDir`.
//   `senders` (a ready-made openSenders object, or false) and `selfIps` (this Mac's Tailscale addresses; the program
//   passes a reader of `tailscale ip` in remote mode). Without `senders`, one is opened on `boardHome`.
// Run directly it prints one line, "t3-board listening on http://127.0.0.1:PORT", and stops cleanly on SIGTERM / SIGINT.
```

## Page (public/)

- `index.html`, `theme.js` (sets the theme before the first paint), `styles.css`, `app.js` (state + root), `api.js`, `components/*.js`, `lib/*.js` (pure logic), `vendor/htm-preact.js` (Preact + hooks + htm in one file, MIT).
- Layout: left rail (smart views with counts, folder tree, projects) | main (toolbar + List or Board) | right detail panel for the selected thread.
- Smart views: Open (not settled, not hidden), Needs me, Stuck, Working, In review, Reminders (has a reminder; settled ones too), Unsorted (open, no folder), Settled, Hidden.
- List sorting: Last activity, Created, Title, Status, Project, Folder, Reminder, each in both directions (toolbar, or a click on a column title; a second click turns it around). Sessions without a folder or a reminder go last either way. The list is strictly in sorted order: a fork is not moved under its source, it carries a mark naming it (`listRows`). In the link: `sort=` and `dir=`.
- Reminders: "Remind me…" (menu, `r`, the bell in the detail panel) saves `remindAt`. When the time comes the row gets a "Check now" bell, the Reminders view shows "n due", and the page says so once per reminder and browser (a toast, plus a browser notification when allowed). The page must be open somewhere for that; the server sends nothing by itself.
- Working pulse (`.dot-pulse` in styles.css): a `::after` ring that animates only `transform` and `opacity`, so the compositor runs it. The older animated `box-shadow` restyled and repainted every frame (601 style recalculations in 10 s against 3–4 now, same invented data).
- Narrow window (under 1200 px, `narrow` in the store, kept current on resize): a click does not open the session panel; `showPanel()` (Enter, Show details, a note, a search hit) sets `peek` and the panel lies over the list (`.app.is-narrow.has-panel`, no resizer); closing it then clears only `peek`, so `ui.panelOpen` is kept for a wide window. Narrowing clears `peek`.
- Today stack: a click on a task tied to a session selects it without the panel and opens it in T3 Code (`openInT3`), ignoring `ui.clickAction`; lists use `clickSession`, which follows the setting. Today pool: a click follows `clickSession`; a double-click opens T3 Code when `ui.clickAction` is `panel` (not twice otherwise), ignoring `ui.dblAction`.
- Session panel quick links (`QuickLinks` in Detail.js): under the action buttons, `PrChip` / `TicketChip` / `PreviewChip` from bits.js, open PRs and unfinished tickets first, `QUICK_LINKS` (4) of each; "+N more" opens the `work` section (`ui.panelSections.work`) and scrolls `.panel-scroll` to `[data-section="work"]` (Section sets `data-section` from its id).
- Start a session (StartBox in Popover.js): `ui.startProject` and `ui.startModel` (`provider/model`) are saved on change. `/api/state.models` lists `{provider, model, count}` from this Mac's threads updated in the last 60 days (`modelSelection.instanceId` / `.model` in T3 Code's threads, `topModels`, at most 8). `POST /api/threads/start` takes `provider` + `model` only as a pair from that list (`knownModel`); t3actions checks both against `MODEL_NAME` and passes `--provider --model`. Empty: the project's default.
- Stack subtasks: a stack item has `parentId` (null: top level). The list stays flat; `stackTree` reads the tree (a task's subtasks are the items naming it, in list order; a missing parent or the task itself counts as none). `stackRows` returns `open` (open top-level tasks depth first, with `depth`, `kids`, `kidsDone`, `folded`; ticked subtasks of an open task stay in place for the day), `done` (top-level tasks ticked today, with their subtasks), `openCount`, `doneCount`. Changes in stack.js move a task with its subtree: `addTasks(…, { parentId })`, `moveTask` (sibling of the target), `stepTask` (among open siblings), `indentTask` / `outdentTask`, `setTaskDone` (down the subtree; back on reopens the ancestors), `removeTask` (subtasks move up). Folded parents are `ui.stackFolded`. The server (`linkParents` in store.mjs) maps parent ids it renamed, and makes a missing parent, a self-reference, a loop or a tree deeper than 12 top level. Drag (`useTaskDrop` in Today.js): the top 35% of a task drops before it (sibling); lower drops into it (`nestTask` / `addTasks(…, { parentId })`, class `is-into`); rows carry `above` (ancestor ids) so a task is never dropped into its own subtree.
- For anyone, not only the owner: `DEFAULT_PROMPTS` are plain messages (each person saves their own list, slash commands included); `autoTitle` with nothing saved is off; Linear / GitHub that are off or not installed (`notSetUp` in status.js) give a grey "not set up" line and no banner; t3actions finds `t3` in `<T3_HOME>/bin`, else on the PATH when T3_HOME is the real `~/.t3`.
- Agent help: `AGENTS.md` is the install and fix guide for agents (`CLAUDE.md` imports it). `bin/t3-board setup` (install + open + doctor), `doctor` (one `ok` / `fix` line per check, exit 1 when a needed one fails), `pair --copy` (pbcopy). `GET /api/agent-hints` answers `{ folder, remote }` before the key check, the folder only for a caller on this Mac. `public/lib/agentHelp.js` builds the requests (`pair`, `linear`, `github`, `t3`); `CopyForAgent` in bits.js copies one; the locked page lets a pasted code in at once. Agent pairing: `POST /api/pair/ask` (no key; the page header) gives a 128-bit id for 10 minutes; `POST /api/pair/approve { id }` needs the key (`bin/t3-board pair --approve <id>`); `POST /api/pair/collect { id }` answers 202 while waiting, 200 + the key cookie once approved (then the id is gone), 410 when unknown or run out. The locked page asks on load and collects every 2 s.
- Mac app (`mac/`): `T3Board.swift` (AppKit + WKWebView) and `build.sh` (swiftc for arm64 and x86_64, lipo, the board's server/public/bin/package.json into Contents/Resources/board, an icon from public/icons/icon.svg drawn by `mac/icon.swift` with a see-through background (Quick Look filled it white, which showed as a white square in the Dock), ad hoc codesign; `--install` to ~/Applications, `--zip`). The app uses a board answering on 3774. **Login item first (since 2026-12-17: after a restart the app opened before the login item answered, took the port with its own older copy, and the login item failed with "port already in use" for days, twice):** `LoginItem` reads `~/Library/LaunchAgents/com.t3-board.server.plist` (used only when its `PORT`, else 3774, is the app's port) and `launchctl print gui/<uid>/<Label>` (loaded, `state = running`, `runs`, `last exit code`). When nothing answers and the login item is loaded, or the owner logged in less than 5 minutes ago (loginwindow's `etime` from `ps`, not time since boot: a Mac can sit at the FileVault screen for minutes; launchd may not have loaded the user's agents yet when macOS reopens the app), the app waits up to 30 s (notice "Waiting for the board's login item"): once loaded it is kickstarted (no `-k`; every `launchctl` call has a 5 s limit, since `kickstart` blocks for good when launchd cannot start the job), and the wait ends early when a run of it fails after that (runs went up, or the running one ended, with a non-zero exit such as `78: EX_CONFIG` or a `last terminating signal`), when the last exit is 78, or when kickstart fails. Not loaded on a Mac that has been up longer means stopped on purpose (`t3-board stop`) and is left alone. **Hand-back:** every 30 s, once the newest connect has loaded the board, while the app runs its own copy and the login item is loaded, not running and the last line of its `StandardErrorPath` log is the server's "port is already in use" (so it fails only because of the app's copy; a broken checkout or a missing Node never triggers it), the app stops its copy (off the main thread), kickstarts the login item, waits up to 30 s and connects again; if the login item did not come up, that connect starts the app's copy again and the next try is after 5 minutes, doubling up to an hour. Only then, if still nothing answers, it spawns `node Resources/board/server/server.mjs` (Node 24+ from Homebrew, /usr/local, volta or the login shell; log in `~/.t3-board/logs/app-server.log`) and terminates it on quit. It sets the `t3board_key` cookie from `~/.t3-board/local-key` in its WebKit store, so it never pairs. Navigation off 127.0.0.1:3774 and `target=_blank` go to `NSWorkspace.open`. A user script adds `html.t3-mac-app`, room for the window buttons, and moves the window on mousedown in `.rail-head/.main-head/.panel-head` (not on controls) via `performDrag`. **Another Mac's board** (asked for on 2026-12-02: the owner runs the board on one Mac and wants the app on the second): T3 Board → Board Address… (a sheet: Open / Use This Mac / Cancel) takes `https://<name>.<tailnet>.ts.net` (`BoardAddress.parse`: no scheme means https; only https; no login in it; kept as its origin with path `/`. An address on this Mac (`BoardAddress.isThisMac`: 127.0.0.0/8 in any spelling WebKit accepts such as `127.1` or `2130706433`, 0.0.0.0, localhost and `*.localhost`, `::1`, `::ffff:127.x`) on the app's own port means This Mac, and on any other port or scheme is refused: the This Mac key cookie is set for host 127.0.0.1 without a port, so loading another port in the app's web view would send it the key (found in review on 2026-12-02). Only the test setting `T3_BOARD_APP_ADDRESS` may name `localhost` on another port, a different cookie host). Saved as `boardAddress` in the app's UserDefaults; none = This Mac, exactly as before. With an address the app starts and looks for no server (it stops the copy it started, if any), sets no key cookie, checks the address answers (`httpStatus`, 10 s), then loads it; the board's own locked page pairs it once with a code, and the `t3board_key` cookie (HttpOnly, Secure, a year) stays in the default persistent WebKit store across launches. Navigation stays inside exactly that origin (scheme, host, port); every other link, `target=_blank` and `window.open` goes to `NSWorkspace.open`. No answer (`didFailProvisionalNavigation`) or a 5xx from that origin (tailscale serve's 502 when the board is stopped there) shows a notice with Try again and Use this Mac (the `local` message is taken only from the app's own about:blank notice, never from a board page). Reload and Open in Browser use the current address. Each connect takes a number (`attempt`, main thread); a This Mac connect still in its background steps when the address changes (or Try again starts a newer one) checks it on the main thread before starting the server, before any notice, and before setting the cookie and loading the page, and drops the rest; the server is started on the main thread, where `setAddress` stops it. The page needs no change: `links.js` hands links to the server only on 127.0.0.1, and in the app `display-mode` is not standalone, so links reach the app as `window.open` / `target=_blank`. `t3code://` links (Open in T3 Code) are left as they are: they open T3 Code on the Mac the app runs on, which shows the session only when that T3 Code has the board Mac's environment added (the same as for sessions from another computer, and as in the installed page on that Mac); hiding them would also hide them where they work. Test-only settings: `T3_BOARD_APP_LOGIN_ITEM` (the login item's plist path), `T3_BOARD_APP_LOGIN_WAIT` (seconds), `T3_BOARD_APP_JUST_STARTED=1` (count as a Mac that just started), `T3_BOARD_APP_HANDOVER_EVERY` (seconds between hand-back checks), `T3_BOARD_APP_PORT`, `T3_BOARD_HOME`, `T3_BOARD_APP_ORIGIN` (off screen, not activated; no saved window frame), `T3_BOARD_APP_APPEARANCE=dark|light`, `T3_BOARD_APP_ADDRESS` (an address for this run, not saved; `this-mac` for This Mac; `http://localhost:<port>` allowed for a fake board), `T3_BOARD_APP_SWITCH` (`<seconds>,<address>`: switches to that address as the sheet's Open does, that long after launch; a refused address is written to the test log), `T3_BOARD_APP_DEFAULTS` (a UserDefaults suite of its own; no saved window frame), `T3_BOARD_APP_DATA_STORE` (a UUID: a WebKit store of its own, macOS 14+), `T3_BOARD_APP_TEST_LOG` (a file: links are written there instead of opened, each connect writes what it did (`connect N …`, `starts the server`, `dropped: …`, `notice dropped`), and the page may send `log`, `snap` (a PNG of the page, and of a sheet over it, next to the log) and `quit`), `T3_BOARD_APP_TEST_SCRIPT` (a JS file added to every page), `T3_BOARD_APP_SHOW_ADDRESS=1` (opens the Board Address sheet at launch), `T3_BOARD_APP_CHECK_ADDRESS` (prints what the sheet makes of a typed address, then exits). A test copy built in `mac/build` has the owner's bundle id, so checks always pass `T3_BOARD_APP_DEFAULTS` and `T3_BOARD_APP_DATA_STORE` (and remove both afterwards: `defaults delete <suite>`, `~/Library/WebKit/app.t3-board.mac/WebsiteDataStore/<uuid>`). Under Stage Manager `screencapture -l` cannot grab the off-screen window; use `snap`.
- Mac app updates (`Updater` in T3Board.swift, `mac/release.sh`, `mac/sign.swift`): Info.plist `T3BoardUpdateRepo` + `T3BoardUpdateKey` (base64 Ed25519 public key) only in release builds. Check: `gh release view --repo <repo> --json tagName,body`; newer by dotted numbers; download `gh release download <tag> --pattern T3-Board.zip --pattern T3-Board.zip.sig`; `Curve25519.Signing.PublicKey.isValidSignature` over the zip; `ditto -x -k`; same bundle id and the release's version, else refused; `FileManager.replaceItemAt` on the running bundle; relaunch with `open -n` after this process exits. `mac/release.sh X notes.md`: bump package.json, build with the keys, zip, sign, scan for personal data and secrets, commit + tag; `gh release create` on vekaev/t3-board. `--local <dir>` builds a test release folder for `T3_BOARD_APP_UPDATE_DIR` (with `T3_BOARD_APP_AUTO_INSTALL=1` and `T3_BOARD_APP_FIRST_CHECK` for checks).
- Bug button (`BugBox` in Popover.js, `public/lib/bugReport.js`, `createBugReports` / `bugMessage` in server.mjs): the page keeps its last 30 errors (window errors, unhandled rejections, error toasts) and sends `{ text, context: { view, app, errors } }` (app from `T3BoardApp/<version>` in the Mac app's user agent). The server finds this Mac's project whose folder is `bugRepoRoot` (the server's checkout) or whose git origin ends in t3-board, else runs `t3 project add <checkout> --title t3-board` when the checkout is a git repo, else answers 409 `needsClone`. It starts the session with `base: main` and returns its `openUrl`. 20 s between reports. Screenshots: pasted, dropped or picked in the box (at most 4), drawn again at most 2000 px on the long side (PNG, JPEG over 5 MB) and sent as base64 in `images`; the route takes up to 32 MB (`bodyLimit`). `saveBugImages` checks each by its first bytes (PNG, JPEG, GIF, WebP; 6 MB each), writes them to `<boardHome>/bug-reports/<time>/screenshot-N.ext` (folder 700, files 600, reports older than 30 days removed) and the message lists their paths for the agent to open. Popovers re-place themselves when their size changes (ResizeObserver in `Frame`). A screenshot dropped anywhere else on the board (`watchScreenshotDrops`, window listeners; a drop the box already took is `defaultPrevented`) opens the bug box with `spec.files`; while files are dragged over the window `<html>` has `is-file-drag` and a full-window hint shows. A drop never lets the browser open the file in place of the board.
- Outside links from the installed app (`public/lib/links.js`): on 127.0.0.1 in a standalone / window-controls-overlay window, a click on `a[target=_blank]` (capture phase) and `a.openOutside(url)` POST the link to `/api/open-link`; the server opens it with `/usr/bin/open` (default browser) only for a caller on this Mac (not via Tailscale), only http(s) without credentials (`webLink`), and only when started with `openLink` (the real server passes `openInDefaultBrowser`; tests pass a fake). Refused or failed: a normal `window.open`.
- Today under 760 px of content: one column (`@container content`); `.today-stack` and `.today-pool` get `min-height: auto` there so neither shrinks under its content and `.today` scrolls.
- Settle / Unsettle (menu, `e`, the detail panel, the selection bar) call `POST /api/threads/organize`, with Undo. They are greyed out when `t3.actions.ok` is false (for this Mac's T3 Code sessions), and for another computer's session when its `machines[].settle.ok` is not true, with `why` as the tooltip (the menu also shows it as its note; on a phone a tap on the greyed-out dock or select-bar button toasts it). `e` on a selection leaves such sessions out and toasts the reason.
- Board "group by": **Status** (automatic lanes, cards cannot be dragged between them), **My stages** (drag cards between Inbox / Next / Doing / Waiting / Done; columns editable), **Folder** (top-level folders as columns, drag to move), **Project**.
- **Preview links.** For an open pull request the GitHub query also asks for `comments(last: 30)` (fragment `G`; merged and closed ones get the light fragment `F`). `extractPreviews` keeps links from comments whose author is a Bot: a host that looks like a preview deployment (`*.vercel.app`, `*.netlify.app`, `*.pages.dev`, any host with "preview" in it, …) or any https link in a comment that talks about a preview; never GitHub, Slack, Linear, dashboards or log viewers; only the newest bot comment that has any; at most four; the page first, hosts that look like a backend marked `api`. A person's comment is never read for links. Each live PR carries `previews: [{ url, host, kind }]`, each thread `previews` (those of its open PRs, with `pr` and `repo`). The server passes on https links only. With several links, resting the pointer on the chip opens a list to choose from (`hoverOpen` / `hoverLeave` in `app.js`: a hover never replaces a menu opened by a click); each line shows Page or API, the address with its path, and the pull request it came from.
- **Sections in the list.** `Group` in the toolbar cuts the list into sections with a heading and a count: Computer (the default; this computer first), Project, Tag (a session under its first tag), Status, or None. The sort runs inside each section; a heading folds its section; one section alone gets no heading. In the link: `by=`.
- **Computers.** Every thread has `machine: { id, name, local }` and every project a `machineId`. Rail: a Computers list with open counts; a view per computer (`#view=machine:<id>`); the computer in the detail panel; a label on each row and card once there are two computers; sort and board grouping by computer. A session on another computer comes from that computer's session list only, so it has status, PRs, tickets from branch names, pins and settled state, but no message text: no previews, no "ended on a question", no "got no answer" alarm, no pending question's words; `GET /api/threads/:id` answers `elsewhere: true` with an empty timeline. Its "Open in T3 Code" link carries that computer's environment id and works where that environment is added in T3 Code.
- **Tags.** What the page calls a tag is a `folder` in the data and code: a tree (tags with subtags), and a session can carry several (`folderIds`, at most 20; `folderId` is always the first, for older readers and files). A tag's view shows every session that carries it or one of its subtags; a session with two tags under one parent counts once for the parent. A deleted tag hands its sessions to the tag above. A fork with no tags of its own shows its source's. Picker: a tick per tag, stays open. Drag onto a tag adds it; on "Untagged" clears all. A tag dragged onto the top or bottom quarter of another goes above or below it at that level (`placeFolder`), onto the middle inside it; between tag columns of the board it leaves the column it came from and joins the one it lands on.
- Folder tree: nested, collapse, drag a thread (or a multi-selection) onto a folder, drag a folder onto a folder, context menu (new subfolder, rename, colour, delete with Undo), count and attention dot per folder.
- **Last data in the browser** (asked for on 2026-11-25, "the sidebar jumps on reload"). The page keeps its last `/api/state` in localStorage (`t3board.lastState`, written at most every 30 s and again right before the tab reloads, closes or is hidden; ignored after 3 days) and starts from it, so a reload draws the real sidebar at once. A `locked` answer removes it and clears the page.
- **Own app in the Dock** (asked for on 2026-11-25). `public/manifest.webmanifest` (standalone, start `/`) and `public/icons/` (`icon.svg` is the Mac tile, `icon-full.svg` the full-bleed square for iPhone, iPad and masks; the PNGs are drawn from them). No service worker: the board is live data, and the last data is already kept in the browser (see below). The server sends `.webmanifest` as `application/manifest+json`; static files need no key, so the browser can fetch the manifest and icons without cookies. Settings → "App in the Dock" (`public/lib/install.js`, `installView`) keeps Chrome's `beforeinstallprompt` for an Install button and says what to do in Safari, in a browser that cannot install, and inside the installed app (`display-mode: standalone`). The manifest asks for `window-controls-overlay` first, so in the installed app the title bar can be hidden (Chrome's chevron in the title bar): the three header rows then take its place (`@media (display-mode: window-controls-overlay)` in `styles.css`), the left one leaves room for the window buttons (`env(titlebar-area-x)`), the right-most one for Chrome's controls, and their empty parts drag the window (`app-region: drag`, controls `no-drag`). Chrome paints its title bar and the patch behind its controls with the page's `theme-color`; `public/lib/titlebar.js` keeps that one meta set to the colour of what sits in the top-right corner (the session panel when open, else the page background), following the theme setting and the system switch.
- **Star** (asked for on 2026-11-24). The board's own mark, not T3 Code's pin: `starredAt` in the session's board entry. Starred sessions show in a "Starred" strip under the filter on every view (Today too), whatever the view, filter or settled state, in the order they were starred (`starredThreads`); it folds to one line (`ui.starredFolded`). Star with `s`, the menu, or the star in the detail panel; the star on a row or in the strip takes it off. Undo restores the old time, so the order comes back. Starred sessions are left out of the list and board below the Starred section.
- **Priority** (`public/lib/priority.js`; asked for on 2026-11-24, kept small on purpose). Three optional things per session, saved in its board entry: `importance` (0 = not important, 1, 2, 3), `urgent` (a mark) and `dueAt` (the deadline, a full ISO time). A session is urgent when it is marked, or when its deadline is within 48 hours or has passed; nothing else is derived. Important or not and urgent or not give four boxes: do now, plan, quick or hand off, later. One picker sets all three (`p`, the menu, the chip on a row, the detail panel, the selection bar). The list sorts by Priority (box, then importance, then the nearer deadline) and by Deadline; sessions with nothing set go last either way. The "Urgent" view lists open urgent sessions. The board and the list can be cut by box; a card dropped on a box gets what the box asks for, keeps its importance level when it can, and never loses its deadline (so a card with a close deadline stays urgent, and the page says so). No notification fires for a deadline; "Remind me" is the thing that rings.

- **Today stack** (`board.stack` in `board.json`; `PUT /api/stack { items }` saves the whole list in order; `public/lib/stack.js`, `components/Today.js`). An item is `{ id, kind: 'thread' | 'ticket' | 'todo', text, threadId, ticketId, createdAt, doneAt }`. The page names new tasks itself (`k_` and 8 letters) so two quick saves refer to the same task; the server keeps `createdAt`, refuses malformed items and drops tasks done more than 14 days ago. Keys in the Today view (a capture listener while it is open, ignored while typing or with a menu open): ↑ ↓ j k move, Enter / F2 rename (a to-do in place; a session through the rename box, i.e. in T3 Code; a ticket says its title comes from Linear), ⌥↑ ⌥↓ reorder, x or Space done, o open, Delete or Backspace take off. A ticket task without `threadId` shows the session whose branch names that ticket (an open one first). The pool lists open sessions first (12, then "Show all"), then the tickets (10 rows; tickets whose titles start with the same three words fold into one row, `foldTickets`), with a search box over both. The pool's tickets are `myTickets` in `/api/state`: Linear's `viewer.assignedIssues` not completed or canceled (50 at most), fetched in the Linear refresh once the state has been asked for. Each Undo applies only its own change to the stack as it is then. A to-do or ticket with no session has "Start session": a box (project on this computer, first message, optional new worktree from a branch) that calls `POST /api/threads/start { projectId, message, title, base }`, which runs `t3 thread start --json [--title] [--worktree <base>] <project> -` with the message on stdin (`t3actions.start`); the new id is tied to the task. Projects on another computer are refused. The box remembers `ui.startProject`, `ui.startWorktree`, `ui.startBase`.

- **Link chips on rows and cards** (`LinkChips` in `bits.js`): at most three, pull requests, tickets, previews. One of a kind is its own chip; several are one chip with a count (`GroupChip`; PRs coloured by the one that needs the owner most) whose hover card lists them all (`MoreLinks`).

- **Notes on rows.** A row with notes shows the newest open note (else the newest) as a line under the title (`noteLine` takes the Markdown marks out); resting the pointer on the note count opens a card with up to five notes and "Open the notes" (the panel).

- **PR chips.** Colours: failing or conflicting red, changes requested amber, approved green, open and waiting for review plain grey (purple is only for merged, as on GitHub; asked by the owner on 2026-11-24). Resting the pointer on a chip opens a card (`PrCard` in `Popover.js`, lines from `prStatusLines`) with state, checks, review and conflicts, and buttons to open the PR and to copy its link (`navigator.clipboard`).

- **⌘Z.** Every toast that offers Undo also puts that undo on a stack (`undoStack` in `app.js`, the last 30); ⌘Z (Ctrl+Z) outside text fields runs the newest one and says what it undid. The button and ⌘Z share one undo, so it never runs twice.

- **Clicks on a session** (`components/threadEvents.js`; set by the owner on 2026-11-24, the reverse of the first cut). Settling or hiding the session you are on moves the selection (and the open panel) to the one below it, else the one above (`neighbourOf`, found before the change). A plain click opens the session in T3 Code (the `t3code://` link) and also shows it in the detail panel (changed by the owner the same evening; first it closed the panel). Cmd-click (Ctrl-click) only selects it and opens the panel. Settings → "Click on a session" (`ui.clickAction`: `both`, `t3`, `panel`, kept in this browser) changes the plain click; a double-click opens T3 Code (`ui.dblAction`: `t3` or `none`; skipped when the click already opened it); Cmd-click then does the panel only, or T3 Code and the panel when a click already only shows the panel (`clickSession` in `app.js`). Option-click toggles it in the selection, Shift-click selects a range; neither opens anything. Keys are unchanged: `o` opens in T3 Code, Enter opens the panel, `j` / `k` move without opening.

- **Back and forward** (`app.js`, "back and forward"; `placeKey` in `lib/hash.js`). A place is the view plus list or board. Moving to another place is a `pushState`; every other change of the address (sort, search, the open session) is a `replaceState` on the current step. Each step carries its number in `history.state.t3nav`, which is how the two arrows next to the name know whether there is anywhere to go (the highest number is kept in `sessionStorage`, so it survives the self-reload). `popstate` applies the step's address, and an address always means exactly what it says there (what it leaves out is the default). The browser's own Back and Forward therefore work, as do ⌘[ and ⌘].

- **Folding the left bar.** The titles Tags, Computers and Projects fold their sections (`ui.railFolded`, this browser); folded, a title shows its count. + on a folded Tags opens it.
- **Views in the left bar.** `DEFAULT_RAIL_VIEWS` (Today, Open, Needs me, Working, Urgent, Priority, Reminders; Priority = open sessions with any priority, cut into the four boxes and sorted by priority unless another sort is chosen) are shown; the rest fold under "Other" (`ui.railOther`). Settings → "Views in the left bar" sets `ui.railViews`; its order is the bar's order, changed by dragging (`moveRailView`; a drop on "Other" tucks a view away). The view being looked at always shows; "Other" gets a dot when a folded-away Stuck, Needs me or Urgent has sessions.

- **Settings** sit at the bottom of the left bar, as in T3 Code: a panel with the theme and the per-browser switches (`tagEmoji`, `showEmptyProjects`). The top bar keeps only the status mark and Refresh. Style note: `.seg` / `.seg-btn` is the one shared switch (List / Board, grouping, theme); a new control gets its own class names rather than restyling it.

- **One status mark** (`public/lib/status.js`). The top bar shows one word with a dot: Live, Connecting, Reconnecting, Not live or Offline. It turns amber and counts the problems when any source is in trouble, red when the board server itself cannot be reached. Hovering (or a click, which keeps it open) lists every source: the board's data, Linear, GitHub, each computer (a remote one with when it was last read and when its access runs out; flagged from 7 days before) with its Claude Code line under it (`claudeWords` in status.js, from `machines[].claude`: "Claude Code: 12 chats", "off (why)", "sending" (no age: fresh means heard within the minute, and the page's copy of when would only grow on a quiet board), amber "last heard 14:02 (asleep or offline?)", grey "not connected" with "Make the join command" (`JoinCommand` in Popover.js, the same as Settings → Other computers) on the desktop, "do this from that Mac's browser" on a phone; only the amber one counts as a problem), and Settle. The left bar's Computers rows carry the same words in their tooltip, a small Claude mark (amber when quiet) when chats come in, and on a phone a line under the name. Banners still appear for outages; the list is the place to see everything at once.

- **Text fields keep their own text.** The page redraws whenever data arrives (every few seconds with a second computer) and on a 30 s clock. A field whose `value` is bound to anything but its own state is put back to that value on every redraw and the typing is lost (this broke naming a new tag on 2026-11-24). So every `<input>` and `<textarea>` holds its text in `useState` and updates it in `onInput`; `NameInput` in `bits.js` is the one for names. The self-reload after a page update waits while a text field with text typed in it has the cursor (`lib/typing.js`; an empty field does not count, the cursor can rest in one for hours) or a name is being edited, and looks again every 5 s.

- **Tag colour and emoji** (`public/lib/tagLook.js`, worked out in the page, no network). Colour: a tag keeps the colour the owner chose (`color`); a top tag without one takes a palette colour by its place in the order the top tags were made; a subtag without one is a shade of its parent (the same colour moved a little in lightness, strength and hue, one step per sibling; the stylesheet does the maths so it follows light and dark). Deleted tags keep their place and a chosen colour on one tag never changes another, so colours do not jump. Emoji: `icon` on a tag is `null` (guess one from the words of the name, from a fixed word list), `"none"` (never) or one chosen emoji; the server accepts nothing else. "Guess emojis from names" can be switched off per browser. A tag that shows an emoji shows it alone: its automatic colour is not drawn (it made the emoji hard to see); a colour the owner chose is a soft tint behind the emoji. The picker opens from a click on a tag's mark, or "Colour and emoji…" in its menu.

- Detail panel (reworked 2026-11-24 at the owner's ask, most useful first): title, one line with project · branch · computer, status; an action row (Today, Settle, "…" = the session menu, which also opens it in T3 Code; the big Open button was dropped at the owner's ask); a row of the owner's marks (priority, reminder, tags, stage); the notes, always right there; the question waiting for him; "Where it stands" (his last message, a few lines with a click for all, and the agent's whole last answer drawn as Markdown, both from `lastWords` in the detail: up to 20,000 characters each, masked, `cut` when longer; the list's short previews stand in until the detail arrives; and the next step); pull requests and tickets together ("+ Ticket" attaches one); notes; the conversation; "Details" (computer, branch, worktree, model, dates, runs, subagents, fork family), folded by default. Sections with a chevron fold, remembered in `ui.panelSections` in this browser.
- Light and dark from the system setting, with a manual switch remembered in `localStorage`. `?theme=light|dark` forces one for a screenshot, and `?live=off` skips the event stream (a headless screenshot never finishes while one is open).
- UI state that is only about the view (selected view, collapsed folders, panel width, theme) lives in `localStorage`; everything worth keeping lives in `board.json`.

- **Phone layout** (asked for on 2026-12-02: "access this app by the Tailscale iPhone app, in the browser"). The same page and the same server; only the layout changes. Nothing about security, remote mode, the lock or pairing changes.
  - **The switch.** `PHONE_QUERY` in `public/lib/phone.js`: a touch screen with no hover (`(hover: none) and (pointer: coarse)`) that is at most 640 px wide, or at most 500 px high (a phone on its side). `public/theme.js` holds a copy (it is a classic script, not a module) and sets the class `is-phone` on `<html>` before the first paint, so a phone never shows the desktop page first; a test keeps the two copies the same. `?phone=1` forces the phone layout and `?phone=0` the desktop one (`phoneFromSearch`), for screenshots and for checking on a Mac. The store has `phone` (follows the query on change), `more` (the More screen is open) and `selecting` (select mode); none of the three is saved. A mouse window of any width, the narrow-window layout and the Mac app never match, so they are unchanged.
  - **Styles.** All phone styles live in `public/phone.css`, loaded after `styles.css`, and every selector starts with `html.is-phone`. `test/phone.test.mjs` fails on any selector that does not, on any `@container` rule in it, and on "is-phone" in `styles.css`, so the desktop cannot be changed from there. Variables on `html.is-phone`: `--bar-h` (the tab bar, 56 px) and `--safe-t/-b/-l/-r` (`env(safe-area-inset-*)`). Text fields are 16 px (iOS zooms into smaller ones), buttons at least 44 px (small text buttons and badges get the height, or an invisible ring around them), no hover styles. A phone on its side (`max-height: 500px`) hides the NowBar and makes the tab bar, the dock and the select bar 44 px with icons only (the words stay for VoiceOver).
  - **Screens** (`components/Phone.js`, wired up in `PhoneShell` in `Shell.js`). `PhoneHeader` (back, the view's name and count, the status dot, Refresh), `PhoneToolbar` (the filter field and the View button; with text typed, "Search messages for …" runs the message search), `TabBar` (Today · Open · Needs me · More, `TABS` / `tabFor`; a tap on the lit tab scrolls to the top), `NowBar` (the Today task being worked on), `SelectBar` (in place of the tab bar in select mode: Tags, Priority, Remind, Settle, More, Done), `MoreScreen` (the left bar, `Rail`, full screen; picking a view closes it), `PanelDock` (Settle, Today, Send…, More at the bottom of the session page) and `LockedPage` (loading, pairing with `PairBox phone`, or "Cannot reach the board"). Rows are `PhoneRow` in `List.js` (title, status and up to two link chips with "+N"; one line under it: the reason, else the next step, else the newest note). The line with the status keeps every chip and tag whole: it wraps onto a second line that is cut off, so what does not fit drops out entirely (only the project name shrinks, with an ellipsis). The board shows one column at a time, swiped with scroll snap, with a strip of column tabs (`ColumnStrip` in `Board.js`); columns do not fold. A column's body keeps in only its up-down scroll (`overscroll-behavior-y`), so a sideways swipe over the cards changes column. Today (`Today.js`) switches between Stack and Pool (`.today-switch`; both share one scroller, so a switch starts at the top); stack rows are `PhoneTaskRow` with a 44 px tick, ⋯ for the task menu and a Reorder mode with ↑ ↓ ⇤ ⇥ in place of dragging (greyed out where the move does nothing: `siblingPlace`, counted as the task menu counts).
  - **The session page.** A tap on a row opens the session page full screen (never `t3code://`: T3 Code is on the Mac); it is a history step of its own (`history.state.t3panel`, `phonePlaceKey`, `hashThread`, `historyStep` in `lib/phone.js`), so the back swipe and Back close it and Forward reopens it. The place key names the session (`…|panel:<id>`), so going from the page to a related session (a fork, its source) is a step too, and Back returns to the first one. Its More button (`key: 'dock-more'`) leaves out Select and Show details. `.phone-panel-head` has Back and the star; sections are ordered with `data-section`.
  - **Sheets.** On a phone every popover is a bottom sheet: `Sheet` in `Popover.js` (`.sheet-backdrop`, `.popover.is-sheet.sheet-<kind>`, `.sheet-head` with the title from `sheetTitle` and Done, or Cancel on sheets with their own Save / Send / Start (`sheetCloseWord`), `.sheet-body`), with no placement and no outside-click listeners. Phone-only kinds: `phone-options` (List / Board, Select sessions, the view options, projects), `select-more`, `tag-into`, `task-menu`, `nest`, `tie`, `task-rename`. Menus get "Select" and Move up / Move down (stages, tags, tasks: `stepBefore`, `tagNeighbours`, `nestTargets`). With the keyboard up a sheet sits above it: `--kb` (the keyboard's height) and `--vvh` (the visible height) are set on `<html>` from `visualViewport`.
  - **Touch instead of mouse.** A long press (500 ms, `longPress` / `pressJustFired` in `threadEvents.js`) opens the menu a right-click opens on the Mac. When the finger lifts, the browser would send a click to whatever is under it by then (the sheet that just opened: a menu item, or the backdrop), so once a press fires `swallowLift` cancels that touchend and drops the next click anywhere, until the next finger goes down or a second has passed. Nothing drags on a phone (`draggable` is false; Move up / down, Move into… and Reorder do it instead), there are no hover cards (a chip with several links opens a sheet), and keyboard shortcuts and "Open in T3 Code" are not shown. Return in the send box makes a new line; Send is a button. `NameInput` gets ✓ and × buttons.
  - **Home Screen.** Settings → "App on the Home Screen" (`installView` with `phone`, `phoneKind`) says how to add the page in Safari and that the Home Screen app pairs once on its own. `lib/titlebar.js` (`phoneColour`) keeps `theme-color` the colour of the top of the screen.

## Claude Code sessions

Asked for on 2026-12-17 ("I want to see all my conversations in Claude Code", "a small icon of Claude", sub-conversations
like T3 Code's; "it should continue [in the Claude Code app] when I click"). `server/claudecode.mjs` reads this Mac's;
another Mac's come through its sender (next section).

- **Source, read-only.** `<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<folder>/<sessionId>.jsonl`: exactly that glob (one
  level, never the `<sessionId>/subagents/` files as sessions). Folders whose name holds `-private-var-folders-` are
  skipped. Files are opened for reading only; a test proves the bytes never change. Tests never read the real `~/.claude`
  (`startServer` reads none unless `claudeHome` is given; the program passes it, `T3_BOARD_NO_CLAUDE=1` turns it off;
  tests pass a fixture folder or a ready-made reader as `claude`).
- **The Claude app's list, read-only.** `~/Library/Application Support/Claude/claude-code-sessions/<a>/<b>/local_<id>.json`
  (`claudeAppDir`, passed by the program next to `claudeHome`): one record per session of the Claude desktop app,
  keyed by `cliSessionId` = the transcript's id. Used: `title` (wins over the transcript's), `isArchived` (settled at
  once) and `archiveSetAtMs` (when it was last archived or unarchived there; a row carries it as `archivedAt` only
  while archived), `scheduledTaskId` (hidden, like a scheduled run), `forkedFromSessionId` / `spawnedFrom.sessionId` (app ids,
  mapped through `sessionId` → `cliSessionId`: the parent it nests under; a fork when `forkedFromSessionId` is set or
  `spawnedFrom.userFork`, else a side session nested without the fork mark). A session the app lists is shown even
  without a prompt typed at its start (a side session's first prompt is the app's). Records are looked at every 30 s,
  each re-read only when its mtime changed; a broken one is skipped. `claude.inApp` says the app lists it.
- **How much is read.** The first 64 KB (start time, first prompt, fork link, scheduled mark, first entrypoint) and the
  last 64 KB (everything else but pull requests). A part with no message line grows by doubling up to 2 MB. A file of
  128 KB or less is read once. Pull requests: every `pr-link` line in a shown file (Claude Code repeats only the newest
  one near the end), scanned in full once (only lines holding `"pr-link"` are parsed; a line over 1 MB is passed over),
  then only from where the last scan stopped; a shorter file is scanned again. Cached per (path, mtime, size). Every 5 s
  a stat pass re-reads only changed files; the reader's `version()` is part of the state cache key and a change sends
  SSE `changed {what:'t3'}`. Only a shown file (or one whose shown flag flips, or a shown one removed) moves the version:
  T3 Code runs and scheduled runs change all the time and are not on the board. The version also moves when only time
  changed what is shown (a session going quiet), by comparing a signature of the rows (which also holds `archived`
  and `archivedAt`: the Unsettle mark reads them even on a row that already looks settled, and a sender pushes only
  when the version moves). Errors never break the board: an unreadable file
  or a bad JSON line is skipped; `warnings` says so only when the projects folder exists and cannot be read.
- **Which sessions show.** Entrypoint is not `t3-code`, neither the first value in the head (a T3 Code run later
  resumed with `claude --resume` stays T3 Code's, so it is not listed twice) nor the last one in the tail, on a user /
  assistant / system / attachment line (T3 Code lists those itself); the first user line was not sent by a schedule (`turnOrigin: "scheduled"`);
  and there is at least one real prompt. A real prompt is a `user` line with no `toolUseResult`, not `isMeta` /
  `isCompactSummary` / `isSidechain`, `promptSource` not `system`, `turnOrigin` not task_notification / peer / scheduled /
  host_synthetic, `origin.kind` missing or `human`, text content and no `tool_result` block, and text that does not start
  with `<command-name>`, `<command-message>`, `<local-command-`, `[Request interrupted`, `<task-notification>`,
  `<system-reminder>`, `Caveat:` or `<bash-`. Kept: cli, claude-desktop, sdk-*.
- **Fields.** The same thread object as a T3 one (raw rows go through `deriveThread`), plus `source: 'claude'`,
  `openUrl: claude://resume?session=<sessionId>` (the Claude app's own link: it opens that session, importing a terminal
  session first; seen in `claude --desktop --resume` and the app's log "Resume deep link") and
  `claude: { sessionId, cwd, entrypoint, resume, inApp }`, where `resume` is
  `cd '<cwd>' && claude --resume <id>` (the folder single-quoted, a quote inside it escaped). `id` is
  `claude:<sessionId>` (no clash with T3 ids; the store and routes take it as it is). `machine` is this Mac
  (`local: true`). Title: the last `custom-title`, else the last `ai-title`, else the first real prompt (masked, about 80
  characters), else "Claude Code session"; the Claude app's title wins over all of them. `createdAt`: the first line's time; `lastActivityAt`: the last user /
  assistant line's time, else the file's mtime. `branch`: `gitBranch` of the last message line (`HEAD` means none);
  `worktreePath`: its `cwd`. `lastUserText` / `lastAssistantText` from the tail (masked and cut by `deriveThread`).
  `model`: the last assistant message's. Pull requests: `pr-link` lines (`prNumber`, `prRepository`, `prUrl`), so the
  live PR overlay, the integration loop and ticket ids from PR branches work as for T3.
- **Projects.** A session's `cwd` belongs to the T3 project on this Mac whose workspace root is that folder or holds it
  (the deepest one). Otherwise it gets `{ id: 'claude-project:<cwd>', title: <folder name>, workspaceRoot, machineId:
  this Mac, source: 'claude' }`, listed in `projects`. `projectPlace` answers `'claude'` for those, so
  `POST /api/threads/start` refuses them, the start box does not offer them, and the bug button never picks one.
- **Status (honest and simple).** A pending `AskUserQuestion` tool call (no matching `tool_result`, no later prompt or
  interrupt) → `input` (lane needs-me, with its question). A pending `ExitPlanMode` → `approval` ("A plan is waiting
  for your approval"). The last message is an assistant turn that ended (`end_turn` / `stop_sequence`) → `ready` with a
  completed run (so "ended on a question" can show, as for T3). The last user line is `[Request interrupted…` → `idle`.
  The file changed in the last 90 s, or a subagent is running → `working`. A quiet file (over 90 s) with another tool
  call pending (not `Agent` / `Task`): the transcript cannot tell a permission prompt from a slow silent tool, so the
  last prompt's `permissionMode` decides. `bypassPermissions` / `dontAsk` (nothing can ask) → `working` for 30 minutes,
  then `idle`; any other or unknown mode → `approval`, "<Tool> has been waiting: it may need your approval" (lane
  needs-me). Anything else (a prompt with no answer) → `idle`. A question, plan or tool call left waiting for more than
  7 days (the terminal was closed or the process killed, so no answer will come) → `idle`. No "got no answer" alarm
  (the run's request time is the last prompt's, so the rule never fires). A session that is not working or waiting on
  the person and whose last activity is more than 30 days old (7 until the owner said "i don't see here my claude code
  convos"), or that is archived in the Claude app, looks settled (`section: 'settled'`, lane `done`), so Open
  is not flooded; it still shows in Settled and in a view with Settled switched on. Hide works as for any session.
  The owner's own Settle / Unsettle (next bullet) goes over that.
- **Settle and Unsettle** (asked 2026-12-18: "why I can't settle it or archive"; `server/claudesettle.mjs`, pure). The
  board never writes Claude Code's files or the Claude app's, so the mark lives in the board's own data:
  `board.claudeSettle["claude:<sessionId>"] = { state: 'settled' | 'open', at, lastActivityAt, archived, archivedAt, goneAt }`
  (`at` when it was pressed, this Mac's clock; `lastActivityAt`, `archived` and `archivedAt` what the chat was then,
  so another Mac's clock never matters). It works the same for this Mac's chats and the ones another Mac sends (the sender is never
  asked). Settle writes `settled` (none when the chat is settled by itself already: then any `open` mark goes);
  Unsettle writes `open` only for a chat settled by itself (archived in the app or quiet 30 days), else it drops the
  mark. The rule, applied to the raw row before `deriveThread` (`applySettleMark`), so section, lane `done`, needs-me
  and stuck follow as for a settled T3 session:
  `settled` → settled (`settledAt` = `at`) until the chat has activity newer than its `lastActivityAt` then (new
  activity brings it back to Open by itself, like T3 Code); `open` → open, unless the chat was archived in the app
  after the unsettle (archived now and not then, or archived now with an `archivedAt` newer than the mark's: an
  unarchive and a new archive between two looks still count) or has been quiet for 30 days counted from the later of
  its last activity and the unsettle. Rows are built again when the marks change (part of the cache key). Once a minute
  (`tidySettleMarks`): a chat not listed gets `goneAt`, its mark goes 30 days later (listed again: `goneAt` cleared);
  a `settled` mark the chat moved past goes; an `open` mark with no `archivedAt` (an older sender sends none) of a
  chat whose app record was read (`claude.inApp`) and says it is not archived forgets it was archived (so archiving it
  again settles it). With `archivedAt` nothing needs tidying, so a record read mid-write or a failed folder listing
  (both lose the flag for one look) never settles the chat afterwards. In a call that mixes T3 Code sessions and
  chats, the marks are written first: when board.json cannot take them the error is the answer and T3 Code is not
  asked; a T3 Code failure after that names those ids in `failed`. `thread.claude.settle` is `'settled'` / `'open'` while a mark decides, else null. Rows carry
  `archived` (the Claude app's flag, also pushed by a sender).
- **Subagents.** `<sessionId>/subagents/agent-*.meta.json` and `subagents/workflows/wf_*/agent-*.meta.json`:
  `thread.subagents = { running, total }`, running = `meta.finished` is not true and its `.jsonl` changed in the last
  90 s. The detail's `subagents[]` = `{ title: description or agentType, status: running | completed, progress: null,
  done, total: 1 }`. Looked at again when the session's file changed, while one runs, or for 10 minutes after the
  session last changed.
- **Forks and side sessions.** A forked session's first lines are copies that carry `forkedFrom: { sessionId, messageUuid }`. When that
  session is listed too, the fork gets `parentThreadId` / `rootThreadId` / `isFork` and nests like a T3 fork. Else the
  Claude app's record links it (see "The Claude app's list"). No other link between sessions was found in the
  transcripts (`leafUuid` on `last-prompt` points inside the same file).
- **Detail.** `GET /api/threads/claude:<id>` reads the last 4 MB of the file at most (`partial: true` when older history
  was not read): `{ thread, pendingQuestions, timeline, runs: null, tokens (from the last cost-state), subagents,
  lastWords, partial }`. Timeline: the last 60 items, user prompts, assistant text (blocks of one message joined), tool
  calls folded into one `tools` row ("Bash ×2, Edit"), `AskUserQuestion` as a `question` row, interrupts and API errors as
  notices. `ordinal` is the line's byte offset, so `?before=<ordinal>` reads the 4 MB before it (older pages work). Only
  the rows shown are masked: text is trimmed to 4,800 characters, masked, then cut to 1,200 (no half of a secret
  survives); last words are masked, then cut to 20,000.
- **Guards.** `POST /api/threads/organize` with rename, retitle, pin or unpin, and `POST /api/threads/send`, answer 400
  "a Claude Code session: only Settle and Unsettle work here; rename, pin or write to it in Claude Code" when any id is
  one (settle and unsettle are the board's own mark, above); start refuses a Claude project; the automatic titles skip
  them. Board data (star, tags, stage, Today, notes, priority, reminders, hide) works by id as for
  any session.
- **Page.** `t3Owned(thread)` (`lib/threads.js`) is false for them; next to every "on another computer" check it hides
  Send, Rename, New title, Pin, Open in T3 Code and Answer in T3 Code (F2 says "rename it in Claude Code"). Settle and
  Unsettle show for them everywhere a T3 session has them: the session menu (also the phone's sheet and a long press),
  the panel's button, the phone's dock and select bar, the multi-select bar, and `e`. `settleBy(thread)` (pure) says
  who settles it: `'board'` for any Claude Code chat, `'t3'` for a T3 Code session here, null for one on another
  computer; `settleState(threads, t3Ok)` gives `{ ok, why }` for a button (T3 Code down disables only when a T3 Code
  session is among them); `settleWhere` words the toast (" on the board", " in T3 Code", or nothing when mixed).
  `toggleSettle` sends T3 Code sessions and Claude Code chats in one call. The board's status columns take no drop,
  and a Today task ticked off does not settle, so neither has a Settle path. Opening works as for a T3 session but
  in the Claude app: the click (Settings → "Click on a session"), double-click, `o`, Today, the pool and the Now strip,
  the menu's and the panel's "Open in Claude" and the question's "Answer in Claude" follow `openUrl` (`openInT3`), but
  only on the Mac the chat lives on (`canOpenHere`, next section); a phone never follows it and has no open button for them. `a` opens Send only when every selected session is T3 Code's.
  The menu keeps "Copy resume command" (`copyResume`: `claude.resume` on the clipboard with a toast) for a terminal; `resumeCommand` leaves out the `cd` when the folder has a control character. The mark: icon `claude` (a plain
  four-point sparkle, filled), class `mark claude-mark`, colour `--claude` (light and dark), on list rows, phone rows,
  board cards, Today tasks (in place of the monitor icon), the phone's task line, the pool, the Now strip, the panel's
  marks and where-line ("Claude Code"), and the fork family. A "Claude Code" view (open ones) sits under Other.
- **Not done.** Search hits carry no mark, and message search does not look inside transcripts (titles are found).
  Ticket mentions in Claude messages are not read (tickets come from PR branches, titles and by hand). The real prompt
  count of a whole file is not known (only the parts read). Sessions on another Mac are read there by its sender and
  pushed here (see "Claude Code chats from another Mac (sender)").

## Claude Code chats from another Mac (sender)

Asked for on 2026-12-18 ("I have two MacBooks but I don't see it on my other Mac"). The board's Mac ("A") reads
Claude Code chats only from its own disk; the other Mac ("B") sends its own. `server/senders.mjs` on A,
`server/sender.mjs` on B. B only calls out, to A's `tailscale serve` address: nothing changes on B's port 443
(T3 Code's), and B needs no incoming port.

- **Joining, once.** On A: Settings (or `t3-board send code`) → `POST /api/senders/code` (key cookie; 409 when remote
  mode is off) answers `{ code, minutes: 10, command }`. The code works once, for 10 minutes; 10 wrong codes in 10
  minutes close joining for a while (429). `command` is the one line the owner pastes on B:
  `mkdir -p ~/.t3-board/sender-app && curl -fsSL <SENDER_SOURCE> | tar -xz -C ~/.t3-board/sender-app --strip-components 1 && ~/.t3-board/sender-app/bin/t3-board send on https://<A> <CODE>`
  (`SENDER_SOURCE`: the repo's public tarball from codeload, defined once in senders.mjs). `send on` calls
  `POST /api/push/join` and gets a token (32 random bytes, base64url, 43 characters). Joining again replaces that Mac's token.
- **The push door** (`handlePush` in server.mjs, before the key-cookie check): see rule 2. Routes and body limits:
  `join` 4 KB, `rows` 4 MB (`{ version, sentAt, ips, rows: [≤1000] }` → `{ ok, version, dropped }`; the rows replace the
  last snapshot in full), `wait` 16 KB (held up to 20 s: `{ resend: true }` at once when A's stored version differs,
  `{ want: [{ reqId, sessionId, before }] }` as soon as a panel asks for a chat, `{ organize: [{ reqId, action, ids }] }`
  as soon as a Settle asks for one, else `{}`; a new wait answers the older one with `{}`; the wait body carries
  `can: ['organize']` and `t3: { ok, error }` from a sender that can settle), `detail` 2 MB
  (`{ reqId, sessionId, before, detail | null, error? }`), `organize` 64 KB (`{ reqId, done, failed, reasons, error? }`),
  `leave` 4 KB (drops the token and everything stored). Every call from B sets when B was last heard and the address it came from.
- **Cleaning on A** (`cleanRow`, `cleanRows`, `cleanDetail`): only listed keys of the right type; `id` must be
  `claude:` + `claude.sessionId` and the session id `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`; `claude.cwd` absolute, at most
  1,024 characters, no control character (C0, DEL, C1: they would reach the pasted resume command); `archived` true or false,
  `archivedAt` a time only when archived; `claude.resume` and `openUrl` are rebuilt on A (`resumeCommand`,
  `claudeAppUrl`), never taken from B; parent and root links only to rows in the same push; pull request links
  http(s) only, at most 20 a row; title 200, the last texts 600, the pending question 1,200 characters; `projectId` set
  by A; the 1,000 newest rows. Chat contents: 60 timeline items of known kinds, 1,200 characters each, last words
  20,000, 5 pending questions, 50 subagents. Every text is masked again on A (`maskSecrets`).
- **Storage on A** (`<T3_BOARD_HOME>`, folders 700, files 600, written atomically): `senders.json`
  `{ version: 1, machines: { <id>: { name, tokenHash: "sha256:<hex>", joinedAt, ips, seenIps, remoteUrl } } }` (at most 8 Macs; the
  token itself is never written); `pushed/<sha256(id)[:16]>/rows.json` `{ machine, version, receivedAt, lastSeenAt, rows }`
  (at most once every 5 s per Mac, and on close; also when only B's waits came and `lastSeenAt` moved 5 minutes past the saved one; read back at start, so B's chats and when B was last heard stay after A restarts);
  `pushed/<…>/details/<sessionId>.json` (the newest page of a chat only; at most 50, the least recently read go first;
  a file goes when its row leaves a push, or after 30 days). IPs: the last 4 addresses B was seen at plus the ones it
  reports, kept only inside 100.64.0.0/10 and fd7a:115c:a1e0::/48. They decide which computer a page is on, never access.
- **Merge** (`baseThreads`): after the remotes, so B's T3 projects are known. A chat goes in B's T3 project whose folder
  holds it, else in `claude-project:<B id>:<cwd>` (`claudeProjectFor(cwd, projects, machineId, idPrefix)`); a row this
  Mac has itself wins. The thread carries `machine: { id: B, name, local: false }` (the name of B's T3 Code when the
  board reads it too) and `asOf` (when B was last heard, only while it is stale). B's T3 Code reader is found by
  environment id; once both were seen with the same id its address is saved as `remoteUrl` (`linkRemote`), so after a
  restart while B sleeps (its T3 Code id is known only after a read) the two are still one computer with one warning. B's id is B's T3 Code environment id
  when it has one (so its chats sit with its T3 sessions), else `sender-<uuid>` saved on B. The cache key carries
  `senders.version()`, which moves with a push, a Mac leaving, and a Mac turning stale or fresh (checked every 30 s).
- **Stale** (`ageRow`, pure): fresh while A heard from B, by A's own clock, less than 60 s ago (a wait arrives at least
  every 20 s). A stale Mac's rows: running turns to nothing (`runStatus` / `liveRunStatus` running → null, `subagentLive` 0),
  so nothing pulses as working; questions stay in needs-me; a chat quiet for 30 days settles. `state.machines` has
  `claude: { ok, lastSeenAt, error }` on B's entry (a new entry when the board does not read B's T3 Code), and a warning
  shows when B has been quiet for more than 10 minutes and its T3 Code does not already warn.
- **Chat contents** (`detail()`): fresh B → A queues `{ reqId, sessionId, before }`, answers B's open wait with it and
  waits up to 8 s for `/api/push/detail` (`elsewhere`, `readFrom`, `readAt`, `canPage: true`); the newest page is saved.
  Stale B, or no answer in time → the saved copy with `elsewhereNote` ("<B> did not answer (asleep or offline?); showing
  what was read at 14:02", `canPage: false`); nothing saved → `elsewhereError` ("no answer: is <B> awake and online?").
  Getting ahead: after each push, A asks for up to 5 chats waiting on the owner whose saved copy is older than their
  last activity, so they still show while B sleeps.
- **Viewer** (`GET /api/state` → `viewer: { machineId }`, worked out per request): no `x-forwarded-for` → this Mac; one
  of this Mac's own Tailscale addresses (`tailscale ip`, read at start and every 10 minutes, remote mode only) → this Mac;
  an address B reported or was seen at → B; else null. The page uses it to open a Claude chat only on the Mac it lives on.
- **The sender on B** (`openSender`; the LaunchAgent `com.t3-board.sender` runs `sender.mjs run`): reads B's chats with
  the unchanged `openClaudeSessions` (`CLAUDE_CONFIG_DIR` or `~/.claude`, and the Claude app's list), pushes 2 s after a
  change and at most every 3 s, pushes again at once on `resend`, keeps the wait open again as soon as each answer
  arrives, answers wanted chats 4 at a time (cut to 1.5 MB, oldest items first, `partial`). Every call gives up after
  30 s; after a failure it waits 5, 15, then 60 s. 401: it writes `removed` to its state file, notifies once and exits 0
  (`KeepAlive { SuccessfulExit: false }`, so launchd leaves it stopped). No token from the Keychain (at login it may not
  answer yet) exits 1, so launchd tries again after 30 s; only a 401 stops it for good. 426: one notification, then again after 6 hours.
  The token lives in B's Keychain (service `t3-board-sender`, account = A's address), stored by `storeToken` through
  `security -i` on stdin; it is never printed. B writes only `<T3_BOARD_HOME>/sender.json`, `sender-state.json`
  (`{ target, lastOkAt, lastError, rows, protocol, removed }`) and `logs/sender.log` (one line per change of state, and one per Settle request: see below).
- **Settle on another Mac** (asked 2026-12-18: "I cannot [settle] because it says it's running on a different device";
  the board reads B's T3 Code with a read-only token). The only write path to B: B's own sender, with B's own T3 Code.
  - *Routing.* B's sender id is B's T3 Code environment id (`machineIdentity`), which is the `environmentId` t3remote reads
    and the `machine.id` of B's sessions. `POST /api/threads/organize` groups the ids of other computers by `machine.id`.
  - *Ready or not* (`settleReadiness` / `settleWords` in senders.mjs, pure): no sender → "<Mac> does not send to this board
    yet: Settings → Other computers"; stale → "<Mac> did not answer (asleep or offline?)"; its last wait did not say
    `can: ['organize']` (an older sender) → "<Mac>'s sender cannot settle yet: on that Mac run t3-board send update";
    `t3.ok` false → "<Mac>: <T3 Code's error>". `/api/state` gives it as `machines[].settle`. Capabilities are only
    `organize`; anything else a wait says is dropped, nothing is saved, and a change of them sends `changed`.
  - *Asking* (`requestOrganize`): `{ reqId (24 hex), action, ids }` goes on B's held wait (at once) or its next one,
    and the board waits up to 15 s (`organizeMs`) for B to pick it up; once a wait answer carries it, up to 90 s more
    (`organizeRunMs`: B's token from `t3`, the call and the revoke can each take a while, maybe behind another call).
    `answerOrganize` counts only ids that were asked for: `done` ⊂ ids, every other asked id is `failed`, `reasons`
    masked and cut to 400 characters, an `error` fails them all with it. Not picked up in time: the job is taken off
    the queue (B never gets it) and those ids fail with "did not answer (asleep or offline?)". Picked up, no answer:
    they fail with "got it but has not answered yet; it may still happen there: look again in a minute", and B's
    answer is still taken for a minute after (then 410). Every answer (late ones too) makes the board read B's T3 Code
    list again at once (`remote.refresh({ fresh: true })`: a read already running may hold the list from before, so
    one more read follows it; the route waits at most 3 s), so the page sees the change.
  - *On B* (`openSender({ actions })`; `run` makes `createT3Actions({ t3Home: T3_HOME or ~/.t3 })` when B has T3 Code,
    i.e. its id is not `sender-…`; `T3_BOARD_NO_ACTIONS=1` switches it off): every wait says `can: ['organize']` and
    `t3: actions.status()`. Each job is checked again (`checkOrganizeJob`: only `settle` / `unsettle`, 1 to 50 ids, each a
    string of at most 200 characters with no control character; a request id that is not `[A-Za-z0-9_-]{1,64}` is
    dropped), then run with `actions.organize(ids, action)`: T3 Code's own `t3 auth session issue --scope
    orchestration:operate --ttl 2m`, one WebSocket dispatch of `thread.settle` / `thread.unsettle`, then revoke. A
    refused job is answered with its reason and runs nothing. One log line per request ("organize: settle 2 sessions: 1
    done, 1 not", or "organize: refused (…)"); no token, no ids. Nothing else is ever run for the board.
  - *Mixed calls*: this Mac's T3 Code sessions, Claude Code chats (the board's mark, written first) and each other
    computer's group run side by side; the answer lists every id in `done` or `failed`. Alone, this Mac's T3 Code error
    is still the whole answer as before.
- **Runtime on B**: Node 24 or newer (PATH, `/opt/homebrew/bin`, `/usr/local/bin`), else T3 Code's own binary
  (`T3 Code (Nightly).app` or `T3 Code.app` in /Applications or ~/Applications) with `ELECTRON_RUN_AS_NODE=1`, checked for
  Node 24; else `send on` stops with "install Node 24: brew install node". keepawake does not count that process as
  T3 Code.
- **Page: where a click opens it** (asked 2026-12-18; it also fixes a click on a Mac that is not the board's opening
  `claude://` there). `canOpenHere(thread, viewer, phone)` (`lib/threads.js`, pure): a phone, or no `openUrl`, never;
  a T3 Code session as before; a Claude Code chat only when `viewer.machineId` (from `/api/state`) is set and equals
  `thread.machine.id`. `openInT3` checks it, so every way of opening (click, double-click, `o`, Today, the pool, the Now
  strip) follows it: when it is false the page selects the chat, shows the panel and toasts "Lives on <Mac>: Copy resume
  command, then paste it in Terminal there" (with a Copy button). `livesOn(thread, viewer, phone)` gives that Mac's name
  for the words: the menu (Popover.js) and the panel (Detail.js) show "On <Mac>" in place of "Open in Claude", with
  "Copy resume command" as the panel's main button; "Answer in Claude" becomes "Answer it on <Mac>". Seen from B, A's own
  chats say "On <A>" and B's open in its Claude app. An unknown viewer (null) opens no Claude chat.
- **Page: what shows.** `elsewhereMarks(thread, now)` (pure): `chip` (B's short name, only for a Claude chat with
  `machine.local === false`) and `asOf` ("as of 14:02", `clockLabel`, while `thread.asOf` is set). Desktop rows show the
  chip when the list is not already cut by computer, and "as of"; board cards show "as of" (their foot names the
  computer); phone cards put both on the chips line, still with no open button. The panel's where-line reads
  "<project> · Claude Code · <Mac> · as of 14:02". The conversation: "Asking <Mac>…" while it loads, `elsewhereNote` as
  an amber note, "From <Mac>, read 2m ago" (`readAt`), "Load earlier" only when `canPage` is true (a later page that
  gets `elsewhereError` is a toast, not "Start of the conversation"), `elsewhereError` on the error line with "Try again".
- **Page: the computer.** `machines[].claude.ok === false` turns that computer amber, never red: the left bar's icon
  (class `is-stale`, title "Claude Code chats: last heard 2h ago") and its line in Status (`lib/status.js`, level `warn`).
  A Mac the board knows only from its sender has `claudeOnly: true`; its Status line is only about the chats.
- **Page: Settings → Other computers.** "Show another Mac's Claude Code chats" calls `POST /api/senders/code` and shows
  `command` with a Copy button and "Run this in Terminal on the other Mac. Valid 10 minutes, once." (the server's error,
  e.g. remote mode off, shows in place). Below, every Mac with `claude`: "last heard 2m ago" and "Stop showing" (asks
  once more, then `DELETE /api/senders/:id`). A phone shows the list only, with "do this from the other Mac's browser".
  Styles (`styles.css`, `phone.css`): `.mac-chip`, `.as-of`, `.rail-item.is-stale`, `.on-mac`, `.elsewhere-note`,
  `.tl-read`, `.sender-command`, `.sender-row`, `.btn-danger`, all on the theme's variables (light and dark).
  `dev/mock-server.mjs` shows one such chat ("Audit the onboarding copy…", stale, with a title long enough to wrap on a board card) on its second computer;
  `MOCK_VIEWER=far` makes the page the second computer.

## Keeping this Mac reachable (`server/keepawake.mjs`)

Asked for by the owner on 2026-12-17: the board, T3 Code and Tailscale must stay reachable from the second Mac while
this one runs on battery, "never turn off, only if it dies". Found the same day: the Mac slept on battery after one
minute idle (`pmset` `sleep 1`) or with the lid closed, and nothing on it answered until someone woke it; T3 Code holds
`caffeinate -i` only while its agents work.

- **Off unless switched on**: `bin/t3-board keepawake on` writes and loads the LaunchAgent `com.t3-board.keepawake`
  (RunAtLoad, KeepAlive, ThrottleInterval 30) that runs the main checkout's `server/keepawake.mjs`; `off` unloads it
  and moves the plist to `<T3_BOARD_HOME>/keepawake.plist.off`; `status` reads `<T3_BOARD_HOME>/keepawake.json` and the
  last lines of `<T3_BOARD_HOME>/logs/keepawake.log`. It is a separate process so a stuck board is still noticed.
- **Awake**: for as long as it runs it holds `caffeinate -i -w <its pid>` (idle sleep off, also on battery; the display
  still sleeps; started again 5 s after it ends). Closing the lid still sleeps the Mac: only root can change that
  (`sudo pmset -a disablesleep 1`, back with `0`); the script never asks for root, `on` and `status` say how.
- **Every minute** (`tick`): `probeAll` reads `tailscale status --json` (BackendState; it exits non-zero when stopped
  or logged out but still prints it), `tailscale serve status --json` (a handler proxying to `http://127.0.0.1:<PORT>`),
  `ps -axo pid=,args=` for a process of `<T3 app>.app/Contents/MacOS/` that is not the board's sender (`server/sender.mjs`
  may run on T3 Code's binary as plain Node; `t3Running`; the name regex-escaped: `T3 Code (Nightly)` has parentheses; the app
  is the first of `T3 Code (Nightly)`, `T3 Code` found in /Applications or ~/Applications, or `T3_KEEPAWAKE_T3_APP`),
  GET on T3 Code's `http://127.0.0.1:<port>/.well-known/t3/environment` (the port from
  `<T3_HOME>/userdata/server-runtime.json`, 3773 without it) (a 200 holding `"serverVersion"`: T3 Code answers
  every other path with its page and 200) and the board's URL (any status under 500 counts), `launchctl print` of the
  board's login item, `remote.json` / `T3_BOARD_REMOTE_HOST` (remote mode), and `pmset -g` (`SleepDisabled`).
- **Rules** (`decide`, pure and unit-tested):
  Tailscale not answering for 2 checks -> `open -g -a Tailscale`. `Stopped` -> `tailscale up` at once (no flags: it
  only switches it back on; only a person or a program stops it, and the owner wants it on always). The two keep
  their own counters and their own 5-minute wait, so opening the app never delays the `tailscale up` after it. `NeedsLogin` / `NeedsMachineAuth` -> a notification, no fix (only the owner can log in).
  `Starting` / unknown -> wait. Remote mode, Tailscale running and the board's handler missing for 2 checks ->
  `tailscale serve --bg --https=443 http://127.0.0.1:<PORT>`. T3 Code not running for 2 checks (one miss is an
  update restarting it) -> `open -g -a "<T3 app>"` (`T3_KEEPAWAKE_T3_APP`, default `T3 Code (Nightly)`). T3 Code
  running but its port silent for 5 checks -> a notification only: restarting it would stop running agents. The
  board silent for 2 checks while its login item is loaded -> `launchctl kickstart -k`; not loaded = stopped on
  purpose, left alone. Each part is fixed at most once per 5 minutes; a part still down at its 7th check in a row
  (6th for a stopped Tailscale) gets one notification (`osascript display notification`), and a "fine again" line when it comes back.
- **Commands** run in their own process group with a time limit; on timeout the whole group is killed (the
  `/usr/local/bin/tailscale` wrapper would leave the real CLI running). That wrapper is used first: the app's own
  binary, run straight from a LaunchAgent, does not answer as the CLI (it does from a shell).
- **Writes** only its own files: the log (one line per action or problem, not per check) and `keepawake.json`
  (last check, remote mode, what each part looked like, open problems), both mode 600. `on` waits up to 15 s for
  the first check and fails with the last lines of `keepawake.err.log` when none comes; `status` calls a check
  older than 3 minutes stale.
- Test settings: `T3_KEEPAWAKE_DRY_RUN=1` (log what it would do, do nothing), `T3_KEEPAWAKE_NO_CAFFEINATE=1`,
  `T3_KEEPAWAKE_EVERY_MS`, `T3_KEEPAWAKE_TAILSCALE` (the CLI's path), `T3_KEEPAWAKE_T3_URL`.

## Running

- `node server/server.mjs` then open `http://127.0.0.1:3774`.
- `bin/t3-board` : `start | stop | status | open | install | uninstall | logs | keepawake on|off|status | send …`. `send code` (on the board's Mac) prints the line to paste on another Mac; there `send on <https://board> <CODE>` joins, writes `<T3_BOARD_HOME>/sender.json` and the LaunchAgent `com.t3-board.sender` (RunAtLoad, `KeepAlive { SuccessfulExit: false }`, ThrottleInterval 30, logs in `<T3_BOARD_HOME>/logs/`) and waits up to 20 s for its first answer (it stops a running sender first, and loads it again when the join fails, so a wrong or used code leaves a sending Mac sending); `send off` tells the board it leaves, unloads it, moves the plist to `<T3_BOARD_HOME>/sender.plist.off` and drops the Keychain item; `send status`; `send update` fetches the source again and restarts it; `doctor` has a `sender` line when `sender.json` exists. `install` writes a per-user LaunchAgent `com.t3-board.server` (KeepAlive, logs in `~/.t3-board/logs/`) that runs the main checkout's `server/server.mjs` with the `node` found at install time. The login item is used only on port 3774; with any other `PORT` the launcher runs a plain background process with a pid file in `T3_BOARD_HOME`.
- `npm test` = `node --test "test/*.test.mjs"` (plain `node --test test/` fails on Node 24: it takes `test/` for a file).
