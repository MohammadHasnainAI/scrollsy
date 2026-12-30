const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('scrollsy', {
  // General app info & navigation
  getAppState: () => ipcRenderer.invoke('app:get-state'),
  startCapture: () => ipcRenderer.send('capture:start'),
  openView: (view) => ipcRenderer.send('app:open-view', view),
  hideWindow: () => ipcRenderer.send('app:hide-window'),
  quitApp: () => ipcRenderer.send('app:quit'),

  // Settings
  saveSettings: (partial) => ipcRenderer.invoke('settings:save', partial),
  resetShortcut: () => ipcRenderer.invoke('settings:reset-shortcut'),
  setShortcutPause: (paused) => ipcRenderer.send('settings:pause-shortcut', paused),

  // Preview actions
  copyImage: () => ipcRenderer.invoke('preview:copy'),
  saveImage: () => ipcRenderer.invoke('preview:save'),
  extractText: () => ipcRenderer.invoke('preview:extract-text'),
  cancelExtractText: () => ipcRenderer.send('preview:cancel-ocr'),
  copyText: (text) => ipcRenderer.invoke('preview:copy-text', text),
  retake: () => ipcRenderer.send('capture:start'),

  // macOS Screen Recording permission
  checkMacPermission: () => ipcRenderer.invoke('mac:check-permission'),
  openMacScreenSettings: () => ipcRenderer.send('mac:open-settings'),
  relaunchApp: () => ipcRenderer.send('app:relaunch'),

  // Overlay actions (area selection window)
  finishNormalCapture: (rect) => ipcRenderer.send('overlay:normal-capture', rect),
  startScrollCapture: (rect) => ipcRenderer.send('overlay:start-scroll', rect),
  cancelCapture: () => ipcRenderer.send('overlay:cancel'),
  clearOtherSelections: () => ipcRenderer.send('overlay:selection-started'),

  // Scrolling capture controls window
  finishScrollCapture: () => ipcRenderer.send('scroll:done'),
  cancelScrollCapture: () => ipcRenderer.send('scroll:cancel'),

  // Events from main process
  onPreviewReady: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('preview:ready', handler);
    return () => ipcRenderer.removeListener('preview:ready', handler);
  },
  onOcrProgress: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('ocr:progress', handler);
    return () => ipcRenderer.removeListener('ocr:progress', handler);
  },
  onNavigateView: (callback) => {
    const handler = (_event, view) => callback(view);
    ipcRenderer.on('app:navigate', handler);
    return () => ipcRenderer.removeListener('app:navigate', handler);
  },
  onOverlayInit: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('overlay:init', handler);
    return () => ipcRenderer.removeListener('overlay:init', handler);
  },
  onOverlayReset: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('overlay:reset', handler);
    return () => ipcRenderer.removeListener('overlay:reset', handler);
  },
  onScrollFrameInit: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('scroll-frame:init', handler);
    return () => ipcRenderer.removeListener('scroll-frame:init', handler);
  },
  onScrollStatus: (callback) => {
    const handler = (_event, status) => callback(status);
    ipcRenderer.on('scroll:status', handler);
    return () => ipcRenderer.removeListener('scroll:status', handler);
  },
  onShortcutUpdated: (callback) => {
    const handler = (_event, shortcut) => callback(shortcut);
    ipcRenderer.on('settings:shortcut-updated', handler);
    return () => ipcRenderer.removeListener('settings:shortcut-updated', handler);
  },
});
