const { app, BrowserWindow, ipcMain, dialog } = require('electron');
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
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 860,
    minHeight: 520,
    backgroundColor: '#ffffff',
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
  library = new Library(app.getPath('userData'));
  await library.load();
  registerIpc();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
