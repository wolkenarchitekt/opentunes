const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fsp = require('fs/promises');

const AUDIO_EXTS = new Set([
  '.mp3', '.flac', '.m4a', '.mp4', '.aac', '.ogg', '.opus', '.wav', '.wma', '.aiff', '.aif',
]);

let win = null;
let library = { folders: [], tracks: {} };

const libraryFile = () => path.join(app.getPath('userData'), 'library.json');

async function loadLibrary() {
  try {
    const raw = await fsp.readFile(libraryFile(), 'utf8');
    const parsed = JSON.parse(raw);
    library = {
      folders: Array.isArray(parsed.folders) ? parsed.folders : [],
      tracks: parsed.tracks && typeof parsed.tracks === 'object' ? parsed.tracks : {},
    };
  } catch {
    library = { folders: [], tracks: {} };
  }
}

async function saveLibrary() {
  await fsp.writeFile(libraryFile(), JSON.stringify(library, null, 2));
}

async function collectAudioFiles(dir, out) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectAudioFiles(full, out);
    } else if (entry.isFile() && AUDIO_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
}

async function parseTrack(mm, filePath) {
  let meta = null;
  try {
    meta = await mm.parseFile(filePath, { duration: true });
  } catch {
    // unreadable tags: fall back to filename only
  }
  const c = (meta && meta.common) || {};
  let year = c.year || null;
  if (!year && c.date) {
    const n = parseInt(c.date, 10);
    if (!Number.isNaN(n)) year = n;
  }
  let rating = null;
  if (Array.isArray(c.rating) && c.rating.length && typeof c.rating[0].rating === 'number') {
    rating = Math.round(c.rating[0].rating * 5);
  }
  return {
    path: filePath,
    title: c.title || path.basename(filePath, path.extname(filePath)),
    artist: c.artist || (Array.isArray(c.artists) && c.artists[0]) || '',
    album: c.album || '',
    year,
    bpm: typeof c.bpm === 'number' ? Math.round(c.bpm) : null,
    key: c.key || '',
    rating,
    duration:
      meta && meta.format && typeof meta.format.duration === 'number'
        ? Math.round(meta.format.duration)
        : null,
  };
}

async function scanFolders(folders) {
  const mm = await import('music-metadata');
  const files = [];
  for (const folder of folders) {
    await collectAudioFiles(folder, files);
  }
  const seen = new Set(files);

  // Drop tracks whose files disappeared (only those under the scanned folders).
  for (const trackPath of Object.keys(library.tracks)) {
    const underScanned = folders.some((f) => trackPath.startsWith(f + path.sep));
    if (underScanned && !seen.has(trackPath)) delete library.tracks[trackPath];
  }

  let done = 0;
  for (const file of files) {
    // Existing entries keep their (possibly user-edited) tags and import date.
    if (!library.tracks[file]) {
      const track = await parseTrack(mm, file);
      track.importedAt = new Date().toISOString();
      library.tracks[file] = track;
    }
    done += 1;
    if (win && !win.isDestroyed() && (done % 20 === 0 || done === files.length)) {
      win.webContents.send('scan:progress', { done, total: files.length });
    }
  }
  await saveLibrary();
}

function writeTagsToFile(filePath, tags) {
  const { File } = require('node-taglib-sharp');
  const f = File.createFromPath(filePath);
  try {
    if ('title' in tags) f.tag.title = tags.title || undefined;
    if ('artist' in tags) f.tag.performers = tags.artist ? [tags.artist] : [];
    if ('album' in tags) f.tag.album = tags.album || undefined;
    if ('year' in tags) f.tag.year = tags.year || 0;
    if ('bpm' in tags) f.tag.beatsPerMinute = tags.bpm || 0;
    if ('key' in tags) f.tag.initialKey = tags.key || undefined;
    f.save();
  } finally {
    f.dispose();
  }
}

function libraryState() {
  return { folders: library.folders, tracks: Object.values(library.tracks) };
}

function registerIpc() {
  ipcMain.handle('library:get', () => libraryState());

  ipcMain.handle('library:add-folder', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Add music folder',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return libraryState();
    const folder = result.filePaths[0];
    if (!library.folders.includes(folder)) library.folders.push(folder);
    await scanFolders([folder]);
    return libraryState();
  });

  ipcMain.handle('library:rescan', async () => {
    await scanFolders(library.folders);
    return libraryState();
  });

  // Raw file bytes for the renderer's waveform decoding; only serves library tracks.
  ipcMain.handle('track:read-audio', async (_event, filePath) => {
    if (!library.tracks[filePath]) return null;
    return fsp.readFile(filePath);
  });

  ipcMain.handle('track:save-tags', async (_event, filePath, tags) => {
    const track = library.tracks[filePath];
    if (!track) return { ok: false, error: 'Track not found in library' };
    const allowed = ['title', 'artist', 'album', 'year', 'bpm', 'key', 'rating'];
    for (const field of allowed) {
      if (field in tags) track[field] = tags[field];
    }
    let warning = null;
    try {
      // Rating has no portable file tag here; it lives in the library database.
      const { rating, ...fileTags } = tags;
      if (Object.keys(fileTags).length) writeTagsToFile(filePath, fileTags);
    } catch (err) {
      warning = `Saved to library, but writing tags to the file failed: ${err.message}`;
    }
    await saveLibrary();
    return { ok: true, track, warning };
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 860,
    minHeight: 520,
    backgroundColor: '#121212',
    title: 'OpenTunes',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(async () => {
  await loadLibrary();
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
