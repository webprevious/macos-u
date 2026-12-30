const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const STARTUP_LOG_PATH = path.join(os.tmpdir(), 'xiaoguo-macos-usb-startup.log');

function appendStartupLog(level, message) {
  try {
    const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
    fs.appendFileSync(STARTUP_LOG_PATH, line, 'utf8');
  } catch (_) {
    // ignore log write failures
  }
}

function showFatalErrorDialog(title, err) {
  const detail = err && err.stack ? err.stack : String(err || '未知错误');
  appendStartupLog('ERROR', `${title}: ${detail}`);
  try {
    dialog.showErrorBox(
      title,
      `程序启动或运行遇到异常：\n\n${err && err.message ? err.message : String(err || '未知错误')}\n\n详细日志已保存至：\n${STARTUP_LOG_PATH}\n\n建议：请确认杀毒软件未拦截本软件，或右键「以管理员身份运行」重试。`
    );
  } catch (_) {
    // ignore if dialog unavailable before ready
  }
}

// 1. Disable GPU hardware acceleration globally (prevents Win7/Win10 old GPU / RDP silent no-window freeze)
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-compositing');

// 2. Global uncaught error handlers so the app NEVER dies silently without telling the user
process.on('uncaughtException', (err) => {
  showFatalErrorDialog('小果Mac启动盘启动异常', err);
});

process.on('unhandledRejection', (reason) => {
  appendStartupLog('WARN', `UnhandledRejection: ${reason && reason.stack ? reason.stack : String(reason)}`);
});

// 3. Single-instance lock: prevent ghost/duplicate instances; focus existing window on second double-click
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  appendStartupLog('INFO', 'Secondary instance detected, forwarding focus to existing instance and exiting.');
  app.quit();
}

const { loadActiveCatalog, refreshRemoteCatalog, annotateLocalDownloadStatus } = require('./catalog');
const { fetchAppleOfficialInstallers } = require('./apple-catalog');
const {
  listExternalDisks,
  checkIsAdmin,
  getFreeDiskSpace,
  pickPreferredWindowsDataDrive
} = require('./disks');
const { HighSpeedDownloader, benchmarkMirrors } = require('./downloader');
const { inspectImage } = require('./udif');
const { DiskWriter } = require('./writer');
const { SilentAutoUpdater } = require('./updater');

let mainWindow = null;
let cachedDefaultDownloadDir = null;
let autoUpdater = null;
const downloader = new HighSpeedDownloader();
const diskWriter = new DiskWriter();

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

async function resolveDefaultDownloadDir() {
  if (cachedDefaultDownloadDir) return cachedDefaultDownloadDir;
  if (process.platform === 'win32') {
    const preferred = await pickPreferredWindowsDataDrive(['D:', 'E:', 'F:', 'G:']);
    if (preferred && preferred.letter) {
      cachedDefaultDownloadDir = path.join(`${preferred.letter}\\`, 'XiaoGuo-macOS-Images');
      return cachedDefaultDownloadDir;
    }
  }
  const userDownloads = app.getPath('downloads');
  cachedDefaultDownloadDir = path.join(userDownloads, 'XiaoGuo-macOS-Images');
  return cachedDefaultDownloadDir;
}

async function loadSettings() {
  const defaults = {
    downloadDir: await resolveDefaultDownloadDir(),
    connections: 512,
    autoSpeedTest: true,
    preferredMirrorId: 'auto',
    remoteCatalogUrl: '',
    enableLocalImage: false
  };
  try {
    const p = getSettingsPath();
    if (fs.existsSync(p)) {
      const saved = JSON.parse(fs.readFileSync(p, 'utf8'));
      // Auto-upgrade legacy low-thread defaults (<=16) to new 512-thread Ultra engine
      if ((!saved.connections || saved.connections <= 16) && !saved.connectionsMigratedV124) {
        saved.connections = 512;
        saved.connectionsMigratedV124 = true;
      }
      // Ensure saved drive still exists on Windows; if not, fall back to preferred D/E/F/G
      if (saved.downloadDir && process.platform === 'win32') {
        const root = saved.downloadDir.slice(0, 3);
        if (!fs.existsSync(root)) {
          delete saved.downloadDir;
        }
      }
      return { ...defaults, ...saved };
    }
  } catch (_) {
    // ignore
  }
  return defaults;
}

