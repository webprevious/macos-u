const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('macUsbApi', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getCatalog: () => ipcRenderer.invoke('catalog:get'),
  refreshRemoteCatalog: (url) => ipcRenderer.invoke('catalog:refresh', url),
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
  onWriteProgress: (cb) => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('write:progress', handler);
    return () => ipcRenderer.removeListener('write:progress', handler);
  }
});
