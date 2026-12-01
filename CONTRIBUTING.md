# Contributing to T3 Board

Thanks for helping. The board is small on purpose: Node 24 with no dependencies and no build step for the server and
page, and one Swift file for the Mac app.

## Quick start

```bash
git clone https://github.com/vekaev/t3-board && cd t3-board
npm test                          # every test, on a made-up copy of T3 Code's data
node dev/mock-server.mjs          # the page with invented data on http://127.0.0.1:3791
bin/t3-board setup                # your real board, from this checkout (login item, browser let in)
mac/build.sh --install            # the Mac app from this checkout (needs Xcode's command line tools)
```

Read [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) before changing code: the rules (read-only on T3 Code's data,
127.0.0.1 only, what may change T3 Code and how), the data and the JSON API. [`docs/PLAN.md`](docs/PLAN.md) lists
what is open.

## Found a bug?

Press the bug button (bottom left of the board). It starts a T3 Code session in this repo with your words, the
page's recent errors and the server's last log lines; the agent there reproduces it, fixes it with a test and opens
a pull request. Or open an issue with what you did, what you expected and what happened.

## Pull requests

1. Branch from `main`, one change per pull request.
2. Add or change a test that fails without your change; `npm test` must pass. CI runs it on every pull request.
3. For the page, look at it in light and dark (`node dev/mock-server.mjs`), and say in the pull request what you
   checked and what you could not.
4. Update `docs/ARCHITECTURE.md` when a rule, a route or the data changes, and `docs/PLAN.md` when a feature lands.
5. Run `dev/privacy-check` before you push.

## Keep it free of private data

This repo is public. Never commit your name, email, machine names, network addresses, tokens or keys, real session
titles, real tickets or other people's data: tests and screenshots use the invented data in `test/fixture.mjs` and
`dev/mock-server.mjs`. Never read or change a real `~/.t3-board` or T3 Code's database in a test.

## Agents

Claude Code, Codex and others: [`AGENTS.md`](AGENTS.md) is for you (install, fix, bug reports, and the rules above).
