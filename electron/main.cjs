const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, shell, Menu } = require('electron');

// Ensure single instance
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let startedServer = null;
let isQuitting = false;

async function bootBackend() {
  const userDataDir = app.getPath('userData');
  process.env.SERVICEDECK_EMBEDDED = '1';
  process.env.SERVICEDECK_DATA_DIR = userDataDir;
  process.env.SERVICEDECK_DIST_DIR = path.join(__dirname, '..', 'dist');

  // Provide instant native Electron folder picker to backend API
  globalThis.__servicedeckPickFolder = async () => {
    const res = await dialog.showOpenDialog(mainWindow || undefined, {
      title: '选择项目根目录',
      properties: ['openDirectory'],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
  };

  const serverEntry = pathToFileURL(
    path.join(__dirname, '..', 'dist-server', 'server', 'index.js')
  ).href;
  const mod = await import(serverEntry);

  try {
    startedServer = await mod.startServiceDeckServer(19527);
  } catch (err) {
    // Fallback to any available local port if 19527 is already in use
    if (err && err.code === 'EADDRINUSE') {
      startedServer = await mod.startServiceDeckServer(0);
    } else {
      throw err;
    }
  }
  return startedServer.port;
}

function createWindow(port) {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1420,
    height: 880,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#1e1f22',
    title: 'ServiceDeck — IDEA 风格服务启动器',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Open external links (e.g. http://localhost:8080 from logs) in default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  void mainWindow.loadURL(`http://127.0.0.1:${port}`);
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  try {
    const port = await bootBackend();
    createWindow(port);
  } catch (err) {
    dialog.showErrorBox(
      'ServiceDeck 启动失败',
      err instanceof Error ? err.stack || err.message : String(err)
    );
    app.quit();
  }
});

app.on('before-quit', async (event) => {
  if (isQuitting || !startedServer) return;
  event.preventDefault();
  isQuitting = true;
  try {
    await startedServer.shutdown();
  } catch {
    // ignore cleanup errors
  } finally {
    app.quit();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
