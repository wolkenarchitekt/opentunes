const { app, BrowserWindow, ipcMain, dialog, protocol, shell } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const { Library, WAVEFORM_SAMPLE_RATE } = require('./lib/library');

let win = null;
let library = null;

/* ----- Waveform decoding without ffmpeg -----
 * The library's fallback when ffmpeg isn't installed: Chromium's own audio
 * decoder in a hidden window (decoder-preload.js), which decodes the few files
 * the library sends at once in parallel. The window closes again once it has
 * been idle for a while.
 */

const DECODER_IDLE_MS = 15000;
let decoderWin = null;
let decoderLoaded = null;
let decoderIdleTimer = null;
let nextDecodeId = 1;
const decodes = new Map(); // id -> resolve

function closeDecoder() {
  clearTimeout(decoderIdleTimer);
  for (const resolve of decodes.values()) resolve(null);
  decodes.clear();
  if (decoderWin && !decoderWin.isDestroyed()) decoderWin.destroy();
  decoderWin = null;
  decoderLoaded = null;
}

function openDecoder() {
  if (!decoderLoaded) {
    decoderWin = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'decoder-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    decoderWin.webContents.on('render-process-gone', closeDecoder);
    decoderLoaded = decoderWin.loadURL('about:blank');
  }
  return decoderLoaded;
}

async function decodePcmInWindow(filePath) {
  // Only while the app window is open: a hidden window left behind would
  // keep the app from quitting.
  if (!win) return null;
  clearTimeout(decoderIdleTimer);
  try {
    const data = await fsp.readFile(filePath);
    await openDecoder();
    const id = nextDecodeId++;
    const result = new Promise((resolve) => decodes.set(id, resolve));
    decoderWin.webContents.send('decoder:decode', id, data, WAVEFORM_SAMPLE_RATE);
    const pcm = await result;
    return pcm ? Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength) : null;
  } catch {
    return null;
  } finally {
    decoderIdleTimer = setTimeout(() => {
      if (!decodes.size) closeDecoder();
    }, DECODER_IDLE_MS);
  }
}

ipcMain.on('decoder:result', (event, id, pcm) => {
  if (!decoderWin || event.sender !== decoderWin.webContents) return;
  const resolve = decodes.get(id);
  decodes.delete(id);
  if (resolve) resolve(pcm);
});

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function registerIpc() {
  ipcMain.handle('library:get', () => library.state());

  // Adds a top-level folder to the folder tree; its contents are imported as
  // they are browsed. `added` is the chosen folder, for the tree to reveal.
  ipcMain.handle('library:add-folder', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Add music folder',
      properties: ['openDirectory'],
    });
    let added = null;
    if (!result.canceled && result.filePaths.length) {
      added = await library.addFolder(result.filePaths[0]);
    }
    return { ...library.state(), added };
  });

  ipcMain.handle('library:remove-folder', async (_event, folder) => {
    await library.removeFolder(folder);
    return library.state();
  });

  ipcMain.handle('library:list-dir', (_event, dir) => library.listDir(dir));
  ipcMain.handle('library:import-dir', (_event, dir, recursive) =>
    library.importDir(dir, { recursive: Boolean(recursive) })
  );

  ipcMain.handle('library:rescan', async () => {
    await library.rescan();
    return library.state();
  });

  // Raw file bytes for the renderer's waveform decoding; only serves library tracks.
  ipcMain.handle('track:read-audio', async (_event, filePath) => {
    if (!library.has(filePath)) return null;
    return fsp.readFile(filePath);
  });

  ipcMain.handle('track:save-tags', (_event, filePath, tags) => library.saveTags(filePath, tags));

  ipcMain.handle('waveform:get', (_event, filePath) => library.getWaveform(filePath));
  ipcMain.handle('waveform:save', (_event, filePath, peaks) => library.saveWaveform(filePath, peaks));
}

// Serves embedded cover art as cover://local/?path=<track path>, so the
// renderer can use plain <img> tags just like the web version does.
function registerCoverProtocol() {
  protocol.handle('cover', async (request) => {
    const filePath = new URL(request.url).searchParams.get('path');
    const cover = filePath ? await library.readCover(filePath) : null;
    if (!cover) return new Response('No cover art', { status: 404 });
    return new Response(cover.data, {
      headers: { 'Content-Type': cover.format, 'Cache-Control': 'public, max-age=3600' },
    });
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 860,
    minHeight: 520,
    // Shown before the page paints; matches the dark theme's --bg.
    backgroundColor: '#121212',
    title: 'OpenTunes',
    icon: path.join(__dirname, 'renderer', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.on('closed', () => {
    win = null;
    closeDecoder();
  });
  win.setMenuBarVisibility(false);
  // Track URLs open in the system browser, never as new Electron windows.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// Lets GNOME match our windows to the installed launcher entry
// (icon + grouping in dock/alt-tab).
if (process.platform === 'linux') app.setDesktopName('opentunes.desktop');

app.whenReady().then(async () => {
  library = new Library(app.getPath('userData'), { decodePcm: decodePcmInWindow });
  await library.load();
  library.on('progress', (progress) => send('scan:progress', progress));
  library.on('update', (update) => send('library:update', update));
  registerIpc();
  registerCoverProtocol();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
