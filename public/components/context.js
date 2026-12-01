import { createContext, useContext } from '../vendor/htm-preact.js';

// `{ s, d, a }`: the store state, values derived from it for this render, and the actions.
export const AppCtx = createContext(null);

export function useApp() {
  return useContext(AppCtx);
}

export function cx(...parts) {
  return parts.filter(Boolean).join(' ');
}

/** A point just under an element, for anchoring menus to the button that opened them. */
export function below(element) {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.bottom + 4, top: rect.top - 4, right: rect.right };
}
