/**
 * Narrow, opt-in preload bridge for the MK75 Desktop tray app (`contextIsolation: true`, `nodeIntegration: false`).
 * The web app runs identically in normal browsers where `window.mk75Desktop` is undefined.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mk75Desktop', {
  platform: process.platform,
  updateTray(state) {
    ipcRenderer.send('mk75:update-tray', state);
  },
  setWatchApps(enabled) {
    ipcRenderer.send('mk75:watch-apps', Boolean(enabled));
  },
  onTrayAction(cb) {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, action) => cb(action);
    ipcRenderer.on('mk75:tray-action', handler);
    return () => ipcRenderer.removeListener('mk75:tray-action', handler);
  },
  onActiveApp(cb) {
    if (typeof cb !== 'function') return () => {};
    const handler = (_event, appInfo) => cb(appInfo);
    ipcRenderer.on('mk75:active-app', handler);
    return () => ipcRenderer.removeListener('mk75:active-app', handler);
  },
});
