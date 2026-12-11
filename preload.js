// Secure bridge shared by the main window, floating pins and the quick overlay.
const { contextBridge, ipcRenderer } = require('electron');

async function call(channel, ...args) {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res.ok) throw new Error(res.error);
  return res.data;
}

const listen = (channel) => (cb) => {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('clip', {
  init: () => call('app:init'),
  ws: {
    list: () => call('ws:list'),
    create: (name) => call('ws:create', name),
    rename: (id, name) => call('ws:rename', id, name),
    remove: (id) => call('ws:delete', id),
    select: (id) => call('ws:select', id),
    viewport: (id, v) => call('ws:viewport', id, v),
  },
  card: {
    get: (id) => call('card:get', id),
    update: (id, patch) => call('card:update', id, patch),
    updateMany: (patches) => call('card:updateMany', patches),
    remove: (ids) => call('card:delete', ids),
    copy: (id) => call('card:copy', id),
    move: (ids, wsId) => call('card:move', ids, wsId),
    createNote: (text, linkTo) => call('card:createNote', text, linkTo),
  },
  edge: {
    add: (a, b) => call('edge:add', a, b),
    remove: (id) => call('edge:delete', id),
  },
  collection: {
    create: (data) => call('collection:create', data),
    update: (id, patch) => call('collection:update', id, patch),
    remove: (id) => call('collection:delete', id),
  },
  semantic: {
    suggest: (wsId) => call('semantic:suggest', wsId),
    related: (cardId) => call('semantic:related', cardId),
    search: (q, scope) => call('semantic:search', q, scope),
    cluster: (wsId) => call('semantic:cluster', wsId),
    linkAll: (wsId) => call('semantic:linkAll', wsId),
  },
  capture: { setPaused: (p) => call('capture:setPaused', p) },
  settings: { setAutoLink: (on) => call('settings:setAutoLink', on) },
  link: { open: (url) => call('link:open', url) },
  pin: {
    open: (id) => call('pin:open', id),
    close: (id) => call('pin:close', id),
    minimize: () => call('pin:minimize'),
    unpin: (id) => call('pin:unpin', id),
  },
  quick: {
    hide: () => call('quick:hide'),
    recent: () => call('quick:recent'),
    copy: (id) => call('quick:copy', id),
    openMain: () => call('quick:openMain'),
  },
  ai: {
    models: () => call('ai:models'),
    setModel: (m) => call('ai:setModel', m),
    run: (req) => call('ai:run', req),
    cancel: (reqId) => call('ai:cancel', reqId),
  },
  on: {
    cardAdded: listen('card:added'),
    cardBumped: listen('card:bumped'),
    cardFocus: listen('card:focus'),
    pinState: listen('pin:state'),
    quickOpen: listen('quick:open'),
    toast: listen('toast'),
    semanticStatus: listen('semantic:status'),
    semanticUpdated: listen('semantic:updated'),
    aiEvent: listen('ai:event'),
    edgesAdded: listen('edges:added'),
  },
});
