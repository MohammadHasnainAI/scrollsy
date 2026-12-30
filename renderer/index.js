(function () {
  'use strict';

  const views = {
    home: document.getElementById('view-home'),
    preview: document.getElementById('view-preview'),
    settings: document.getElementById('view-settings'),
    help: document.getElementById('view-help'),
    'mac-permission': document.getElementById('view-mac-permission'),
  };

  const navBtns = {
    home: document.getElementById('navHome'),
    help: document.getElementById('navHelp'),
    settings: document.getElementById('navSettings'),
  };

  const homeShortcut = document.getElementById('homeShortcut');
  const helpShortcutText = document.getElementById('helpShortcutText');
  const trayHint = document.getElementById('trayHint');
  const macBanner = document.getElementById('macBanner');
  const macSettingsRow = document.getElementById('macSettingsRow');
  const macPermStatus = document.getElementById('macPermStatus');

  const previewBody = document.getElementById('previewBody');
  const previewStage = document.getElementById('previewStage');
  const previewImg = document.getElementById('previewImg');
  const previewSize = document.getElementById('previewSize');
  const previewWarnBanner = document.getElementById('previewWarnBanner');
  const btnToggleZoom = document.getElementById('btnToggleZoom');
  const copyLabel = document.getElementById('copyLabel');
  const saveLabel = document.getElementById('saveLabel');

  const btnExtractText = document.getElementById('btnExtractText');
  const extractLabel = document.getElementById('extractLabel');
  const ocrPanel = document.getElementById('ocrPanel');
  const ocrStatus = document.getElementById('ocrStatus');
  const ocrProgressTrack = document.getElementById('ocrProgressTrack');
  const ocrProgressBar = document.getElementById('ocrProgressBar');
  const ocrTextBox = document.getElementById('ocrTextBox');
  const btnCopyText = document.getElementById('btnCopyText');
  const btnCloseOcr = document.getElementById('btnCloseOcr');

  const shortcutBox = document.getElementById('shortcutBox');
  const btnRecordShortcut = document.getElementById('btnRecordShortcut');
  const btnResetShortcut = document.getElementById('btnResetShortcut');
  const shortcutMsg = document.getElementById('shortcutMsg');
  const toggleAutoStart = document.getElementById('toggleAutoStart');

  let state = {
    isMac: false,
    shortcutLabel: 'Ctrl + Shift + C',
    recording: false,
    fitMode: true,
    readingOcr: false,
    ocrRequestId: 0,
  };

  function showView(name) {
    stopRecording();
    const target = name === 'mac-permission' && !state.isMac ? 'home' : name;
    Object.keys(views).forEach((key) => {
      views[key].classList.toggle('active', key === target);
    });
    Object.keys(navBtns).forEach((key) => {
      navBtns[key].classList.toggle('active', key === target);
    });
  }

  function setOcrStatus(text, tone) {
    ocrStatus.textContent = text;
    ocrStatus.classList.toggle('loading', tone === 'loading');
    ocrStatus.classList.toggle('error', tone === 'error');
  }

  function setOcrProgressBar(percent, visible) {
    if (!ocrProgressTrack || !ocrProgressBar) return;
    ocrProgressTrack.hidden = !visible;
    if (visible) {
      const clamped = Math.max(0, Math.min(100, Math.round(percent || 0)));
      ocrProgressBar.style.width = `${clamped}%`;
    }
  }

  function resetOcrPanel() {
    state.ocrRequestId += 1;
    state.readingOcr = false;
    ocrPanel.hidden = true;
    previewBody.classList.remove('ocr-open');
    ocrPanel.setAttribute('aria-busy', 'false');
    ocrTextBox.value = '';
    setOcrStatus('Read offline on your computer', 'idle');
    setOcrProgressBar(0, false);
    btnCopyText.disabled = true;
    btnCopyText.textContent = 'Copy All';
    btnCloseOcr.textContent = 'Hide';
    btnExtractText.disabled = false;
    extractLabel.textContent = 'Extract Text';
  }

  function updateShortcutUI(label) {
    state.shortcutLabel = label;
    homeShortcut.textContent = label;
    shortcutBox.textContent = label;
    helpShortcutText.textContent = `Press ${label} anywhere on your computer.`;
  }

  function updateMacStatusUI(status) {
    const granted = status === 'granted';
    macBanner.hidden = !state.isMac || granted;
    macPermStatus.textContent = granted ? 'Permission allowed!' : 'Permission needed';
    macPermStatus.classList.toggle('granted', granted);
    macPermStatus.classList.toggle('needed', !granted);
  }

  function stopRecording() {
    if (!state.recording) return;
    state.recording = false;
    shortcutBox.classList.remove('recording');
    btnRecordShortcut.textContent = 'Change';
    window.scrollsy.setShortcutPause(false);
    shortcutBox.textContent = state.shortcutLabel;
  }

  function eventToAccelerator(e) {
    const key = e.key;
    if (['Control', 'Shift', 'Alt', 'Meta'].includes(key)) {
      return null;
    }

    const parts = [];
    if (e.ctrlKey || e.metaKey) parts.push('CommandOrControl');
    if (e.altKey) parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');

    if (parts.length === 0) return 'NO_MOD';

    const keyMap = {
      ' ': 'Space',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ArrowLeft: 'Left',
      ArrowRight: 'Right',
      Escape: 'Esc',
    };
    const normalized = keyMap[key] || (key.length === 1 ? key.toUpperCase() : key);
    parts.push(normalized);
    return parts.join('+');
  }

  // Nav buttons
  navBtns.home.addEventListener('click', () => showView('home'));
  navBtns.help.addEventListener('click', () => showView('help'));
  navBtns.settings.addEventListener('click', () => showView('settings'));

  // Home buttons
  document.getElementById('btnCapture').addEventListener('click', () => window.scrollsy.startCapture());
  document.getElementById('btnOpenHelp').addEventListener('click', () => showView('help'));
  document.getElementById('btnOpenSettings').addEventListener('click', () => showView('settings'));
  document.getElementById('macBannerBtn').addEventListener('click', () => showView('mac-permission'));

  // Help / Settings back buttons
  document.getElementById('btnBackFromSettings').addEventListener('click', () => showView('home'));
  document.getElementById('btnBackFromHelp').addEventListener('click', () => showView('home'));
  document.getElementById('btnTryNow').addEventListener('click', () => window.scrollsy.startCapture());
  document.getElementById('btnOpenMacGuide').addEventListener('click', () => showView('mac-permission'));

  // Preview actions
  btnToggleZoom.addEventListener('click', () => {
    state.fitMode = !state.fitMode;
    previewStage.classList.toggle('fit-mode', state.fitMode);
    previewStage.classList.toggle('actual-mode', !state.fitMode);
    btnToggleZoom.textContent = state.fitMode ? 'Full Size' : 'Fit Screen';
  });

  document.getElementById('btnCopy').addEventListener('click', async () => {
    const res = await window.scrollsy.copyImage();
    if (res && res.ok) {
      copyLabel.textContent = res.scaledForClipboard ? 'Copied (fit)' : 'Copied!';
      setTimeout(() => {
        copyLabel.textContent = 'Copy';
      }, 2200);
    } else {
      copyLabel.textContent = 'Try Save PNG';
      setTimeout(() => {
        copyLabel.textContent = 'Copy';
      }, 2200);
    }
  });

  document.getElementById('btnSave').addEventListener('click', async () => {
    const res = await window.scrollsy.saveImage();
    if (res && res.ok) {
      saveLabel.textContent = 'Saved!';
      setTimeout(() => {
        saveLabel.textContent = 'Save PNG';
      }, 1800);
    } else if (res && res.error) {
      saveLabel.textContent = 'Save failed';
      setTimeout(() => {
        saveLabel.textContent = 'Save PNG';
      }, 2200);
    }
  });

  // Extract Text (offline Tesseract.js)
  btnExtractText.addEventListener('click', async () => {
    if (state.readingOcr) return;
    const reqId = state.ocrRequestId + 1;
    state.ocrRequestId = reqId;
    state.readingOcr = true;

    ocrPanel.hidden = false;
    previewBody.classList.add('ocr-open');
    ocrPanel.setAttribute('aria-busy', 'true');
    ocrTextBox.value = '';
    btnCopyText.disabled = true;
    btnCopyText.textContent = 'Copy All';
    btnCloseOcr.textContent = 'Cancel';
    btnExtractText.disabled = true;
    extractLabel.textContent = 'Reading...';
    setOcrStatus('Starting offline text reader (5% done · 95% left)', 'loading');
    setOcrProgressBar(5, true);

    let res;
    try {
      res = await window.scrollsy.extractText();
    } catch (err) {
      res = {
        ok: false,
        error:
          err && err.message
            ? err.message
            : 'Could not read text from this screenshot. Please try again.',
      };
    }

    if (state.ocrRequestId !== reqId) return;

    state.readingOcr = false;
    ocrPanel.setAttribute('aria-busy', 'false');
    btnExtractText.disabled = false;
    extractLabel.textContent = 'Extract Text';
    btnCloseOcr.textContent = 'Hide';
    setOcrProgressBar(0, false);

    if (res && res.canceled) {
      setOcrStatus('Stopped. Click Extract Text to try again.', 'idle');
      return;
    }

    if (res && res.ok) {
      const exactText = typeof res.text === 'string' ? res.text : '';
      ocrTextBox.value = exactText;
      if (exactText.trim().length === 0) {
        setOcrStatus('No text found in this screenshot.', 'idle');
        btnCopyText.disabled = true;
      } else {
        setOcrStatus('Done — read offline on your computer', 'idle');
        btnCopyText.disabled = false;
      }
    } else {
      const message =
        (res && res.error) || 'Could not read text from this screenshot. Please try again.';
      setOcrStatus(message, 'error');
      btnCopyText.disabled = true;
    }
  });

  btnCopyText.addEventListener('click', async () => {
    try {
      const res = await window.scrollsy.copyText(ocrTextBox.value);
      if (res && res.ok) {
        btnCopyText.textContent = 'Copied!';
      } else {
        btnCopyText.textContent = 'Copy failed';
      }
    } catch {
      btnCopyText.textContent = 'Copy failed';
    }
    setTimeout(() => {
      btnCopyText.textContent = 'Copy All';
    }, 1600);
  });

  btnCloseOcr.addEventListener('click', () => {
    if (state.readingOcr) {
      state.ocrRequestId += 1;
      state.readingOcr = false;
      window.scrollsy.cancelExtractText();
      ocrPanel.setAttribute('aria-busy', 'false');
      btnExtractText.disabled = false;
      extractLabel.textContent = 'Extract Text';
      btnCloseOcr.textContent = 'Hide';
      setOcrProgressBar(0, false);
      setOcrStatus('Stopped. Click Extract Text to try again.', 'idle');
      return;
    }
    ocrPanel.hidden = true;
    previewBody.classList.remove('ocr-open');
  });

  document.getElementById('btnRetake').addEventListener('click', () => window.scrollsy.retake());

  // Settings: shortcut recorder
  btnRecordShortcut.addEventListener('click', () => {
    if (state.recording) {
      stopRecording();
      return;
    }
    state.recording = true;
    window.scrollsy.setShortcutPause(true);
    shortcutBox.classList.add('recording');
    shortcutBox.textContent = 'Press keys...';
    btnRecordShortcut.textContent = 'Cancel';
    shortcutMsg.textContent = '';
    shortcutMsg.className = 'msg-line';
  });

  window.addEventListener('keydown', async (e) => {
    if (!state.recording) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.key === 'Escape') {
      stopRecording();
      return;
    }

    const acc = eventToAccelerator(e);
    if (!acc) return;
    if (acc === 'NO_MOD') {
      shortcutMsg.textContent = state.isMac
        ? 'Hold Cmd, Shift, or Option with a key.'
        : 'Hold Ctrl, Shift, or Alt with a key.';
      shortcutMsg.className = 'msg-line err';
      return;
    }

    const res = await window.scrollsy.saveSettings({ shortcut: acc });
    stopRecording();
    if (res && res.ok) {
      updateShortcutUI(res.shortcutLabel);
      shortcutMsg.textContent = 'Shortcut saved!';
      shortcutMsg.className = 'msg-line ok';
    } else {
      shortcutMsg.textContent = (res && res.error) || 'Could not save shortcut.';
      shortcutMsg.className = 'msg-line err';
    }
  });

  btnResetShortcut.addEventListener('click', async () => {
    stopRecording();
    const res = await window.scrollsy.resetShortcut();
    if (res && res.shortcutLabel) {
      updateShortcutUI(res.shortcutLabel);
      shortcutMsg.textContent = 'Back to default shortcut.';
      shortcutMsg.className = 'msg-line ok';
    }
  });

  toggleAutoStart.addEventListener('change', async () => {
    await window.scrollsy.saveSettings({ startAtLogin: toggleAutoStart.checked });
  });

  // Mac permission controls
  document.getElementById('btnOpenMacSys').addEventListener('click', () => {
    window.scrollsy.openMacScreenSettings();
  });

  document.getElementById('btnCheckMacPerm').addEventListener('click', async () => {
    const status = await window.scrollsy.checkMacPermission();
    updateMacStatusUI(status);
    if (status === 'granted') {
      setTimeout(() => showView('home'), 600);
    }
  });

  document.getElementById('btnRelaunchMac').addEventListener('click', () => {
    window.scrollsy.relaunchApp();
  });

  // Main process events
  window.scrollsy.onPreviewReady((payload) => {
    previewImg.src = payload.dataUrl;
    const modeLabel = payload.mode === 'scrolling' ? 'Scrolling' : 'Normal';
    const partsLabel =
      payload.mode === 'scrolling' && payload.framesCount > 1
        ? ` · ${payload.framesCount} parts`
        : '';
    previewSize.textContent = `${modeLabel} · ${payload.width} × ${payload.height} px${partsLabel}`;
    const maxH = payload.maxHeight || 5000;
    const isScroll = payload.mode === 'scrolling';
    if (isScroll && payload.reachedLimit) {
      previewWarnBanner.hidden = false;
      previewWarnBanner.textContent = `Reached maximum scroll length (${maxH} px). Scrolling stopped automatically.`;
    } else if (isScroll && payload.hadNoOverlap) {
      previewWarnBanner.hidden = false;
      previewWarnBanner.textContent =
        (payload.framesCount || 1) <= 1
          ? 'Scroll slower! No overlap was found between scrolls, so only one screen was saved.'
          : 'Scroll slower! Some parts moved too fast and could not be joined.';
    } else {
      previewWarnBanner.hidden = true;
    }
    state.fitMode = true;
    previewStage.classList.add('fit-mode');
    previewStage.classList.remove('actual-mode');
    btnToggleZoom.textContent = 'Full Size';
    resetOcrPanel();
    showView('preview');
  });

  window.scrollsy.onOcrProgress((progress) => {
    if (!progress || !state.readingOcr) return;
    const pct = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
    const left = 100 - pct;
    const pctText = `${pct}% done · ${left}% left`;
    setOcrProgressBar(pct, true);

    if (progress.stage === 'loading') {
      setOcrStatus(`Starting offline text reader (${pctText})`, 'loading');
    } else if (progress.stage === 'loading-core') {
      setOcrStatus(`Loading offline text engine (${pctText})`, 'loading');
    } else if (progress.stage === 'init-core') {
      setOcrStatus(`Starting offline text engine (${pctText})`, 'loading');
    } else if (progress.stage === 'loading-lang') {
      setOcrStatus(`Preparing offline English dictionary (${pctText})`, 'loading');
    } else if (progress.stage === 'init-api') {
      setOcrStatus(`Preparing to read text (${pctText})`, 'loading');
    } else if (progress.stage === 'done') {
      setOcrProgressBar(100, true);
      setOcrStatus('Done — read offline on your computer', 'idle');
    } else if (progress.total && progress.total > 1) {
      setOcrStatus(
        `Reading part ${progress.current} of ${progress.total} (${pctText})`,
        'loading'
      );
    } else {
      setOcrStatus(`Reading text offline (${pctText})`, 'loading');
    }
  });

  window.scrollsy.onNavigateView((view) => {
    showView(view);
  });

  window.scrollsy.onShortcutUpdated((info) => {
    if (info && info.shortcutLabel) {
      updateShortcutUI(info.shortcutLabel);
    }
  });

  // Initial load
  window.scrollsy.getAppState().then((info) => {
    state.isMac = Boolean(info.isMac);
    toggleAutoStart.checked = Boolean(info.startAtLogin);
    updateShortcutUI(info.shortcutLabel);
    macSettingsRow.hidden = !state.isMac;
    trayHint.textContent = state.isMac
      ? 'Closing this window keeps Scrollsy ready in the top menu bar.'
      : 'Closing this window keeps Scrollsy ready in the bottom tray.';
    updateMacStatusUI(info.macPermission);
  });
})();
