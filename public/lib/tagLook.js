// How a tag looks: its colour and its emoji. Pure, no network: everything is worked out from the
// board's own data, in the page.
//
// Colour. A tag the owner gave a colour keeps it. A top tag without one takes a palette colour by
// itself. A subtag without one is a shade of its parent's colour: the same colour, moved a little
// in lightness, strength and hue, so a family reads as one.
//
// Emoji. `icon` on a tag: null = guess one from the name, 'none' = never, anything else = chosen.

import { FOLDER_COLORS } from './folders.js';

/** Palette colours a top tag takes by itself, in this order. Grey is left for the owner to pick. */
export const AUTO_COLORS = ['blue', 'green', 'amber', 'violet', 'teal', 'pink', 'red'];

export const NO_EMOJI = 'none';

// One step per subtag, by the order the subtags were made: [lightness, strength, hue in degrees].
const SHADES = [
  [0.09, 0.95, 8],
  [-0.03, 1, -14],
  [0.15, 0.75, -4],
  [0.03, 0.9, 20],
  [0.19, 0.6, 12],
  [-0.07, 0.9, 4],
  [0.11, 0.8, -22],
  [0.05, 0.65, -10],
];
// A subtag of a subtag moves less far from its parent than the parent did from its own.
const DEEPER = 0.6;

const HEX = /^#[0-9a-fA-F]{3,8}$/;

const validColor = (color) => typeof color === 'string' && (FOLDER_COLORS.includes(color) || HEX.test(color));

// Oldest first. A tag with no date yet (just made, not saved) goes last, so it never pushes the others along.
function byCreation(a, b) {
  const [x, y] = [a.createdAt || '\uffff', b.createdAt || '\uffff'];
  return x.localeCompare(y) || String(a.id).localeCompare(String(b.id));
}

