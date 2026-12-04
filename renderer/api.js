'use strict';

// Web API shim. In Electron the preload script has already defined window.api
// and this file does nothing. In a browser it provides the same interface,
// backed by the OpenTunes web server (web/server.js).
if (!window.api) {
  const json = (url, options) => fetch(url, options).then((r) => r.json());
  const jsonBody = (body) => ({
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  const scanHandlers = [];
  const updateHandlers = [];
  const events = new EventSource('/api/events');
  events.addEventListener('scan', (e) => {
    const progress = JSON.parse(e.data);
    for (const cb of scanHandlers) cb(progress);
  });
  events.addEventListener('library', (e) => {
    const update = JSON.parse(e.data);
    for (const cb of updateHandlers) cb(update);
  });

  const audioUrl = (path) => '/api/audio?path=' + encodeURIComponent(path);

  // Album art bytes travel as base64 inside the JSON body.
  const toBase64 = (bytes) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(new Blob([bytes]));
    });

  window.api = {
    isWeb: true, // undefined in Electron
    getLibrary: () => json('/api/library'),
    addFolder: async () => {
      const folder = window.prompt('Path to a music folder on the server:');
      if (!folder || !folder.trim()) return json('/api/library');
      const result = await json('/api/folders', { method: 'POST', ...jsonBody({ path: folder.trim() }) });
      if (result.error) {
        window.alert(result.error);
        return json('/api/library');
      }
      return result;
    },
    removeFolder: async (folder) => {
      const result = await json('/api/folders', { method: 'DELETE', ...jsonBody({ path: folder }) });
      if (result.error) {
        window.alert(result.error);
        return json('/api/library');
      }
      return result;
    },
    listDir: (dir) => json('/api/dirs?path=' + encodeURIComponent(dir)),
    importDir: (dir, recursive) =>
      json('/api/import', { method: 'POST', ...jsonBody({ path: dir, recursive: Boolean(recursive) }) }),
    rescan: () => json('/api/rescan', { method: 'POST' }),
    saveTags: async (path, tags) => {
      if (tags.cover) tags = { ...tags, cover: { data: await toBase64(tags.cover.data) } };
      return json('/api/tracks/tags', { method: 'PUT', ...jsonBody({ path, tags }) });
    },
    readAudio: async (path) => {
      const res = await fetch(audioUrl(path));
      if (!res.ok) return null;
      return new Uint8Array(await res.arrayBuffer());
    },
    getWaveform: async (path) => {
      const res = await fetch('/api/waveform?path=' + encodeURIComponent(path));
      if (!res.ok) return null;
      return (await res.json()).peaks;
    },
    saveWaveform: (path, peaks) => json('/api/waveform', { method: 'PUT', ...jsonBody({ path, peaks }) }),
    audioUrl,
    // version: changes when the cached image does, so the browser cache can't serve a stale one.
    coverUrl: (path, version) =>
      '/api/cover?path=' + encodeURIComponent(path) + (version ? '&v=' + encodeURIComponent(version) : ''),
    onScanProgress: (cb) => scanHandlers.push(cb),
    onLibraryUpdate: (cb) => updateHandlers.push(cb),
  };
}
