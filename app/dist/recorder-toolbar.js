'use strict';
(() => {
  const q = new URLSearchParams(window.location.search);
  const audioOnly = q.get('audioOnly') === '1';
  const dot = document.getElementById('dot');
  const timer = document.getElementById('timer');
  const btnPause = document.getElementById('btn-pause');
  const btnZoom = document.getElementById('btn-zoom');
  const btnDraw = document.getElementById('btn-draw');
  const btnStop = document.getElementById('btn-stop');

  if (audioOnly) {
    btnZoom.style.display = 'none';
    btnDraw.style.display = 'none';
    btnStop.textContent = '■ 停止并保存';
  }

  function fmt(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }

  btnPause.addEventListener('click', () => window.recorderUiAPI.sendAction({ action: 'pause-toggle' }));
  btnZoom.addEventListener('click', () => window.recorderUiAPI.sendAction({ action: 'zoom-toggle' }));
  btnDraw.addEventListener('click', () => window.recorderUiAPI.sendAction({ action: 'draw-toggle' }));
  btnStop.addEventListener('click', () => window.recorderUiAPI.sendAction({ action: 'stop' }));

  window.recorderUiAPI.onState((st) => {
    timer.textContent = fmt(st.elapsedMs);
    dot.classList.toggle('paused', !!st.paused);
    btnPause.textContent = st.paused ? '▶ 继续' : '⏸ 暂停';
    btnZoom.classList.toggle('active', !!st.zoomActive);
    btnDraw.classList.toggle('draw-on', !!st.drawMode);
  });
})();
