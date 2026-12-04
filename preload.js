const { contextBridge, ipcRenderer } = require('electron');

function toFileUrl(p) {
  let normalized = p.replace(/\\/g, '/');
  if (!normalized.startsWith('/')) normalized = '/' + normalized;
  return 'file://' + normalized.split('/').map(encodeURIComponent).join('/');
}

contextBridge.exposeInMainWorld('api', {
  getLibrary: () => ipcRenderer.invoke('library:get'),
  addFolder: () => ipcRenderer.invoke('library:add-folder'),
  removeFolder: (folder) => ipcRenderer.invoke('library:remove-folder', folder),
  listDir: (dir) => ipcRenderer.invoke('library:list-dir', dir),
  importDir: (dir, recursive) => ipcRenderer.invoke('library:import-dir', dir, recursive),
  rescan: () => ipcRenderer.invoke('library:rescan'),
  saveTags: (path, tags) => ipcRenderer.invoke('track:save-tags', path, tags),
  readAudio: (path) => ipcRenderer.invoke('track:read-audio', path),
  getWaveform: (path) => ipcRenderer.invoke('waveform:get', path),
  saveWaveform: (path, peaks) => ipcRenderer.invoke('waveform:save', path, peaks),
  audioUrl: toFileUrl,
  // version: changes when the cached image does, so the browser cache can't serve a stale one.
  coverUrl: (path, version) =>
    'cover://local/?path=' + encodeURIComponent(path) + (version ? '&v=' + encodeURIComponent(version) : ''),
  onScanProgress: (cb) => ipcRenderer.on('scan:progress', (_event, progress) => cb(progress)),
  onLibraryUpdate: (cb) => ipcRenderer.on('library:update', (_event, update) => cb(update)),
});
