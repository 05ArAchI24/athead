'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

contextBridge.exposeInMainWorld('athead', {
  auth: {
    status: () => invoke('ym:auth:status'),
    save: (tokens) => invoke('ym:auth:save', tokens),
    logout: () => invoke('ym:auth:logout'),
  },
  home: (force) => invoke('ym:home', Boolean(force)),
  chart: () => invoke('ym:chart'),
  search: (payload) => invoke('ym:search', payload),
  album: (id) => invoke('ym:album', id),
  playlist: (payload) => invoke('ym:playlist', payload),
  playlistCreate: (payload) => invoke('ym:playlists:create', payload),
  playlistEdit: (payload) => invoke('ym:playlists:edit', payload),
  playlistDelete: (payload) => invoke('ym:playlists:delete', payload),
  playlistAddTrack: (payload) => invoke('ym:playlists:add-track', payload),
  playlistRemoveTrack: (payload) => invoke('ym:playlists:remove-track', payload),
  playlistToggleLike: (payload) => invoke('ym:playlists:toggle-like', payload),
  playlists: (uid) => invoke('ym:playlists', uid),
  likes: {
    list: (uid) => invoke('ym:likes:list', uid),
    toggle: (payload) => invoke('ym:likes:toggle', payload),
  },
  artist: (id) => invoke('ym:artist', id),
  wave: {
    start: (payload) => invoke('ym:wave:start', payload),
    next: (payload) => invoke('ym:wave:next', payload),
    feedback: (payload) => invoke('ym:wave:feedback', payload),
  },
  trackUrl: (payload) => invoke('ym:track-url', payload),
  invalidateUrl: (payload) => invoke('ym:url:invalidate', payload),
  lyrics: (payload) => invoke('ym:lyrics', payload),
  palette: (url) => invoke('app:palette', url),
  appInfo: () => invoke('app:info'),
  window: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => invoke('win:is-maximized'),
    onMaximizedChange: (callback) => {
      const listener = (_event, value) => callback(Boolean(value));
      ipcRenderer.on('win:maximized', listener);
      return () => ipcRenderer.removeListener('win:maximized', listener);
    },
    setMini: (on) => invoke('win:mini', Boolean(on)),
    getState: () => invoke('win:get-state'),
    onMiniChange: (callback) => {
      const listener = (_event, value) => callback(Boolean(value));
      ipcRenderer.on('win:mini', listener);
      return () => ipcRenderer.removeListener('win:mini', listener);
    },
    setCloseToTray: (on) => ipcRenderer.send('win:set-close-to-tray', Boolean(on)),
    updateTraySnapshot: (snapshot) => ipcRenderer.send('win:tray-snapshot', snapshot),
  },
  sleep: {
    arm: (endsAt) => ipcRenderer.send('sleep:arm', Number(endsAt)),
    clear: () => ipcRenderer.send('sleep:clear'),
    onDrive: (callback) => {
      const listener = (_event, kind) => callback(kind);
      ipcRenderer.on('sleep:drive', listener);
      return () => ipcRenderer.removeListener('sleep:drive', listener);
    },
  },
  updater: {
    state: () => invoke('updater:state'),
    check: () => invoke('updater:check'),
    install: () => invoke('updater:install'),
    onStatus: (callback) => {
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('updater:status', listener);
      return () => ipcRenderer.removeListener('updater:status', listener);
    },
  },
  onMediaKey: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('media-key', listener);
    return () => ipcRenderer.removeListener('media-key', listener);
  },
});
