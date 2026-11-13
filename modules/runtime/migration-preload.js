const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('migrationApi', {
  selectDirectory: () => ipcRenderer.invoke('data-migration:select-directory'),
  onProgress: listener => ipcRenderer.on('data-migration:progress', (_event, value) => listener(value))
})
