(function () {
  'use strict';

  const bar = document.getElementById('bar');
  const statusTitle = document.getElementById('statusTitle');
  const statusSub = document.getElementById('statusSub');
  const limitFill = document.getElementById('limitFill');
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
    const maxH = res.maxHeight || 5000;
    const totalH = res.totalHeight || 0;
    const pct = Math.max(0, Math.min(100, Math.round((totalH / maxH) * 100)));
    const partLabel = count === 1 ? '1 part' : `${count} parts`;
    const meterText = `${partLabel} · ${totalH} / ${maxH} px`;

    if (limitFill) {
      limitFill.style.width = `${pct}%`;
    }

    if (res.status === 'limit') {
      actionSent = true;
      btnDone.disabled = true;
      btnCancel.disabled = true;
      bar.classList.remove('warn');
      bar.classList.add('limit');
      statusTitle.textContent = `Max limit reached (${maxH} px)`;
      statusSub.textContent = 'Stopping and saving automatically...';
    } else if (res.status === 'warn_fast') {
      bar.classList.add('warn');
      statusTitle.textContent = 'Scroll slower!';
      statusSub.textContent = meterText;
    } else if (res.status === 'scroll_up') {
      bar.classList.remove('warn');
      statusTitle.textContent = 'Keep scrolling down';
      statusSub.textContent = meterText;
    } else {
      bar.classList.remove('warn');
      statusTitle.textContent = 'Scroll slowly down';
      statusSub.textContent = meterText;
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
