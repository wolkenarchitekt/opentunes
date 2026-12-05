// OpenTunes web server: serves the same renderer UI as the Electron app and
// exposes the library over a small REST API. Audio is streamed as original
// bytes (no transcoding) with HTTP Range support for instant start and seek.
const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { Library } = require('../lib/library');

const PORT = parseInt(process.env.PORT || '8321', 10);
// The API has no authentication and can read and rewrite audio files in any
// folder a client adds, so by default only this machine can reach it. Set
// HOST=0.0.0.0 (as the Docker image does) to listen on all interfaces.
const HOST = process.env.HOST || '127.0.0.1';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DATA_DIR =
  process.env.OPENTUNES_DATA_DIR ||
  // Same location the Electron app uses on Linux, so both share one library.
  path.join(os.homedir(), '.config', 'OpenTunes');

const library = new Library(DATA_DIR);
const app = express();
// Large enough for album art, which tag saves carry base64-encoded.
app.use(express.json({ limit: '30mb' }));
app.use(express.static(path.join(__dirname, '..', 'renderer')));
// AG Grid's browser bundle. The page loads it as ../node_modules/..., which
// in Electron is the file next to renderer/ and here resolves to this path.
const AG_GRID_BUNDLE = 'node_modules/ag-grid-community/dist/ag-grid-community.min.noStyle.js';
app.get(`/${AG_GRID_BUNDLE}`, (_req, res) => res.sendFile(path.join(__dirname, '..', AG_GRID_BUNDLE)));

/* ---------- Library events via Server-Sent Events ---------- */

const sseClients = new Set();

function broadcast(event, data) {
  for (const res of sseClients) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

app.get('/api/events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders();
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// Import/caching progress, and tracks as they are imported or removed.
library.on('progress', (progress) => broadcast('scan', progress));
library.on('update', (update) => broadcast('library', update));

/* ---------- Library API ---------- */

app.get('/api/library', (_req, res) => res.json(library.state()));

// Adds a top-level folder to the folder tree; its contents are imported as
// they are browsed. `added` is the folder, for the tree to reveal.
app.post('/api/folders', async (req, res) => {
  const folder = typeof req.body.path === 'string' ? req.body.path : '';
  let stat = null;
  try {
    stat = fs.statSync(folder);
  } catch {}
  if (!path.isAbsolute(folder) || !stat || !stat.isDirectory()) {
    return res.status(400).json({ error: `Not an absolute path to a directory on the server: ${folder}` });
  }
  const added = await library.addFolder(folder);
  res.json({ ...library.state(), added });
});

// Forgets a library folder and its tracks; files on disk are not touched.
app.delete('/api/folders', async (req, res) => {
  const folder = req.body && req.body.path;
  if (typeof folder !== 'string' || !library.folders.includes(folder)) {
    return res.status(400).json({ error: `Not a library folder: ${folder}` });
  }
  await library.removeFolder(folder);
  res.json(library.state());
});

// Subfolders for the folder tree; only inside the library's folders.
app.get('/api/dirs', async (req, res) => {
  res.json(await library.listDir(req.query.path));
});

// Imports a browsed folder: { path, recursive } -> { ok, tracks, removed }.
app.post('/api/import', async (req, res) => {
  const { path: dir, recursive } = req.body || {};
  res.json(await library.importDir(dir, { recursive: recursive === true }));
});

app.post('/api/rescan', async (_req, res) => {
  await library.rescan();
  res.json(library.state());
});

app.put('/api/tracks/tags', async (req, res) => {
  const { path: filePath, tags } = req.body;
  if (typeof filePath !== 'string' || !tags || typeof tags !== 'object') {
    return res.status(400).json({ ok: false, error: 'Expected { path, tags }' });
  }
  if (tags.cover && typeof tags.cover.data === 'string') {
    tags.cover = { data: Buffer.from(tags.cover.data, 'base64') };
  }
  res.json(await library.saveTags(filePath, tags));
});

/* ---------- Audio streaming ---------- */

// sendFile handles Range requests (206), ETag and Last-Modified revalidation,
// so seeks are instant and repeat plays hit the browser cache.
app.get('/api/audio', (req, res) => {
  const filePath = req.query.path;
  if (typeof filePath !== 'string' || !library.has(filePath)) {
    return res.status(404).json({ error: 'Unknown track' });
  }
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) res.status(err.status || 500).end();
  });
});

// Waveform peaks cache: clients compute peaks once (Web Audio) and store
// them here; afterwards every client gets the waveform instantly.
app.get('/api/waveform', async (req, res) => {
  const filePath = req.query.path;
  const peaks = typeof filePath === 'string' ? await library.getWaveform(filePath) : null;
  if (!peaks) return res.status(404).json({ error: 'No cached waveform' });
  res.json({ peaks });
});

app.put('/api/waveform', async (req, res) => {
  const { path: filePath, peaks } = req.body;
  if (typeof filePath !== 'string') return res.status(400).json({ ok: false, error: 'Expected { path, peaks }' });
  res.json(await library.saveWaveform(filePath, peaks));
});

// Embedded cover art, from the library's on-disk cover cache (extracted on
// first request if needed), and cached by the browser (Cache-Control).
app.get('/api/cover', async (req, res) => {
  const filePath = req.query.path;
  const cover = typeof filePath === 'string' ? await library.readCover(filePath) : null;
  if (!cover) return res.status(404).json({ error: 'No cover art' });
  res.set('Content-Type', cover.format);
  res.set('Cache-Control', 'public, max-age=3600');
  res.send(cover.data);
});

/* ---------- Start ---------- */

library.load().then(() => {
  app.listen(PORT, HOST, () => {
    const shownHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
    console.log(`OpenTunes web listening on http://${shownHost}:${PORT} (library: ${library.file})`);
    if (!LOCAL_HOSTS.has(HOST)) {
      console.warn(
        `Warning: listening on ${HOST} without authentication. Anyone who can reach port ${PORT} ` +
          'can add folders on this machine, play their audio files and rewrite their tags.'
      );
    }
  });
});
