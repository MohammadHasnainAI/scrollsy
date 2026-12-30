(function () {
  'use strict';

  const bgImage = document.getElementById('bgImage');
  const dimOverlay = document.getElementById('dimOverlay');
  const selectionBox = document.getElementById('selectionBox');
  const sizeTag = document.getElementById('sizeTag');
  const hintBar = document.getElementById('hintBar');
  const choiceBar = document.getElementById('choiceBar');

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let rect = null;

  function resetSelection() {
    dragging = false;
    rect = null;
    selectionBox.style.display = 'none';
    sizeTag.style.display = 'none';
    choiceBar.style.display = 'none';
    dimOverlay.style.display = 'block';
    hintBar.style.display = 'flex';
  }

  function updateBox(x, y, width, height) {
    dimOverlay.style.display = 'none';
    selectionBox.style.display = 'block';
    selectionBox.style.left = `${x}px`;
    selectionBox.style.top = `${y}px`;
    selectionBox.style.width = `${width}px`;
    selectionBox.style.height = `${height}px`;

    sizeTag.style.display = 'block';
    sizeTag.textContent = `${Math.round(width)} × ${Math.round(height)}`;
    const tagY = y > 36 ? y - 32 : y + 8;
    sizeTag.style.left = `${Math.max(8, Math.min(window.innerWidth - 120, x))}px`;
    sizeTag.style.top = `${tagY}px`;
  }

  function showChoiceBar(r) {
    choiceBar.style.display = 'flex';
    const barW = choiceBar.offsetWidth || 470;
    const barH = choiceBar.offsetHeight || 76;

    let left = r.x + r.width / 2 - barW / 2;
    let top = r.y + r.height + 14;

    if (top + barH > window.innerHeight - 10) {
      top = r.y - barH - 14;
    }
    if (top < 10) {
      top = Math.max(10, Math.min(window.innerHeight - barH - 10, r.y + r.height / 2 - barH / 2));
    }

    left = Math.max(10, Math.min(window.innerWidth - barW - 10, left));
    choiceBar.style.left = `${Math.round(left)}px`;
    choiceBar.style.top = `${Math.round(top)}px`;
  }

  window.scrollsy.onOverlayInit((payload) => {
    if (payload && payload.dataUrl) {
      bgImage.src = payload.dataUrl;
    }
  });

  window.scrollsy.onOverlayReset(() => {
    resetSelection();
  });

  window.addEventListener('mousedown', (e) => {
    if (e.button === 2) {
      window.scrollsy.cancelCapture();
      return;
    }
    if (e.button !== 0) return;
    if (choiceBar.contains(e.target)) return;

    window.scrollsy.clearOtherSelections();
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    rect = null;
    choiceBar.style.display = 'none';
    hintBar.style.display = 'none';
    updateBox(startX, startY, 1, 1);
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const x = Math.min(startX, e.clientX);
    const y = Math.min(startY, e.clientY);
    const width = Math.abs(e.clientX - startX);
    const height = Math.abs(e.clientY - startY);
    updateBox(x, y, width, height);
  });

  window.addEventListener('mouseup', (e) => {
    if (!dragging) return;
    dragging = false;
    const x = Math.min(startX, e.clientX);
    const y = Math.min(startY, e.clientY);
    const width = Math.abs(e.clientX - startX);
    const height = Math.abs(e.clientY - startY);

    if (width < 20 || height < 20) {
      resetSelection();
      return;
    }

    const vw = Math.max(1, window.innerWidth);
    const vh = Math.max(1, window.innerHeight);
    rect = {
      x,
      y,
      width,
      height,
      rx: x / vw,
      ry: y / vh,
      rw: width / vw,
      rh: height / vh,
    };
    showChoiceBar(rect);
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      window.scrollsy.cancelCapture();
    }
  });

  window.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    window.scrollsy.cancelCapture();
  });

  document.getElementById('btnNormal').addEventListener('click', (e) => {
    e.stopPropagation();
    if (rect) {
      window.scrollsy.finishNormalCapture(rect);
    }
  });

  document.getElementById('btnScroll').addEventListener('click', (e) => {
    e.stopPropagation();
    if (rect) {
      window.scrollsy.startScrollCapture(rect);
    }
  });

  document.getElementById('btnCancel').addEventListener('click', (e) => {
    e.stopPropagation();
    window.scrollsy.cancelCapture();
  });
})();
