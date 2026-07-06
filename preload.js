const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getLibrary: () => ipcRenderer.invoke('library:get'),
  addFolder: () => ipcRenderer.invoke('library:add-folder'),
  rescan: () => ipcRenderer.invoke('library:rescan'),
  saveTags: (path, tags) => ipcRenderer.invoke('track:save-tags', path, tags),
  readAudio: (path) => ipcRenderer.invoke('track:read-audio', path),
  onScanProgress: (cb) => ipcRenderer.on('scan:progress', (_event, progress) => cb(progress)),
});
