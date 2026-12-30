(function () {
  'use strict';

  const bar = document.getElementById('bar');
  const statusTitle = document.getElementById('statusTitle');
  const statusSub = document.getElementById('statusSub');

  window.scrollsy.onScrollStatus((res) => {
    if (!res) return;
    const count = res.framesCount || 1;
    const heightText = res.totalHeight ? ` · ${res.totalHeight}px` : '';
    const partLabel = count === 1 ? '1 part' : `${count} parts`;

    if (res.status === 'warn_fast') {
      bar.classList.add('warn');
      statusTitle.textContent = 'Too fast! Scroll slower';
      statusSub.textContent = 'Move back a little';
    } else if (res.status === 'scroll_up') {
      bar.classList.remove('warn');
      statusTitle.textContent = 'Keep scrolling down';
      statusSub.textContent = `${partLabel}${heightText}`;
    } else if (res.status === 'limit') {
      bar.classList.add('warn');
      statusTitle.textContent = 'Max length reached';
      statusSub.textContent = 'Click Done to save';
    } else {
      bar.classList.remove('warn');
      statusTitle.textContent = 'Scroll slowly down';
      statusSub.textContent = `${partLabel}${heightText}`;
    }
  });

  document.getElementById('btnDone').addEventListener('click', () => {
    window.scrollsy.finishScrollCapture();
  });

  document.getElementById('btnCancel').addEventListener('click', () => {
    window.scrollsy.cancelScrollCapture();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      window.scrollsy.cancelScrollCapture();
    } else if (e.key === 'Enter') {
      window.scrollsy.finishScrollCapture();
    }
  });
})();
