const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process to use
// ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electron', {
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  getAppPath: () => ipcRenderer.invoke('get-app-path'),
  platform: process.platform
});

// Expose app information
contextBridge.exposeInMainWorld('appInfo', {
  version: '1.0.0',
  name: 'Database Migration Tool',
  isElectron: true
});
