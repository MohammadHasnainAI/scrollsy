const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  globalShortcut,
  desktopCapturer,
  screen,
  ipcMain,
  clipboard,
  dialog,
  nativeImage,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const { ScrollStitcher } = require('./stitcher');
const { extractTextFromPng, cancelOcrJob, terminateOcrWorker } = require('./ocr');

const DEFAULT_SHORTCUT = 'CommandOrControl+Shift+C';
const MAX_STITCH_HEIGHT = 5000;
const MAX_CLIPBOARD_HEIGHT = 15000;
const SCROLL_TICK_MS = 350;

// Ensure only one copy of Scrollsy runs at a time.
const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.exit(0);
} else {
  let mainWindow = null;
  let tray = null;
  let isQuitting = false;
  let shortcutPaused = false;
  let isStartingCapture = false;
  let shortcutRegistered = true;
  let ocrJobCounter = 0;
  let isFinishingScroll = false;

  let overlayWindows = [];
  let overlaySnapshots = new Map();
  let scrollFrameWindow = null;
  let scrollControlWindow = null;
  let scrollSessionId = 0;

  let scrollState = {
    active: false,
    sessionId: 0,
    timer: null,
    capturing: false,
    display: null,
    rect: null,
    stitcher: null,
  };

  let lastCapture = {
    pngPath: null,
    width: 0,
    height: 0,
  };

  let settings = {
    shortcut: DEFAULT_SHORTCUT,
    startAtLogin: true,
    lastSaveDir: '',
  };

  app.on('second-instance', () => {
    showMainWindow('home');
  });

  function getSettingsPath() {
    return path.join(app.getPath('userData'), 'settings.json');
  }

  function loadSettings() {
    try {
      const file = getSettingsPath();
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        settings = {
          shortcut:
            typeof parsed.shortcut === 'string' && parsed.shortcut.trim()
              ? parsed.shortcut.trim()
              : DEFAULT_SHORTCUT,
          startAtLogin: typeof parsed.startAtLogin === 'boolean' ? parsed.startAtLogin : true,
          lastSaveDir: typeof parsed.lastSaveDir === 'string' ? parsed.lastSaveDir : '',
        };
      }
    } catch {
      // Keep default settings if file cannot be read
    }
    if (!settings.lastSaveDir) {
      try {
        settings.lastSaveDir = app.getPath('pictures');
      } catch {
        settings.lastSaveDir = app.getPath('home');
      }
    }
  }

  function saveSettingsToDisk() {
    try {
      fs.mkdirSync(app.getPath('userData'), { recursive: true });
      fs.writeFileSync(getSettingsPath(), JSON.stringify(settings, null, 2), 'utf8');
    } catch {
      // Skip write if userData directory is unavailable
    }
  }

  function cleanupTempPreview(filePath) {
    if (!filePath) return;
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch {
      // Ignore cleanup errors for temp files
    }
  }

  function applyAutoLaunch() {
    try {
      if (app.isPackaged) {
        app.setLoginItemSettings({
          openAtLogin: Boolean(settings.startAtLogin),
          openAsHidden: true,
        });
      }
    } catch {
      // Skip if Windows refuses login item update
    }
  }

  function formatShortcutLabel(accelerator) {
    if (!accelerator) return 'Ctrl + Shift + C';
    return accelerator
      .replace(/CommandOrControl/gi, 'Ctrl')
      .replace(/Control/gi, 'Ctrl')
      .replace(/\+/g, ' + ');
  }

  function registerCaptureShortcut(accelerator) {
    globalShortcut.unregisterAll();
    try {
      const ok = globalShortcut.register(accelerator, () => {
        if (!shortcutPaused) {
          startCaptureFlow();
        }
      });
      shortcutRegistered = Boolean(ok && globalShortcut.isRegistered(accelerator));
      if (!shortcutRegistered) {
        return {
          ok: false,
          error: 'That shortcut is already used by another app. Try a different key.',
        };
      }
      return { ok: true };
    } catch {
      shortcutRegistered = false;
      return {
        ok: false,
        error: 'Could not use that shortcut. Try Ctrl + Shift + another letter.',
      };
    }
  }

  function loadAssetIcon(filename) {
    const fullPath = path.join(__dirname, 'assets', filename);
    if (fs.existsSync(fullPath)) {
      return nativeImage.createFromPath(fullPath);
    }
    return nativeImage.createEmpty();
  }

  function getTrayTooltip() {
    const label = formatShortcutLabel(settings.shortcut);
    return shortcutRegistered
      ? `Scrollsy (${label})`
      : 'Scrollsy (Shortcut busy — open Settings)';
  }

  function createTray() {
    if (tray) return;
    const icon = loadAssetIcon('tray-icon.png');
    tray = new Tray(icon);
    tray.setToolTip(getTrayTooltip());
    rebuildTrayMenu();

    tray.on('click', () => {
      showMainWindow('home');
    });
  }

  function rebuildTrayMenu() {
    if (!tray) return;
    const menu = Menu.buildFromTemplate([
      {
        label: `Start Scrolling Capture  (${formatShortcutLabel(settings.shortcut)})`,
        click: () => startCaptureFlow(),
      },
      { type: 'separator' },
      {
        label: 'Open Scrollsy',
        click: () => showMainWindow('home'),
      },
      {
        label: '3-Step Help',
        click: () => showMainWindow('help'),
      },
      {
        label: 'Settings',
        click: () => showMainWindow('settings'),
      },
      { type: 'separator' },
      {
        label: 'Quit Scrollsy',
        click: () => {
          isQuitting = true;
          cleanupOverlays();
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.setToolTip(getTrayTooltip());
  }

  function createMainWindow() {
    const primary = screen.getPrimaryDisplay().workAreaSize;
    const width = Math.min(980, Math.max(540, primary.width - 48));
    const height = Math.min(760, Math.max(520, primary.height - 48));

    mainWindow = new BrowserWindow({
      width,
      height,
      minWidth: 520,
      minHeight: 500,
      show: false,
      title: 'Scrollsy',
      backgroundColor: '#F7F7F5',
      icon: loadAssetIcon('icon.png'),
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

    mainWindow.on('hide', () => {
      shortcutPaused = false;
    });

    mainWindow.on('close', (event) => {
      shortcutPaused = false;
      if (!isQuitting) {
        event.preventDefault();
        mainWindow.hide();
      }
    });

    mainWindow.on('closed', () => {
      mainWindow = null;
    });
  }

  function showMainWindow(view) {
    if (!mainWindow) {
      createMainWindow();
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore();
    }
    mainWindow.show();
    mainWindow.focus();
    if (view) {
      const send = () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('app:navigate', view);
        }
      };
      if (mainWindow.webContents.isLoading()) {
        mainWindow.webContents.once('did-finish-load', send);
      } else {
        send();
      }
    }
  }

  function destroyWindowImmediate(win) {
    if (!win || win.isDestroyed()) return;
    try {
      win.hide();
    } catch {
      // Ignore during teardown
    }
    try {
      win.destroy();
    } catch {
      // Ignore during teardown
    }
  }

  function stopScrollLoop() {
    scrollState.active = false;
    scrollSessionId += 1;
    scrollState.sessionId = scrollSessionId;
    if (scrollState.timer) {
      clearTimeout(scrollState.timer);
      scrollState.timer = null;
    }
    scrollState.capturing = false;
  }

  function cleanupOverlays() {
    stopScrollLoop();

    for (const win of overlayWindows) {
      destroyWindowImmediate(win);
    }
    overlayWindows = [];
    overlaySnapshots.clear();

    destroyWindowImmediate(scrollFrameWindow);
    scrollFrameWindow = null;

    destroyWindowImmediate(scrollControlWindow);
    scrollControlWindow = null;
  }

  function getMaxPhysicalDisplaySize(displays) {
    let maxW = 1920;
    let maxH = 1080;
    for (const d of displays) {
      const scale = d.scaleFactor || 1;
      const pw = Math.round(d.bounds.width * scale);
      const ph = Math.round(d.bounds.height * scale);
      if (pw > maxW) maxW = pw;
      if (ph > maxH) maxH = ph;
    }
    return { width: maxW, height: maxH };
  }

  async function captureAllDisplayImages(displays) {
    const thumbSize = getMaxPhysicalDisplaySize(displays);
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: thumbSize,
    });

    if (!sources || sources.length === 0) {
      return [];
    }

    const used = new Set();
    const results = [];
    for (let i = 0; i < displays.length; i++) {
      const display = displays[i];
      let matched = sources.find(
        (s) => !used.has(s.id) && String(s.display_id) === String(display.id)
      );
      if (!matched && sources[i] && !used.has(sources[i].id)) {
        matched = sources[i];
      }
      if (!matched) {
        matched = sources.find((s) => !used.has(s.id));
      }
      if (matched && matched.thumbnail && !matched.thumbnail.isEmpty()) {
        used.add(matched.id);
        results.push({ display, image: matched.thumbnail });
      }
    }
    return results;
  }

  async function captureSingleDisplayImage(display) {
    const scale = display.scaleFactor || 1;
    const allDisplays = screen.getAllDisplays();
    const maxPhys = getMaxPhysicalDisplaySize(allDisplays);
    const thumbW = Math.max(maxPhys.width, Math.round(display.bounds.width * scale));
    const thumbH = Math.max(maxPhys.height, Math.round(display.bounds.height * scale));

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: thumbW, height: thumbH },
    });

    if (!sources || sources.length === 0) {
      return null;
    }

    let matched = sources.find((s) => String(s.display_id) === String(display.id));
    if (!matched) {
      const idx = allDisplays.findIndex((d) => d.id === display.id);
      matched = sources[idx] || sources[0];
    }
    return matched && matched.thumbnail && !matched.thumbnail.isEmpty()
      ? matched.thumbnail
      : null;
  }

  function applyExactDisplayBounds(win, display) {
    const b = {
      x: Math.round(display.bounds.x),
      y: Math.round(display.bounds.y),
      width: Math.round(display.bounds.width),
      height: Math.round(display.bounds.height),
    };
    win.setMinimumSize(1, 1);
    win.setBounds(b);
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function startCaptureFlow() {
    if (scrollState.active || isStartingCapture || isFinishingScroll) {
      return;
    }

    isStartingCapture = true;
    try {
      cleanupOverlays();

      const wasVisible = mainWindow && mainWindow.isVisible();
      if (wasVisible) {
        mainWindow.hide();
        await wait(240);
      } else {
        await wait(90);
      }

      const displays = screen.getAllDisplays();
      const capturedList = await captureAllDisplayImages(displays);

      if (capturedList.length === 0) {
        showMainWindow('home');
        return;
      }

      for (const item of capturedList) {
        const { display, image } = item;
        const win = new BrowserWindow({
          x: Math.round(display.bounds.x),
          y: Math.round(display.bounds.y),
          width: Math.round(display.bounds.width),
          height: Math.round(display.bounds.height),
          show: false,
          frame: false,
          transparent: true,
          alwaysOnTop: true,
          skipTaskbar: true,
          resizable: false,
          movable: false,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          hasShadow: false,
          backgroundColor: '#00000000',
          webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
          },
        });

        applyExactDisplayBounds(win, display);
        win.setAlwaysOnTop(true, 'screen-saver');

        overlayWindows.push(win);
        overlaySnapshots.set(win.id, { nativeImage: image, display });

        const dataUrl = image.toDataURL();
        win.webContents.once('did-finish-load', () => {
          if (win.isDestroyed()) return;
          applyExactDisplayBounds(win, display);
          win.webContents.send('overlay:init', {
            dataUrl,
            displayWidth: display.bounds.width,
            displayHeight: display.bounds.height,
          });
          win.show();
          win.focus();
        });

        win.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
      }
    } catch {
      cleanupOverlays();
      showMainWindow('home');
    } finally {
      isStartingCapture = false;
    }
  }

  function cropNativeImageToRect(image, display, rect) {
    const imgSize = image.getSize();
    const hasRatios =
      typeof rect.rx === 'number' &&
      typeof rect.ry === 'number' &&
      typeof rect.rw === 'number' &&
      typeof rect.rh === 'number';

    let rawX;
    let rawY;
    let rawW;
    let rawH;

    if (hasRatios) {
      rawX = rect.rx * imgSize.width;
      rawY = rect.ry * imgSize.height;
      rawW = rect.rw * imgSize.width;
      rawH = rect.rh * imgSize.height;
    } else {
      const scaleX = imgSize.width / Math.max(1, display.bounds.width);
      const scaleY = imgSize.height / Math.max(1, display.bounds.height);
      rawX = rect.x * scaleX;
      rawY = rect.y * scaleY;
      rawW = rect.width * scaleX;
      rawH = rect.height * scaleY;
    }

    const x = Math.max(0, Math.min(imgSize.width - 1, Math.round(rawX)));
    const y = Math.max(0, Math.min(imgSize.height - 1, Math.round(rawY)));
    const width = Math.max(1, Math.min(imgSize.width - x, Math.round(rawW)));
    const height = Math.max(1, Math.min(imgSize.height - y, Math.round(rawH)));

    return image.crop({ x, y, width, height });
  }

  function showPreviewFromPngBuffer(pngBuffer, width, height, meta) {
    // Cancel any running OCR from an earlier capture so the new one starts fresh.
    ocrJobCounter += 1;
    cancelOcrJob();

    const oldPath = lastCapture.pngPath;
    const tempPath = path.join(app.getPath('temp'), `scrollsy-preview-${Date.now()}.png`);

    try {
      fs.writeFileSync(tempPath, pngBuffer);
    } catch {
      showMainWindow('home');
      return;
    }

    lastCapture = {
      pngPath: tempPath,
      width,
      height,
    };
    cleanupTempPreview(oldPath);

    const fileUrl = `${pathToFileURL(tempPath).toString()}?t=${Date.now()}`;
    const extra = meta || {};

    showMainWindow('preview');
    const sendPreview = () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('preview:ready', {
          dataUrl: fileUrl,
          width,
          height,
          framesCount: extra.framesCount || 1,
          hadNoOverlap: Boolean(extra.hadNoOverlap),
          reachedLimit: Boolean(extra.reachedLimit),
          maxHeight: extra.maxHeight || MAX_STITCH_HEIGHT,
        });
      }
    };
    if (mainWindow.webContents.isLoading()) {
      mainWindow.webContents.once('did-finish-load', sendPreview);
    } else {
      sendPreview();
    }
  }

  function placeControlWindowOutsideRect(display, rect) {
    const ctrlW = 420;
    const ctrlH = 84;
    const margin = 16;

    const work = display.bounds;
    const selLeft = work.x + rect.x;
    const selTop = work.y + rect.y;
    const selRight = selLeft + rect.width;
    const selBottom = selTop + rect.height;

    const spaceBelow = work.y + work.height - selBottom;
    const spaceAbove = selTop - work.y;
    const spaceRight = work.x + work.width - selRight;
    const spaceLeft = selLeft - work.x;

    let cx = Math.round(selLeft + rect.width / 2 - ctrlW / 2);
    let cy = selBottom + margin;

    if (spaceBelow >= ctrlH + margin) {
      cy = selBottom + margin;
    } else if (spaceAbove >= ctrlH + margin) {
      cy = selTop - ctrlH - margin;
    } else if (spaceRight >= ctrlW + margin) {
      cx = selRight + margin;
      cy = Math.round(selTop + Math.min(rect.height / 2, 120) - ctrlH / 2);
    } else if (spaceLeft >= ctrlW + margin) {
      cx = selLeft - ctrlW - margin;
      cy = Math.round(selTop + Math.min(rect.height / 2, 120) - ctrlH / 2);
    } else {
      cy = work.y + 12;
    }

    cx = Math.max(work.x + 8, Math.min(work.x + work.width - ctrlW - 8, cx));
    cy = Math.max(work.y + 8, Math.min(work.y + work.height - ctrlH - 8, cy));

    return { x: Math.round(cx), y: Math.round(cy), width: ctrlW, height: ctrlH };
  }

  async function startManualScrollingMode(display, rect) {
    cleanupOverlays();

    const freshDisplay = screen.getDisplayMatching(display.bounds) || display;
    const sessionId = scrollSessionId + 1;
    scrollSessionId = sessionId;

    const dispW = Math.max(1, Math.round(freshDisplay.bounds.width));
    const dispH = Math.max(1, Math.round(freshDisplay.bounds.height));
    const safeX = Math.max(0, Math.min(dispW - 20, Math.round(rect.x)));
    const safeY = Math.max(0, Math.min(dispH - 20, Math.round(rect.y)));
    const safeW = Math.max(20, Math.min(dispW - safeX, Math.round(rect.width)));
    const safeH = Math.max(20, Math.min(dispH - safeY, Math.round(rect.height)));

    scrollState = {
      active: true,
      sessionId,
      timer: null,
      capturing: false,
      display: freshDisplay,
      rect: {
        x: safeX,
        y: safeY,
        width: safeW,
        height: safeH,
        rx: typeof rect.rx === 'number' ? Math.max(0, Math.min(1, rect.rx)) : safeX / dispW,
        ry: typeof rect.ry === 'number' ? Math.max(0, Math.min(1, rect.ry)) : safeY / dispH,
        rw: typeof rect.rw === 'number' ? Math.max(0.01, Math.min(1, rect.rw)) : safeW / dispW,
        rh: typeof rect.rh === 'number' ? Math.max(0.01, Math.min(1, rect.rh)) : safeH / dispH,
      },
      stitcher: new ScrollStitcher({ maxHeight: MAX_STITCH_HEIGHT }),
    };

    // Wait briefly so the dimmed selection overlay is completely gone before capturing frame 1.
    await wait(240);
    if (!scrollState.active || scrollState.sessionId !== sessionId) {
      return;
    }

    scrollFrameWindow = new BrowserWindow({
      x: Math.round(freshDisplay.bounds.x),
      y: Math.round(freshDisplay.bounds.y),
      width: Math.round(freshDisplay.bounds.width),
      height: Math.round(freshDisplay.bounds.height),
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      resizable: false,
      movable: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    applyExactDisplayBounds(scrollFrameWindow, freshDisplay);
    scrollFrameWindow.setAlwaysOnTop(true, 'screen-saver');
    scrollFrameWindow.setIgnoreMouseEvents(true, { forward: true });
    scrollFrameWindow.setFocusable(false);
    // Border is drawn strictly 5px outside the capture rect; avoid setContentProtection on this
    // fullscreen window so older Windows builds/VMs never capture it as black.
    scrollFrameWindow.webContents.once('did-finish-load', () => {
      if (
        scrollState.active &&
        scrollState.sessionId === sessionId &&
        scrollFrameWindow &&
        !scrollFrameWindow.isDestroyed()
      ) {
        applyExactDisplayBounds(scrollFrameWindow, freshDisplay);
        scrollFrameWindow.setIgnoreMouseEvents(true, { forward: true });
        scrollFrameWindow.setFocusable(false);
        scrollFrameWindow.webContents.send('scroll-frame:init', { rect: scrollState.rect });
        scrollFrameWindow.showInactive();
        scrollFrameWindow.setIgnoreMouseEvents(true, { forward: true });
      }
    });
    scrollFrameWindow.loadFile(path.join(__dirname, 'renderer', 'scroll-frame.html'));

    const ctrlBounds = placeControlWindowOutsideRect(freshDisplay, scrollState.rect);
    scrollControlWindow = new BrowserWindow({
      x: ctrlBounds.x,
      y: ctrlBounds.y,
      width: ctrlBounds.width,
      height: ctrlBounds.height,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      movable: true,
      hasShadow: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    scrollControlWindow.setAlwaysOnTop(true, 'screen-saver');
    try {
      scrollControlWindow.setContentProtection(true);
    } catch {
      // Ignore if unavailable
    }
    scrollControlWindow.webContents.once('did-finish-load', () => {
      if (
        scrollState.active &&
        scrollState.sessionId === sessionId &&
        scrollControlWindow &&
        !scrollControlWindow.isDestroyed()
      ) {
        scrollControlWindow.showInactive();
      }
    });
    scrollControlWindow.loadFile(path.join(__dirname, 'renderer', 'scroll-controls.html'));

    const tick = async () => {
      if (!scrollState.active || scrollState.sessionId !== sessionId) return;
      if (!scrollState.capturing) {
        scrollState.capturing = true;
        try {
          const frameImg = await captureSingleDisplayImage(scrollState.display);
          if (
            scrollState.active &&
            scrollState.sessionId === sessionId &&
            frameImg &&
            !frameImg.isEmpty()
          ) {
            const cropped = cropNativeImageToRect(frameImg, scrollState.display, scrollState.rect);
            const size = cropped.getSize();
            const bitmap = cropped.toBitmap();
            const res = scrollState.stitcher.addFrame(bitmap, size.width, size.height);

            if (scrollControlWindow && !scrollControlWindow.isDestroyed()) {
              scrollControlWindow.webContents.send('scroll:status', res);
            }
            if (scrollFrameWindow && !scrollFrameWindow.isDestroyed()) {
              scrollFrameWindow.webContents.send('scroll:status', res);
            }

            // Fixed scrolling limit reached: stop automatically after briefly showing the notice.
            if (res && res.status === 'limit') {
              if (scrollState.timer) {
                clearTimeout(scrollState.timer);
                scrollState.timer = null;
              }
              setTimeout(() => {
                if (scrollState.active && scrollState.sessionId === sessionId) {
                  finishScrollingCapture(true);
                }
              }, 700);
              return;
            }
          }
        } catch {
          // Skip transient frame capture failure
        } finally {
          if (scrollState.sessionId === sessionId) {
            scrollState.capturing = false;
          }
        }
      }
      if (scrollState.active && scrollState.sessionId === sessionId) {
        scrollState.timer = setTimeout(tick, SCROLL_TICK_MS);
      }
    };

    // Capture the first frame right away, then every 350ms so brisk mouse-wheel scrolls overlap reliably.
    scrollState.timer = setTimeout(tick, 40);
  }

  async function finishScrollingCapture(skipFinalFrame) {
    if (!scrollState.active || isFinishingScroll) return;
    isFinishingScroll = true;
    const stitcher = scrollState.stitcher;
    const targetDisplay = scrollState.display;
    const targetRect = scrollState.rect;
    scrollState.active = false;
    scrollSessionId += 1;
    if (scrollState.timer) {
      clearTimeout(scrollState.timer);
      scrollState.timer = null;
    }

    if (scrollFrameWindow && !scrollFrameWindow.isDestroyed()) {
      scrollFrameWindow.hide();
    }
    if (scrollControlWindow && !scrollControlWindow.isDestroyed()) {
      scrollControlWindow.hide();
    }

    let waited = 0;
    while (scrollState.capturing && waited < 600) {
      await wait(40);
      waited += 40;
    }

    try {
      if (!skipFinalFrame) {
        await wait(500);
        if (targetDisplay && targetRect && stitcher && !stitcher.reachedLimit) {
          const finalDisplay = await captureSingleDisplayImage(targetDisplay);
          if (finalDisplay && !finalDisplay.isEmpty()) {
            const cropped = cropNativeImageToRect(finalDisplay, targetDisplay, targetRect);
            const sz = cropped.getSize();
            const bitmap = cropped.toBitmap();
            if (sz.width >= 20 && sz.height >= 20 && bitmap.length >= sz.width * sz.height * 4) {
              stitcher.addFrame(bitmap, sz.width, sz.height);
            }
          }
        }
      }
    } catch {
      // Keep frames captured before Done
    } finally {
      cleanupOverlays();
      isFinishingScroll = false;
    }

    try {
      const result = stitcher ? stitcher.getResult() : null;
      if (!result || !result.buffer || result.width < 1 || result.height < 1) {
        showMainWindow('home');
        return;
      }

      const rawView = Buffer.from(
        result.buffer.buffer,
        result.buffer.byteOffset,
        result.buffer.byteLength
      );
      const stitchedImg = nativeImage.createFromBitmap(rawView, {
        width: result.width,
        height: result.height,
      });
      if (stitchedImg.isEmpty()) {
        showMainWindow('home');
        return;
      }
      const pngBuffer = stitchedImg.toPNG();
      if (!pngBuffer || pngBuffer.length === 0) {
        showMainWindow('home');
        return;
      }
      showPreviewFromPngBuffer(pngBuffer, result.width, result.height, {
        framesCount: result.framesCount,
        hadNoOverlap: result.hadNoOverlap,
        reachedLimit: result.reachedLimit,
        maxHeight: result.maxHeight || MAX_STITCH_HEIGHT,
      });
    } catch {
      showMainWindow('home');
    }
  }

  // ---------- IPC Handlers ----------

  ipcMain.handle('app:get-state', () => {
    return {
      shortcut: settings.shortcut,
      shortcutLabel: formatShortcutLabel(settings.shortcut),
      startAtLogin: settings.startAtLogin,
      hasPreview: Boolean(lastCapture.pngPath && fs.existsSync(lastCapture.pngPath)),
      shortcutRegistered,
      maxHeight: MAX_STITCH_HEIGHT,
    };
  });

  ipcMain.on('capture:start', () => {
    startCaptureFlow();
  });

  ipcMain.on('app:open-view', (_event, view) => {
    showMainWindow(view);
  });

  ipcMain.on('app:hide-window', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.hide();
    }
  });

  ipcMain.on('app:quit', () => {
    isQuitting = true;
    cleanupOverlays();
    app.quit();
  });

  ipcMain.on('settings:pause-shortcut', (_event, paused) => {
    shortcutPaused = Boolean(paused);
  });

  ipcMain.handle('settings:save', (_event, partial) => {
    if (partial && typeof partial.startAtLogin === 'boolean') {
      settings.startAtLogin = partial.startAtLogin;
      applyAutoLaunch();
    }

    if (partial && typeof partial.shortcut === 'string' && partial.shortcut.trim()) {
      const candidate = partial.shortcut.trim();
      const res = registerCaptureShortcut(candidate);
      if (!res.ok) {
        registerCaptureShortcut(settings.shortcut);
        rebuildTrayMenu();
        return {
          ok: false,
          error: res.error,
          shortcut: settings.shortcut,
          shortcutLabel: formatShortcutLabel(settings.shortcut),
        };
      }
      settings.shortcut = candidate;
      rebuildTrayMenu();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('settings:shortcut-updated', {
          shortcut: settings.shortcut,
          shortcutLabel: formatShortcutLabel(settings.shortcut),
        });
      }
    }

    saveSettingsToDisk();
    return {
      ok: true,
      shortcut: settings.shortcut,
      shortcutLabel: formatShortcutLabel(settings.shortcut),
      startAtLogin: settings.startAtLogin,
    };
  });

  ipcMain.handle('settings:reset-shortcut', () => {
    const res = registerCaptureShortcut(DEFAULT_SHORTCUT);
    settings.shortcut = DEFAULT_SHORTCUT;
    saveSettingsToDisk();
    rebuildTrayMenu();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('settings:shortcut-updated', {
        shortcut: settings.shortcut,
        shortcutLabel: formatShortcutLabel(settings.shortcut),
      });
    }
    return {
      ok: res.ok,
      shortcut: settings.shortcut,
      shortcutLabel: formatShortcutLabel(settings.shortcut),
    };
  });

  ipcMain.handle('preview:copy', () => {
    if (!lastCapture.pngPath || !fs.existsSync(lastCapture.pngPath)) {
      return { ok: false };
    }
    try {
      const img = nativeImage.createFromPath(lastCapture.pngPath);
      if (img.isEmpty()) return { ok: false };
      const sz = img.getSize();

      if (sz.height > MAX_CLIPBOARD_HEIGHT) {
        const ratio = MAX_CLIPBOARD_HEIGHT / sz.height;
        const resized = img.resize({
          width: Math.max(1, Math.round(sz.width * ratio)),
          height: MAX_CLIPBOARD_HEIGHT,
          quality: 'best',
        });
        clipboard.writeImage(resized);
        return { ok: true, scaledForClipboard: true };
      }

      clipboard.writeImage(img);
      return { ok: true, scaledForClipboard: false };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('preview:save', async () => {
    if (!lastCapture.pngPath || !fs.existsSync(lastCapture.pngPath)) {
      return { ok: false, canceled: true };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const defaultName = `Scrollsy-${stamp}.png`;
    const defaultPath = path.join(settings.lastSaveDir || app.getPath('pictures'), defaultName);

    const result = await dialog.showSaveDialog(mainWindow || undefined, {
      title: 'Save Scrolling Screenshot as PNG',
      defaultPath,
      filters: [{ name: 'PNG Image', extensions: ['png'] }],
    });

    if (result.canceled || !result.filePath) {
      return { ok: false, canceled: true };
    }

    try {
      await fs.promises.copyFile(lastCapture.pngPath, result.filePath);
      settings.lastSaveDir = path.dirname(result.filePath);
      saveSettingsToDisk();
      return { ok: true, filePath: result.filePath };
    } catch {
      return { ok: false, error: 'Could not save the image there.' };
    }
  });

  ipcMain.handle('preview:extract-text', async () => {
    if (!lastCapture.pngPath || !fs.existsSync(lastCapture.pngPath)) {
      return { ok: false, error: 'No screenshot found to read.' };
    }

    ocrJobCounter += 1;
    const jobId = ocrJobCounter;
    await cancelOcrJob();
    if (jobId !== ocrJobCounter) {
      return { ok: false, canceled: true };
    }

    try {
      const text = await extractTextFromPng(lastCapture.pngPath, (progress) => {
        if (jobId === ocrJobCounter && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('ocr:progress', progress);
        }
      });
      if (jobId !== ocrJobCounter) {
        return { ok: false, canceled: true };
      }
      return { ok: true, text };
    } catch (err) {
      if ((err && err.canceled) || jobId !== ocrJobCounter) {
        return { ok: false, canceled: true };
      }
      return {
        ok: false,
        error: err && err.message ? err.message : 'Could not read text from this image.',
      };
    }
  });

  ipcMain.on('preview:cancel-ocr', () => {
    ocrJobCounter += 1;
    cancelOcrJob();
  });

  ipcMain.handle('preview:copy-text', (_event, text) => {
    if (typeof text !== 'string') return { ok: false };
    try {
      clipboard.writeText(text);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.on('overlay:selection-started', (event) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    for (const win of overlayWindows) {
      if (win && !win.isDestroyed() && win.id !== senderWin?.id) {
        win.webContents.send('overlay:reset');
      }
    }
  });

  ipcMain.on('overlay:start-scroll', (event, rect) => {
    const senderWin = BrowserWindow.fromWebContents(event.sender);
    const entry = senderWin ? overlaySnapshots.get(senderWin.id) : null;
    if (!entry || !rect || rect.width < 40 || rect.height < 60) {
      cleanupOverlays();
      return;
    }
    startManualScrollingMode(entry.display, rect);
  });

  ipcMain.on('overlay:cancel', () => {
    cleanupOverlays();
  });

  ipcMain.on('scroll:done', () => {
    finishScrollingCapture();
  });

  ipcMain.on('scroll:cancel', () => {
    cleanupOverlays();
  });

  app.on('window-all-closed', (event) => {
    event.preventDefault();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    globalShortcut.unregisterAll();
    cleanupOverlays();
    cleanupTempPreview(lastCapture.pngPath);
    lastCapture.pngPath = null;
    terminateOcrWorker();
  });

  app.whenReady().then(() => {
    loadSettings();
    applyAutoLaunch();
    createTray();
    createMainWindow();
    registerCaptureShortcut(settings.shortcut);
    rebuildTrayMenu();

    let loginSettings = {};
    try {
      loginSettings = app.getLoginItemSettings();
    } catch {
      loginSettings = {};
    }
    const launchedHidden = Boolean(
      loginSettings.wasOpenedAsHidden || process.argv.includes('--hidden')
    );

    if (!launchedHidden) {
      showMainWindow('home');
    }
  });
}
