// Is the owner in the middle of typing? Pure: takes the focused element (or anything shaped like one).

const TEXT_TYPES = new Set(['', 'text', 'search', 'url', 'email', 'tel', 'password', 'number', 'date', 'time', 'datetime-local']);

/** A field that holds typed text: a textarea, a text-like input, or editable content. Not a checkbox or a button. */
export function isTextField(el) {
  if (!el || !el.tagName) return false;
  if (el.isContentEditable) return true;
  const tag = String(el.tagName).toUpperCase();
  if (tag === 'TEXTAREA') return true;
  return tag === 'INPUT' && TEXT_TYPES.has(String(el.type ?? '').toLowerCase());
}

/**
 * Must the page leave the owner alone right now (no reload under their hands)?
 * Yes while a text field with something typed in it has the cursor. An empty field does not count:
 * the cursor can rest in one for hours. (A name being edited is held back separately, by the page.)
 */
export function busyTyping(el) {
  if (!isTextField(el)) return false;
  return Boolean(el.value);
}
