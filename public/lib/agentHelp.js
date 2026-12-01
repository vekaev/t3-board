// "Copy for your agent": when the board needs something only the person's machine can give (a pairing code,
// a logged-in Linear or GitHub command, T3 Code's t3 command), the page offers a ready request to paste into
// Claude Code, Codex or another agent. Pure: builds the text; `folder` is the board's folder on this Mac
// (from /api/agent-hints), null when the page is opened from another Mac.

const where = (folder) => (folder ? `${folder}/bin/t3-board` : 'bin/t3-board (in the folder of the t3-board repo on the Mac that runs the board)');

const doctor = (folder) => `Then run \`${where(folder)} doctor\` and tell me what it says.`;

/** The request for `kind`: 'pair' | 'linear' | 'github' | 't3' | 'doctor'. `error` is what the board saw. */
export function agentRequest(kind, { folder = null, error = '', ask = null } = {}) {
  const saw = error ? ` It says: "${String(error).slice(0, 200)}".` : '';
  switch (kind) {
    case 'pair':
      // With a request id from the page, approving it lets the page in by itself: nothing to paste.
      if (ask) {
        return `T3 Board (my local page for T3 Code sessions) asks to be let in. Please run \`${where(folder)} pair --approve ${ask}\` on the Mac that runs the board; the page then lets itself in. The request lasts 10 minutes. If it says the board is not running, run \`${where(folder)} setup\` first.`;
      }
      return folder
        ? `T3 Board (my local page for T3 Code sessions) asks this browser for a pairing code. Please run \`${where(folder)} pair --copy\`: it puts a one-time code on my clipboard, and I paste it into the page. If it says the board is not running, run \`${where(folder)} setup\` first.`
        : `T3 Board, opened from another Mac, asks this browser for a pairing code. On the Mac that runs the board, run \`${where(null)} pair\` and tell me the code (it works once, for 10 minutes).`;
    case 'linear':
      return `T3 Board cannot read my Linear tickets.${saw} Please set up the \`linear\` command (github.com/schpet/linear-cli): if it is missing, \`brew install schpet/tap/linear\`; then log in with \`linear auth login\`, which needs a Linear API key (Linear → Settings → Security & access → Personal API keys; ask me for it, do not make one yourself). Check it with \`linear team list --json --no-input\`. ${doctor(folder)}`;
    case 'github':
      return `T3 Board cannot read GitHub pull requests.${saw} Please set up the \`gh\` command: if it is missing, \`brew install gh\`; then \`gh auth login\` (I will finish the login in the browser). Check it with \`gh auth status\`. ${doctor(folder)}`;
    case 'clone':
      return `I want T3 Board's bug button to work: it starts a T3 Code session in the board's own code. Please clone the board's repo (github.com/vekaev/t3-board, with \`git clone https://github.com/vekaev/t3-board\`) to ~/t3-board if it is not on this Mac yet, add it to T3 Code with \`t3 project add ~/t3-board --title t3-board\` (T3 Code's command is in ~/.t3/bin), and tell me when to press the bug button again.`;
    case 't3':
      return `T3 Board cannot use T3 Code's \`t3\` command, so Settle, rename, send and start do not work.${saw} Please find it: T3 Code keeps it in \`~/.t3/bin/t3\` (the Nightly build installs it there), or it may be on the PATH (\`which t3\`). If T3 Code is not running, ask me to open it. ${doctor(folder)}`;
    default:
      return `Please check my T3 Board install: run \`${where(folder)} doctor\` and fix what it lists, asking me for anything only I can give (logins, API keys).`;
  }
}
