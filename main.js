const { app, BrowserWindow, ipcMain, dialog, nativeTheme, protocol, shell } = require('electron');
const path = require('path');
const fsp = require('fs/promises');
const { Library } = require('./lib/library');

let win = null;
let library = null;

function sendProgress(progress) {
  if (win && !win.isDestroyed()) win.webContents.send('scan:progress', progress);
}

function registerIpc() {
  ipcMain.handle('library:get', () => library.state());

  ipcMain.handle('library:add-folder', async () => {
    const result = await dialog.showOpenDialog(win, {
      title: 'Add music folder',
      properties: ['openDirectory'],
    });
    if (!result.canceled && result.filePaths.length) {
      await library.addFolder(result.filePaths[0], sendProgress);
    }
    return library.state();
  });

  ipcMain.handle('library:remove-folder', async (_event, folder) => {
    await library.removeFolder(folder);
    return library.state();
  });

  ipcMain.handle('library:rescan', async () => {
    await library.rescan(sendProgress);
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
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121212' : '#ffffff',
    title: 'OpenTunes',
    icon: path.join(__dirname, 'renderer', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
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
  library = new Library(app.getPath('userData'));
  await library.load();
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
