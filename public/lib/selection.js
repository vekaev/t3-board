// Selection maths over an ordered list of ids. Pure.

/** The ids from `anchorId` to `targetId` inclusive, in list order. */
export function rangeBetween(orderedIds, anchorId, targetId) {
  const a = orderedIds.indexOf(anchorId);
  const b = orderedIds.indexOf(targetId);
  if (b === -1) return [];
  if (a === -1) return [targetId];
  return orderedIds.slice(Math.min(a, b), Math.max(a, b) + 1);
}

export function toggleId(ids, id) {
  return ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id];
}

/** The id `delta` steps from `currentId`, clamped to the list; the first (or last) when nothing is selected. */
export function stepId(orderedIds, currentId, delta) {
  if (orderedIds.length === 0) return null;
  const index = orderedIds.indexOf(currentId);
  if (index === -1) return delta >= 0 ? orderedIds[0] : orderedIds[orderedIds.length - 1];
  return orderedIds[Math.min(orderedIds.length - 1, Math.max(0, index + delta))];
}

/** Left/right on the board: the card at the same height in the next column that has cards. */
export function stepColumn(columns, currentId, delta) {
  const col = columns.findIndex((ids) => ids.includes(currentId));
  if (col === -1) return columns.find((ids) => ids.length)?.[0] ?? null;
  const row = columns[col].indexOf(currentId);
  for (let i = col + delta; i >= 0 && i < columns.length; i += delta) {
    if (columns[i].length) return columns[i][Math.min(row, columns[i].length - 1)];
  }
  return currentId;
}

/** Drops ids that are no longer listed. */
export function pruneIds(ids, known) {
  return ids.filter((id) => known.has(id));
}
