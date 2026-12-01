// Light markdown for notes: links, **bold**, `code`, bullet and numbered lists.
// Pure: turns text into plain data; the page renders that data as elements, so
// note text never reaches innerHTML.

const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(\[[^\]\n]+\]\([^)\s]+\))|(https?:\/\/[^\s<>]+)/g;
const TRAILING = /[.,;:!?'")\]]+$/;
const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,3}[.)]\s+(.*)$/;

/** Only web and mail links are followed; anything else stays plain text. */
export function safeHref(url) {
  const text = String(url ?? '').trim();
  return /^(https?:\/\/|mailto:)/i.test(text) ? text : null;
}

function pushText(tokens, text) {
  if (!text) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === 'text') last.text += text;
  else tokens.push({ type: 'text', text });
}

function linkToken(match) {
  const cut = match.indexOf('](');
  const text = match.slice(1, cut);
  const href = safeHref(match.slice(cut + 2, -1));
  return href ? { type: 'link', text, href } : { type: 'text', text: match };
}

/** `[{ type: 'text'|'bold'|'code'|'link', text, href?, children? }]` */
export function parseInline(text) {
  const source = String(text ?? '');
  const tokens = [];
  let last = 0;
  for (const match of source.matchAll(INLINE)) {
    pushText(tokens, source.slice(last, match.index));
    let consumed = match[0].length;
    if (match[1]) {
      tokens.push({ type: 'code', text: match[1].slice(1, -1) });
    } else if (match[2]) {
      tokens.push({ type: 'bold', text: match[2].slice(2, -2), children: parseInline(match[2].slice(2, -2)) });
    } else if (match[3]) {
      const token = linkToken(match[3]);
      if (token.type === 'text') pushText(tokens, token.text);
      else tokens.push(token);
    } else {
      const url = match[4].replace(TRAILING, '');
      consumed = url.length;
      tokens.push({ type: 'link', text: url, href: url });
    }
    // Punctuation trimmed off a bare URL is picked up again as text before the next match.
    last = match.index + consumed;
  }
  pushText(tokens, source.slice(last));
  return tokens;
}

/** `[{ type: 'p', lines: [tokens] } | { type: 'ul'|'ol', items: [tokens] }]` */
export function parseMarkdown(text) {
  const blocks = [];
  let open = null;
  const add = (type, key, value) => {
    if (!open || open.type !== type) {
      open = { type, [key]: [] };
      blocks.push(open);
    }
    open[key].push(parseInline(value));
  };
  for (const line of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet) add('ul', 'items', bullet[1]);
    else if (numbered) add('ol', 'items', numbered[1]);
    else if (line.trim() === '') open = null;
    else add('p', 'lines', line.trim());
  }
  return blocks;
}
