// Ready messages for agents, offered by "Send to the agent…"; a click sends at once. Each person keeps
// their own list in Settings (their own slash commands, for example). Until they change it, these plain
// messages, which any agent understands with no skills installed.

export const DEFAULT_PROMPTS = [
  { id: 'p_status', title: 'Status', text: 'Where does this stand? In a few lines: what is done, what is left, and what you need from me.' },
  { id: 'p_review', title: 'Address PR review comments', text: 'Read the review comments on this pull request. Fix what is right, reply to the rest with your reason, then push and tell me what changed.' },
  { id: 'p_check', title: 'Check your work', text: 'Check your work before we go on: run the tests, read your diff for mistakes and leftovers, and tell me what you found.' },
];

/** The list to show: the saved one, or the defaults when none was saved. */
export function promptList(board) {
  return Array.isArray(board?.prompts) ? board.prompts : DEFAULT_PROMPTS;
}

/** The first line of a message, for the list. */
export function promptPreview(text) {
  return String(text ?? '').split('\n').find((line) => line.trim())?.trim() ?? '';
}

/**
 * A command for the agent of one session: Claude Code takes `/skill`, Codex takes `$skill`.
 * Only a message that starts with a command changes; anything else goes as written.
 */
export function commandFor(text, model) {
  const message = String(text ?? '');
  const codex = /gpt|codex|openai|\bo[1-9]\b/i.test(String(model ?? ''));
  if (codex && /^\/[a-z0-9][\w-]*/i.test(message)) return `$${message.slice(1)}`;
  if (!codex && /^\$[a-z0-9][\w-]*/i.test(message)) return `/${message.slice(1)}`;
  return message;
}