// Words that name a picture. A tag's words are tried left to right; the first hit wins.
const WORDS = {
  // product areas
  ui: '🎨', ux: '🎨', design: '🎨', style: '🎨', styles: '🎨', theme: '🎨', css: '🎨', layout: '📐', frontend: '🎨',
  speed: '⚡', perf: '⚡', performance: '⚡', fast: '⚡', latency: '⚡', optimize: '⚡', optimization: '⚡',
  integration: '🔌', integrations: '🔌', plugin: '🔌', plugins: '🔌', connector: '🔌', connectors: '🔌', webhook: '🪝', webhooks: '🪝', hook: '🪝', hooks: '🪝',
  e2e: '🧪', test: '🧪', tests: '🧪', testing: '🧪', qa: '🧪', spec: '🧪', eval: '🧪', evals: '🧪', experiment: '🧪', experiments: '🧪',
  device: '📱', devices: '📱', mobile: '📱', phone: '📱', ios: '📱', iphone: '📱', android: '🤖', tablet: '📱', ipad: '📱',
  camera: '📷', photo: '📷', photos: '📷', image: '🖼️', images: '🖼️', picture: '🖼️', gallery: '🖼️', video: '🎬', videos: '🎬', recording: '⏺️', stream: '📡', streaming: '📡',
  sound: '🔊', audio: '🔊', voice: '🎙️', mic: '🎙️', microphone: '🎙️', speaker: '🔊', music: '🎵', tts: '🗣️', speech: '🗣️', transcript: '📝', transcription: '📝',
  screen: '🖥️', display: '🖥️', monitor: '🖥️', desktop: '🖥️', mac: '💻', macos: '💻', laptop: '💻', window: '🪟', windows: '🪟',
  admin: '🛡️', permissions: '🛡️', roles: '🛡️', access: '🔑', auth: '🔑', login: '🔑', signin: '🔑', sso: '🔑', oauth: '🔑', password: '🔑', token: '🔑', tokens: '🔑', keys: '🔑',
  security: '🔒', secure: '🔒', privacy: '🔒', secret: '🔒', secrets: '🔒', compliance: '⚖️', legal: '⚖️', policy: '⚖️',
  billing: '💳', payment: '💳', payments: '💳', pay: '💳', stripe: '💳', invoice: '🧾', invoices: '🧾', receipt: '🧾', pricing: '🏷️', price: '🏷️', plans: '🏷️',
  money: '💰', finance: '💰', revenue: '💰', budget: '💰', cost: '💰', costs: '💰', credits: '🪙', usage: '📊', subscription: '🔁', subscriptions: '🔁', coupon: '🎟️', coupons: '🎟️',
  // engineering
  api: '🧩', sdk: '🧩', backend: '⚙️', server: '🗄️', servers: '🗄️', service: '⚙️', services: '⚙️', infra: '🏗️', infrastructure: '🏗️', platform: '🏗️', devops: '🏗️',
  db: '🗃️', database: '🗃️', sql: '🗃️', postgres: '🗃️', migration: '🚚', migrations: '🚚', data: '📊', storage: '💾', cache: '💾', backup: '💾', backups: '💾',
  bug: '🐛', bugs: '🐛', fix: '🔧', fixes: '🔧', hotfix: '🚒', incident: '🚨', incidents: '🚨', alert: '🚨', alerts: '🚨', oncall: '🚨', outage: '🚨', error: '❗', errors: '❗',
  deploy: '🚀', deployment: '🚀', release: '🚀', releases: '🚀', launch: '🚀', ship: '🚀', shipping: '🚀', rollout: '🚀', ci: '🔁', cd: '🔁', pipeline: '🔁', build: '🔨', builds: '🔨',
  refactor: '♻️', cleanup: '🧹', chore: '🧹', chores: '🧹', debt: '🧹', maintenance: '🧰', tools: '🧰', tooling: '🧰', scripts: '📜', config: '🎛️', settings: '🎛️', flags: '🚩', flag: '🚩',
  docs: '📚', doc: '📚', documentation: '📚', guide: '📚', guides: '📚', readme: '📚', wiki: '📚', notes: '📝', writing: '✍️', blog: '✍️', content: '✍️', copy: '✍️',
  logs: '📜', logging: '📜', metrics: '📈', analytics: '📈', dashboard: '📈', dashboards: '📈', monitoring: '📈', observability: '🔭', tracing: '🔭', report: '📊', reports: '📊',
  ai: '🤖', llm: '🤖', model: '🤖', models: '🤖', agent: '🤖', agents: '🤖', bot: '🤖', bots: '🤖', prompt: '💬', prompts: '💬', ml: '🧠', training: '🧠', research: '🔬',
  chat: '💬', messages: '💬', messaging: '💬', conversation: '💬', conversations: '💬', comments: '💬', email: '✉️', mail: '✉️', notifications: '🔔', notification: '🔔', push: '🔔', reminders: '⏰',
  search: '🔎', find: '🔎', filter: '🔎', map: '🗺️', maps: '🗺️', location: '📍', calendar: '📅', schedule: '📅', scheduling: '📅', time: '⏱️', timer: '⏱️',
  network: '🌐', web: '🌐', site: '🌐', website: '🌐', browser: '🌐', dns: '🌐', domain: '🌐', cloud: '☁️', aws: '☁️', sync: '🔄', import: '📥', export: '📤', upload: '📤', download: '📥',
  // people and work
  user: '👤', users: '👥', account: '👤', accounts: '👥', profile: '👤', team: '👥', teams: '👥', people: '👥', customer: '🤝', customers: '🤝', support: '🛟', help: '🛟', onboarding: '👋',
  sales: '💼', marketing: '📣', growth: '🌱', seo: '🔎', ads: '📣', hiring: '🧑‍💼', recruiting: '🧑‍💼', interview: '🧑‍💼', interviews: '🧑‍💼', hr: '🧑‍💼',
  idea: '💡', ideas: '💡', plan: '🗺️', planning: '🗺️', roadmap: '🗺️', strategy: '♟️', goals: '🎯', okr: '🎯', okrs: '🎯', review: '👀', reviews: '👀', feedback: '👂', meeting: '📅', meetings: '📅',
  urgent: '🔥', hot: '🔥', priority: '🔥', blocked: '⛔', waiting: '⏳', later: '⏳', someday: '🌙', done: '✅', archive: '📦', archived: '📦', old: '📦', misc: '🗂️', other: '🗂️', inbox: '📥',
  // life
  home: '🏠', house: '🏠', family: '👨‍👩‍👧', health: '🩺', doctor: '🩺', fitness: '🏃', sport: '🏃', gym: '🏋️', food: '🍽️', travel: '✈️', trip: '✈️', car: '🚗', shopping: '🛒', shop: '🛒', store: '🛒',
  book: '📖', books: '📖', reading: '📖', study: '🎓', learning: '🎓', course: '🎓', school: '🎓', game: '🎮', games: '🎮', art: '🖌️', pottery: '🏺', ceramics: '🏺', garden: '🌿', personal: '🌿',
  hill: '⛰️', mountain: '⛰️', peak: '⛰️', summit: '⛰️', sea: '🌊', ocean: '🌊', river: '🌊', harbor: '⚓', harbour: '⚓', port: '⚓', forest: '🌲', tree: '🌲', sun: '☀️', moon: '🌙', star: '⭐', fire: '🔥', bird: '🐦', falcon: '🦅', raven: '🐦‍⬛', sparrow: '🐦', griffin: '🦅', phoenix: '🔥',
  avatar: '🧑', replica: '🧑', persona: '🎭', personas: '🎭', face: '🙂', faces: '🙂', language: '🌍', languages: '🌍', i18n: '🌍', translation: '🌍', localization: '🌍',
};

