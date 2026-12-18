// Time and number labels. Pure: no DOM, no clock of its own (callers pass `now`).

export function toMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** "now" | "7m" | "3h" | "5d" | "4mo" | "2y"; empty text for a missing time. */
export function timeLabel(iso, now = Date.now()) {
  const at = toMs(iso);
  const ref = toMs(now);
  if (at == null || ref == null) return '';
  const seconds = Math.max(0, (ref - at) / 1000);
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 60) return `${days}d`;
  if (days < 730) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

/** "just now" | "3s ago" | "2m ago" | "1h ago" for the live dot. */
export function agoLabel(at, now = Date.now()) {
  const from = toMs(at);
  const ref = toMs(now);
  if (from == null || ref == null) return '';
  const seconds = Math.max(0, Math.floor((ref - from) / 1000));
  if (seconds < 2) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function trimZero(text) {
  return text.endsWith('.0') ? text.slice(0, -2) : text;
}

/** 950 -> "950", 1500 -> "1.5k", 294000 -> "294k", 42100000 -> "42.1M". */
export function formatCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const abs = Math.abs(n);
  if (abs < 1000) return String(Math.round(n));
  const units = [['B', 1e9], ['M', 1e6], ['k', 1e3]];
  for (const [suffix, size] of units) {
    if (abs < size) continue;
    const scaled = n / size;
    return (Math.abs(scaled) < 100 ? trimZero(scaled.toFixed(1)) : String(Math.round(scaled))) + suffix;
  }
  return String(n);
}

/** 45 -> "45s", 3902 -> "1h 5m", 200000 -> "2d 7h". */
export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/** A full local date and time for tooltips; empty text for a missing time. */
export function fullTime(iso) {
  const at = toMs(iso);
  if (at == null) return '';
  return new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** For a reminder: "due" once the time has come, else "in 20m" | "in 3h" | "in 5d". */
export function untilLabel(iso, now = Date.now()) {
  const at = toMs(iso);
  const ref = toMs(now);
  if (at == null || ref == null) return '';
  const minutes = Math.ceil((at - ref) / 60000);
  if (minutes <= 0) return 'due';
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `in ${hours}h`;
  return `in ${Math.round(hours / 24)}d`;
}

/** A short local day and time for a reminder: "today 18:00" | "tomorrow 09:00" | "Mon 09:00" | "3 May 09:00". */
export function whenLabel(iso, now = Date.now()) {
  const at = toMs(iso);
  const ref = toMs(now);
  if (at == null || ref == null) return '';
  const date = new Date(at);
  const dayStart = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const days = Math.round((dayStart(at) - dayStart(ref)) / 86400000);
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  if (days > 1 && days < 7) return `${date.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`;
  return `${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}`;
}

/** A time on the clock, with the day only when it is not today: "14:02" | "Mon 14:02" | "3 May 14:02". */
export function clockLabel(iso, now = Date.now()) {
  const label = whenLabel(iso, now);
  return label.startsWith('today ') ? label.slice('today '.length) : label;
}

/** The quick choices in the "Remind me" picker, worked out from the local clock: `[{ id, label, at }]` (at = ms). */
export function reminderPresets(now = Date.now()) {
  const ref = toMs(now) ?? Date.now();
  const at = (addDays, hour) => { const d = new Date(ref); d.setDate(d.getDate() + addDays); d.setHours(hour, 0, 0, 0); return d.getTime(); };
  const here = new Date(ref);
  const untilMonday = ((8 - here.getDay()) % 7) || 7;
  const presets = [
    { id: '1h', label: 'In 1 hour', at: ref + 3600000 },
    { id: '3h', label: 'In 3 hours', at: ref + 3 * 3600000 },
  ];
  if (here.getHours() < 17) presets.push({ id: 'evening', label: 'This evening', at: at(0, 18) });
  presets.push({ id: 'tomorrow', label: 'Tomorrow morning', at: at(1, 9) });
  if (untilMonday > 1) presets.push({ id: 'monday', label: 'Next Monday', at: at(untilMonday, 9) });
  return presets;
}

/** ms -> the value a datetime-local input wants ("2030-05-01T09:00"), in local time. */
export function toLocalInput(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
