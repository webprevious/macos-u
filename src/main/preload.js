const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('macUsbApi', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getUpdateState: () => ipcRenderer.invoke('update:state'),
  checkUpdateNow: () => ipcRenderer.invoke('update:check'),
  installDownloadedUpdate: () => ipcRenderer.invoke('update:install'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  openExternalUrl: (url) => ipcRenderer.invoke('shell:openExternal', url),
  getCatalog: () => ipcRenderer.invoke('catalog:get'),
  refreshRemoteCatalog: (url) => ipcRenderer.invoke('catalog:refresh', url),
  refreshAppleOfficial: () => ipcRenderer.invoke('catalog:refreshApple'),
  benchmarkMirrors: (mirrors) => ipcRenderer.invoke('mirrors:benchmark', mirrors),
  listDisks: () => ipcRenderer.invoke('disks:list'),
  getFreeSpace: (dir) => ipcRenderer.invoke('fs:freeSpace', dir),
  chooseDownloadDir: () => ipcRenderer.invoke('dialog:chooseDownloadDir'),
  chooseLocalImage: () => ipcRenderer.invoke('dialog:chooseLocalImage'),
  inspectImage: (filePath) => ipcRenderer.invoke('image:inspect', filePath),
  openFolder: (targetPath) => ipcRenderer.invoke('shell:openFolder', targetPath),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),

  startDownload: (opts) => ipcRenderer.invoke('download:start', opts),
  pauseDownload: () => ipcRenderer.invoke('download:pause'),
  cancelDownload: () => ipcRenderer.invoke('download:cancel'),

  startWrite: (opts) => ipcRenderer.invoke('write:start', opts),
  cancelWrite: () => ipcRenderer.invoke('write:cancel'),

  onDownloadProgress: (cb) => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('download:progress', handler);
    return () => ipcRenderer.removeListener('download:progress', handler);
  },
  onDownloadMirror: (cb) => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('download:mirror', handler);
    return () => ipcRenderer.removeListener('download:mirror', handler);
  },
  onCatalogUpdated: (cb) => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('catalog:updated', handler);
    return () => ipcRenderer.removeListener('catalog:updated', handler);
  },
  onUpdateState: (cb) => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('update:state', handler);
    return () => ipcRenderer.removeListener('update:state', handler);
  },
  onWriteProgress: (cb) => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('write:progress', handler);
    return () => ipcRenderer.removeListener('write:progress', handler);
  }
});
