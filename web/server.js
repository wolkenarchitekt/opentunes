// OpenTunes web server: serves the same renderer UI as the Electron app and
// exposes the library over a small REST API. Audio is streamed as original
// bytes (no transcoding) with HTTP Range support for instant start and seek.
const express = require('express');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { Library } = require('../lib/library');

const PORT = parseInt(process.env.PORT || '8321', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR =
  process.env.OPENTUNES_DATA_DIR ||
  // Same location the Electron app uses on Linux, so both share one library.
  path.join(os.homedir(), '.config', 'OpenTunes');

const library = new Library(DATA_DIR);
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'renderer')));

/* ---------- Scan progress via Server-Sent Events ---------- */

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

/* ---------- Library API ---------- */

const onProgress = (progress) => broadcast('scan', progress);

app.get('/api/library', (_req, res) => res.json(library.state()));

app.post('/api/folders', async (req, res) => {
  const folder = typeof req.body.path === 'string' ? req.body.path : '';
  let stat = null;
  try {
    stat = fs.statSync(folder);
  } catch {}
  if (!path.isAbsolute(folder) || !stat || !stat.isDirectory()) {
    return res.status(400).json({ error: `Not an absolute path to a directory on the server: ${folder}` });
  }
  await library.addFolder(folder, onProgress);
  res.json(library.state());
});

app.post('/api/rescan', async (_req, res) => {
  await library.rescan(onProgress);
  res.json(library.state());
});

app.put('/api/tracks/tags', async (req, res) => {
  const { path: filePath, tags } = req.body;
  if (typeof filePath !== 'string' || !tags || typeof tags !== 'object') {
    return res.status(400).json({ ok: false, error: 'Expected { path, tags }' });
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

/* ---------- Start ---------- */

library.load().then(() => {
  app.listen(PORT, HOST, () => {
    const shownHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log(`OpenTunes web listening on http://${shownHost}:${PORT} (library: ${library.file})`);
  });
});
