(function () {
  'use strict';

  const bar = document.getElementById('bar');
  const statusTitle = document.getElementById('statusTitle');
  const statusSub = document.getElementById('statusSub');
  const btnDone = document.getElementById('btnDone');
  const btnCancel = document.getElementById('btnCancel');

  let actionSent = false;

  function triggerDone() {
    if (actionSent) return;
    actionSent = true;
    btnDone.disabled = true;
    btnCancel.disabled = true;
    bar.classList.remove('warn');
    statusTitle.textContent = 'Saving screenshot...';
    statusSub.textContent = 'Please wait';
    window.scrollsy.finishScrollCapture();
  }

  function triggerCancel() {
    if (actionSent) return;
    actionSent = true;
    btnDone.disabled = true;
    btnCancel.disabled = true;
    window.scrollsy.cancelScrollCapture();
  }

  window.scrollsy.onScrollStatus((res) => {
    if (!res || actionSent) return;
    const count = res.framesCount || 1;
    const heightText = res.totalHeight ? ` · ${res.totalHeight}px` : '';
    const partLabel = count === 1 ? '1 part' : `${count} parts`;

    if (res.status === 'warn_fast') {
      bar.classList.add('warn');
      statusTitle.textContent = 'Scroll slower!';
      statusSub.textContent = 'Scroll back slightly to keep all lines';
    } else if (res.status === 'scroll_up') {
      bar.classList.remove('warn');
      statusTitle.textContent = 'Keep scrolling down';
      statusSub.textContent = `${partLabel}${heightText}`;
    } else if (res.status === 'limit') {
      bar.classList.add('warn');
      statusTitle.textContent = 'Max length reached';
      statusSub.textContent = 'Click Done to finish';
    } else {
      bar.classList.remove('warn');
      statusTitle.textContent = 'Scroll slowly down';
      statusSub.textContent = `${partLabel}${heightText}`;
    }
  });

  btnDone.addEventListener('click', triggerDone);
  btnCancel.addEventListener('click', triggerCancel);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      triggerCancel();
    } else if (e.key === 'Enter') {
      triggerDone();
    }
  });
})();
