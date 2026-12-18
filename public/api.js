// The JSON API, one function per call. Every call that changes something sends
// the `x-t3-board: 1` header the server asks for.

const WRITE_HEADERS = { 'content-type': 'application/json', 'x-t3-board': '1' };

async function request(method, path, body) {
  const write = method !== 'GET';
  const res = await fetch(path, {
    method,
    cache: 'no-store',
    headers: write ? WRITE_HEADERS : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* an empty or non-JSON answer */ }
  if (!res.ok) {
    throw Object.assign(new Error(json?.error || `${res.status} ${res.statusText}`.trim()), { status: res.status, body: json });
  }
  return json;
}

const id = encodeURIComponent;

export const api = {
  state: () => request('GET', '/api/state'),
  thread: (threadId, before) => request('GET', `/api/threads/${id(threadId)}${before != null ? `?before=${id(before)}` : ''}`),
  search: (query) => request('GET', `/api/search?q=${id(query)}`),

  createFolder: (name, parentId) => request('POST', '/api/folders', { name, parentId: parentId ?? null }),
  updateFolder: (folderId, patch) => request('PATCH', `/api/folders/${id(folderId)}`, patch),
  deleteFolder: (folderId) => request('DELETE', `/api/folders/${id(folderId)}`),
  restoreFolder: (folderId) => request('POST', `/api/folders/${id(folderId)}/restore`),
  patchThreads: (ids, patch) => request('PATCH', '/api/threads/meta', { ids, patch }),
  addNote: (threadId, text) => request('POST', '/api/notes', { threadId, text }),
  updateNote: (noteId, patch) => request('PATCH', `/api/notes/${id(noteId)}`, patch),
  deleteNote: (noteId) => request('DELETE', `/api/notes/${id(noteId)}`),
  setStages: (stages) => request('PUT', '/api/stages', { stages }),
  setStack: (items) => request('PUT', '/api/stack', { items }),
  setPrompts: (items) => request('PUT', '/api/prompts', { items }),
  setAutoTitles: (enabled) => request('PUT', '/api/titles', { enabled }),
  catchUpTitles: () => request('POST', '/api/titles/catch-up', {}),
  // A message to the agents of these sessions; answers { action, done, failed }.
  send: (ids, message) => request('POST', '/api/threads/send', { ids, message }),
  // A new session in a project on this computer; answers { action, threadId }.
  start: ({ projectId, message, title, base, provider, model }) => request('POST', '/api/threads/start', { projectId, message, title, base, provider, model }),
  refresh: () => request('POST', '/api/refresh'),
  pair: (code) => request('POST', '/api/pair', { code }),
  pairAsk: () => request('POST', '/api/pair/ask', {}),
  reportBug: (text, context, images = []) => request('POST', '/api/bug', { text, context, images }),
  pairCollect: (id) => request('POST', '/api/pair/collect', { id }),
  newPairCode: () => request('POST', '/api/pair/new', {}),
  // "Show another Mac's Claude Code chats": { code, minutes, command } (409 when remote mode is off).
  newSenderCode: () => request('POST', '/api/senders/code', {}),
  // "Stop showing": that Mac's token and everything it sent go; answers { removed: true }.
  removeSender: (machineId) => request('DELETE', `/api/senders/${id(machineId)}`),
  // Asks T3 Code itself to settle or unsettle sessions; answers { action, done, failed }.
  organize: (ids, action, extra = {}) => request('POST', '/api/threads/organize', { ids, action, ...extra }),

  events: () => new EventSource('/api/events'),
};

/** Sends one optimistic mutation (see lib/optimistic.js) and returns the server's Board. */
export function sendMutation(mutation) {
  switch (mutation.type) {
    case 'folder.create': return api.createFolder(mutation.name, mutation.parentId);
    case 'folder.update': return api.updateFolder(mutation.id, mutation.patch);
    case 'folder.delete': return api.deleteFolder(mutation.id);
    case 'folder.restore': return api.restoreFolder(mutation.id);
    case 'threads.patch': return api.patchThreads(mutation.ids, mutation.patch);
    case 'note.add': return api.addNote(mutation.threadId, mutation.text);
    case 'note.update': return api.updateNote(mutation.id, mutation.patch);
    case 'note.delete': return api.deleteNote(mutation.id);
    case 'stages.set': return api.setStages(mutation.stages);
    case 'stack.set': return api.setStack(mutation.items);
    case 'prompts.set': return api.setPrompts(mutation.items);
    default: return Promise.reject(new Error(`Unknown change: ${mutation.type}`));
  }
}