/** An emoji for a tag name, from its words; null when no word is known. Runs in the page, no network. */
export function guessEmoji(name) {
  if (typeof name !== 'string') return null;
  const words = name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  for (const word of words) {
    if (WORDS[word]) return WORDS[word];
    // "cameras" → "camera", "billed" stays unknown: only a plain plural is undone.
    if (word.length > 3 && word.endsWith('s') && WORDS[word.slice(0, -1)]) return WORDS[word.slice(0, -1)];
  }
  // Words glued together or split in the middle: "SummitUI", "e2e-tests" are found by their parts above;
  // here a known word at the start of a longer one ("billingservice").
  for (const word of words) {
    if (word.length < 6) continue;
    for (let cut = word.length - 1; cut >= 4; cut -= 1) {
      const head = word.slice(0, cut);
      if (WORDS[head]) return WORDS[head];
    }
  }
  return null;
}

/** Emojis offered in the picker (any other can be typed or pasted). */
export const EMOJI_CHOICES = [
  '🎨', '⚡', '🔌', '🧪', '📱', '📷', '🔊', '🖥️', '🛡️', '💳',
  '🚀', '🐛', '🔧', '⚙️', '🧩', '🗃️', '📚', '📈', '🤖', '💬',
  '🔑', '🔒', '🌐', '☁️', '🔔', '🔎', '👥', '🤝', '💡', '🎯',
  '🔥', '⏳', '✅', '📦', '⭐', '❤️', '🏠', '⛰️', '🌿', '🎮',
];

const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|‍|️)+$/u;
const PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|️⃣/u;

/** A chosen emoji as it may be saved: one emoji (a short run of emoji characters), else null. */
export function cleanEmoji(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 16 || !EMOJI.test(text) || !PICTURE.test(text)) return null;
  // Only the first emoji when several were typed.
  const first = typeof Intl !== 'undefined' && Intl.Segmenter
    ? [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)][0]?.segment
    : text;
  return first && PICTURE.test(first) ? first : null;
}

/**
 * The look of every live tag: Map id → {
 *   base: palette name or hex, or null when the board has no colour to give;
 *   shade: null for the base colour itself, else { l, c, h } to move it by;
 *   colorAuto: the colour was not chosen by the owner;
 *   emoji: the picture to show, or null for the plain tag mark;
 *   emojiAuto: the emoji was guessed from the name;
 * }.
 * Deleted tags keep their place in the order, so deleting one never recolours the others.
 */
export function tagLooks(board, { guess = true } = {}) {
  const folders = (board?.folders ?? []).filter((folder) => folder && folder.id != null);
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const childrenOf = new Map();
  for (const folder of folders) {
    const parentId = folder.parentId != null && byId.has(folder.parentId) ? folder.parentId : null;
    if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
    childrenOf.get(parentId).push(folder);
  }
  for (const list of childrenOf.values()) list.sort(byCreation);

  const looks = new Map();
  const emojiOf = (folder) => {
    if (folder.icon === NO_EMOJI) return { emoji: null, emojiAuto: false };
    const chosen = cleanEmoji(folder.icon);
    if (chosen) return { emoji: chosen, emojiAuto: false };
    return { emoji: guess ? guessEmoji(folder.name) : null, emojiAuto: true };
  };

  // Top tags: one without a chosen colour takes the palette colour of its place in the order the top
  // tags were made. Nothing else counts, so choosing a colour for one tag never recolours another.
  const roots = childrenOf.get(null) ?? [];
  const seen = new Set();
  const walk = (folder, look, depth) => {
    if (seen.has(folder.id)) return;
    seen.add(folder.id);
    if (!folder.deletedAt) looks.set(folder.id, { ...look, ...emojiOf(folder) });
    (childrenOf.get(folder.id) ?? []).forEach((child, index) => {
      if (validColor(child.color)) {
        walk(child, { base: child.color, shade: null, colorAuto: false }, depth + 1);
        return;
      }
      const [l, c, h] = SHADES[index % SHADES.length];
      const scale = DEEPER ** (depth - 1);
      const from = look.shade ?? { l: 0, c: 1, h: 0 };
      const shade = look.base === null ? null : {
        l: round(from.l + l * scale),
        c: round(from.c * (1 - (1 - c) * scale)),
        h: round(from.h + h * scale),
      };
      walk(child, { base: look.base, shade, colorAuto: true }, depth + 1);
    });
  };
  for (const root of roots) {
    if (validColor(root.color)) {
      walk(root, { base: root.color, shade: null, colorAuto: false }, 1);
      continue;
    }
    walk(root, { base: AUTO_COLORS[roots.indexOf(root) % AUTO_COLORS.length], shade: null, colorAuto: true }, 1);
  }
  // Tags caught in a parent loop hang off no top tag; the tree shows them at the top, so colour them so.
  for (const folder of folders) {
    if (!seen.has(folder.id)) walk(folder, { base: validColor(folder.color) ? folder.color : AUTO_COLORS[0], shade: null, colorAuto: !validColor(folder.color) }, 1);
  }
  return looks;
}

const round = (value) => Math.round(value * 1000) / 1000;