async function saveSettings(patch) {
  const next = { ...(await loadSettings()), ...patch };
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(getSettingsPath(), JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function createWindow() {
  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    minWidth: 940,
    minHeight: 680,
    title: '小果Mac启动盘 - 纯小白一键制作工具',
    backgroundColor: '#f4f6fb',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  let windowShown = false;
  const ensureWindowVisible = (reason) => {
    if (windowShown || !mainWindow || mainWindow.isDestroyed()) return;
    windowShown = true;
    appendStartupLog('INFO', `Showing main window (${reason})`);
    mainWindow.show();
    mainWindow.focus();
  };

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html')).catch((err) => {
    showFatalErrorDialog('加载界面失败', err);
  });

  mainWindow.once('ready-to-show', () => {
    ensureWindowVisible('ready-to-show');
  });

  // Fallback timer: force-show window after 2.5s even if ready-to-show never fires on quirks GPU/RDP
  const forceShowTimer = setTimeout(() => {
    ensureWindowVisible('fallback-timeout');
  }, 2500);

  mainWindow.webContents.on('did-fail-load', (_, errorCode, errorDescription) => {
    ensureWindowVisible('did-fail-load');
    showFatalErrorDialog('页面加载失败', new Error(`错误码 ${errorCode}：${errorDescription}`));
  });

  mainWindow.webContents.on('render-process-gone', (_, details) => {
    showFatalErrorDialog(
      '渲染进程异常退出',
      new Error(`原因：${details && details.reason ? details.reason : 'unknown'}（exitCode=${details && details.exitCode}）`)
    );
  });

  mainWindow.on('closed', () => {
    clearTimeout(forceShowTimer);
    mainWindow = null;
  });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function registerIpc() {
  ipcMain.handle('app:info', async () => {
    const settings = await loadSettings();
    const isAdmin = await checkIsAdmin();
    const freeBytes = await getFreeDiskSpace(settings.downloadDir);
    return {
      appName: '小果Mac启动盘',
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      isAdmin,
      settings,
      freeBytes,
      engineInfo: downloader.getEngineInfo()
    };
  });

  ipcMain.handle('update:state', async () => {
    return autoUpdater ? autoUpdater.getState() : { status: 'idle', currentVersion: app.getVersion() };
  });

  ipcMain.handle('update:check', async () => {
    if (!autoUpdater) return { status: 'idle', currentVersion: app.getVersion() };
    return autoUpdater.checkAndSilentDownload({ manual: true });
  });

  ipcMain.handle('update:install', async () => {
    if (!autoUpdater) throw new Error('更新模块未就绪');
    const st = autoUpdater.getState();
    if (st.status !== 'ready' || !st.filePath || !fs.existsSync(st.filePath)) {
      throw new Error('新版本安装包尚未下载完成');
    }
    const openErr = await shell.openPath(st.filePath);
    if (openErr) {
      throw new Error(`启动新版本安装包失败：${openErr}`);
    }
    // On Windows, exit the running app immediately so the NSIS installer can overwrite cleanly
    if (process.platform === 'win32') {
      setTimeout(() => {
        app.quit();
      }, 600);
    }
    return { ok: true, platform: process.platform, filePath: st.filePath };
  });

  ipcMain.handle('app:quit', async () => {
    app.quit();
    return true;
  });

  ipcMain.handle('shell:openExternal', async (_, url) => {
    if (url && /^https?:\/\//i.test(url)) {
      await shell.openExternal(url);
      return true;
    }
    return false;
  });

  ipcMain.handle('catalog:get', async () => {
    const settings = await loadSettings();
    const userDataDir = app.getPath('userData');
    const catalog = loadActiveCatalog(userDataDir);
    return annotateLocalDownloadStatus(catalog, settings.downloadDir, { userDataDir });
  });

  ipcMain.handle('catalog:refresh', async (_, remoteUrl) => {
    const settings = await loadSettings();
    const userDataDir = app.getPath('userData');
    const targetUrl = (remoteUrl || settings.remoteCatalogUrl || '').trim();
    const updated = await refreshRemoteCatalog(targetUrl, userDataDir);
    await saveSettings({ remoteCatalogUrl: targetUrl });
    return annotateLocalDownloadStatus(updated, settings.downloadDir, { userDataDir });
  });

  ipcMain.handle('catalog:refreshApple', async () => {
    const settings = await loadSettings();
    const userDataDir = app.getPath('userData');
    const appleOfficialMap = await fetchAppleOfficialInstallers(userDataDir, { forceRefresh: true });
    const catalog = loadActiveCatalog(userDataDir);
    return annotateLocalDownloadStatus(catalog, settings.downloadDir, { userDataDir, appleOfficialMap });
  });

  ipcMain.handle('mirrors:benchmark', async (_, mirrors) => {
    return benchmarkMirrors(mirrors || [], { timeoutMs: 4500 });
  });

  ipcMain.handle('disks:list', async () => {
    return listExternalDisks();
  });

  ipcMain.handle('fs:freeSpace', async (_, dir) => {
    const settings = await loadSettings();
    return getFreeDiskSpace(dir || settings.downloadDir);
  });

  ipcMain.handle('settings:save', async (_, patch) => {
    return saveSettings(patch);
  });

  ipcMain.handle('dialog:chooseDownloadDir', async () => {
    const settings = await loadSettings();
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 macOS 镜像下载存放文件夹（推荐放在 D/E/F/G 盘，预留 25GB 以上空间）',
      defaultPath: fs.existsSync(settings.downloadDir) ? settings.downloadDir : app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const chosen = res.filePaths[0];
    await saveSettings({ downloadDir: chosen });
    const freeBytes = await getFreeDiskSpace(chosen);
    return { downloadDir: chosen, freeBytes };
  });

  ipcMain.handle('dialog:chooseLocalImage', async () => {
    const exts = process.platform === 'darwin' ? ['dmg', 'iso', 'img', 'raw', 'cdr', 'pkg'] : ['dmg', 'iso', 'img', 'raw', 'cdr'];
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择电脑里已下载好的 macOS 系统镜像 (.dmg / .iso / .img)',
      properties: ['openFile'],
      filters: [
        { name: 'macOS 系统镜像', extensions: exts },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths[0]) return null;
    const filePath = res.filePaths[0];
    if (filePath.toLowerCase().endsWith('.pkg')) {
      if (process.platform !== 'darwin') {
        throw new Error('Windows 端不支持直接将 .pkg 写入 U 盘，请选择 .dmg / .iso / .img 镜像文件');
      }
      const st = fs.statSync(filePath);
      return {
        filePath,
        fileName: path.basename(filePath),
        format: 'apple-pkg',
        fileSize: st.size,
        uncompressedBytes: st.size + 1024 * 1024 * 1024
      };
    }
    const info = inspectImage(filePath);
    return {
      filePath,
      fileName: path.basename(filePath),
      ...info
    };
  });

  ipcMain.handle('image:inspect', async (_, filePath) => {
    if (!filePath || !fs.existsSync(filePath)) {
      throw new Error('找不到所选镜像文件');
    }
    if (filePath.toLowerCase().endsWith('.pkg')) {
      if (process.platform !== 'darwin') {
        throw new Error('Windows 端不支持直接将 .pkg 写入 U 盘，请选择 .dmg / .iso / .img 镜像文件');
      }
      const st = fs.statSync(filePath);
      return {
        filePath,
        fileName: path.basename(filePath),
        format: 'apple-pkg',
        fileSize: st.size,
        uncompressedBytes: st.size + 1024 * 1024 * 1024
      };
    }
    const info = inspectImage(filePath);
    return {
      filePath,
      fileName: path.basename(filePath),
      ...info
    };
  });

  ipcMain.handle('shell:openFolder', async (_, targetPath) => {
    if (targetPath && fs.existsSync(targetPath)) {
      const st = fs.statSync(targetPath);
      if (st.isDirectory()) {
        await shell.openPath(targetPath);
      } else {
        shell.showItemInFolder(targetPath);
      }
      return true;
    }
    return false;
  });

  ipcMain.handle('clipboard:write', async (_, text) => {
    clipboard.writeText(String(text || ''));
    return true;
  });

  ipcMain.handle('download:start', async (_, opts) => {
    if (autoUpdater && autoUpdater.isLocked()) {
      throw new Error('检测到软件需要更新到最新版本，请先完成升级后再使用');
    }
    const settings = await loadSettings();
    const saveDir = opts.saveDir || settings.downloadDir;
    const freeBytes = await getFreeDiskSpace(saveDir);
    if (freeBytes > 0 && opts.expectedBytes && freeBytes < opts.expectedBytes + 512 * 1024 * 1024) {
      const needGb = ((opts.expectedBytes + 512 * 1024 * 1024) / 1000 ** 3).toFixed(1);
      const haveGb = (freeBytes / 1000 ** 3).toFixed(1);
      throw new Error(
        `下载存放磁盘空间不足！需要约 ${needGb} GB，当前文件夹所在盘仅剩 ${haveGb} GB。请先点“更换保存位置”换到空间更大的盘（如 D/E/F/G 盘）。`
      );
    }

    const mirrors =
      Array.isArray(opts.mirrors) && opts.mirrors.length > 0
        ? opts.mirrors
        : [
            {
              id: 'primary',
              label: '主力线路（国内直链）',
              url: opts.url,
              fileName: opts.fileName,
              sizeBytes: opts.expectedBytes || 0,
              kind: 'usb-dmg',
              platform: 'all'
            }
          ];

    return downloader.downloadWithMirrors({
      mirrors,
      preferredMirrorId: opts.preferredMirrorId || settings.preferredMirrorId || 'auto',
      autoSpeedTest: opts.autoSpeedTest !== undefined ? opts.autoSpeedTest : settings.autoSpeedTest !== false,
      saveDir,
      connections: opts.connections || settings.connections || 512,
      onProgress: (p) => sendToRenderer('download:progress', p),
      onMirrorEvent: (ev) => sendToRenderer('download:mirror', ev)
    });
  });

  ipcMain.handle('download:pause', async () => {
    downloader.pause();
    return true;
  });

  ipcMain.handle('download:cancel', async () => {
    downloader.cancel();
    return true;
  });

  ipcMain.handle('write:start', async (_, opts) => {
    if (autoUpdater && autoUpdater.isLocked()) {
      throw new Error('检测到软件需要更新到最新版本，请先完成升级后再使用');
    }
    return diskWriter.writeImage({
      imagePath: opts.imagePath,
      targetDeviceId: opts.targetDeviceId,
      expectedSizeBytes: opts.expectedSizeBytes,
      onProgress: (p) => sendToRenderer('write:progress', p)
    });
  });

  ipcMain.handle('write:cancel', async () => {
    diskWriter.cancel();
    return true;
  });
}

if (gotSingleInstanceLock) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    appendStartupLog(
      'INFO',
      `App ready: v${app.getVersion()} platform=${process.platform} arch=${process.arch} release=${os.release()}`
    );
    autoUpdater = new SilentAutoUpdater({
      currentVersion: app.getVersion(),
      userDataDir: app.getPath('userData'),
      onStateChange: (st) => sendToRenderer('update:state', st)
    });

    registerIpc();
    createWindow();

    // Immediately check for latest version on every startup (mandatory update gate)
    if (autoUpdater) {
      autoUpdater.checkAndSilentDownload({ manual: false }).catch(() => {});
    }

    // On macOS, silently refresh live Apple Official CDN InstallAssistant.pkg catalog in background
    if (process.platform === 'darwin') {
      const userDataDir = app.getPath('userData');
      fetchAppleOfficialInstallers(userDataDir)
        .then(async (appleOfficialMap) => {
          if (appleOfficialMap && Object.keys(appleOfficialMap).length > 0) {
            const settings = await loadSettings();
            const catalog = loadActiveCatalog(userDataDir);
            const annotated = annotateLocalDownloadStatus(catalog, settings.downloadDir, {
              userDataDir,
              appleOfficialMap
            });
            sendToRenderer('catalog:updated', annotated);
          }
        })
        .catch(() => {
          // non-fatal when offline
        });
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  downloader.pause();
  if (autoUpdater) autoUpdater.stop();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
