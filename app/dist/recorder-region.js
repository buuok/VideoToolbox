'use strict';
(() => {
  const canvas = document.getElementById('mask');
  const ctx = canvas.getContext('2d');
  const confirmBar = document.getElementById('confirm-bar');
  const dimLabel = document.getElementById('dim-label');
  const hint = document.getElementById('hint');
  const params = new URLSearchParams(window.location.search);
  const scaleFactor = parseFloat(params.get('sf') || '1') || 1;

  let W = window.innerWidth;
  let H = window.innerHeight;
  let rect = null; // { x, y, w, h }
  let dragging = false;
  let moving = false;
  let startX = 0;
  let startY = 0;
  let moveOffsetX = 0;
  let moveOffsetY = 0;

  function resize() {
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = W;
    canvas.height = H;
    draw();
  }

  function clampRect(r) {
    if (!r) return null;
    const w = Math.max(64, Math.min(W, Math.round(r.w)));
    const h = Math.max(64, Math.min(H, Math.round(r.h)));
    const x = Math.max(0, Math.min(W - w, Math.round(r.x)));
    const y = Math.max(0, Math.min(H - h, Math.round(r.y)));
    return { x, y, w, h };
  }

  function updateConfirmBar() {
    if (!rect || rect.w < 64 || rect.h < 64) {
      confirmBar.style.display = 'none';
      return;
    }
    const physW = Math.round(rect.w * scaleFactor);
    const physH = Math.round(rect.h * scaleFactor);
    dimLabel.textContent = scaleFactor > 1.01
      ? `${rect.w}×${rect.h} (实际 ${physW}×${physH})`
      : `${rect.w} × ${rect.h} px`;
    confirmBar.style.display = 'flex';
    const bw = confirmBar.offsetWidth || 260;
    const bh = confirmBar.offsetHeight || 38;
    const left = Math.max(12, Math.min(W - bw - 12, rect.x + rect.w - bw));
    const top = rect.y + rect.h + bh + 16 < H ? rect.y + rect.h + 10 : Math.max(64, rect.y - bh - 10);
    confirmBar.style.left = `${left}px`;
    confirmBar.style.top = `${top}px`;
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(2, 6, 23, 0.52)';
    ctx.fillRect(0, 0, W, H);

    if (rect && rect.w > 2 && rect.h > 2) {
      ctx.clearRect(rect.x, rect.y, rect.w, rect.h);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.setLineDash([7, 5]);
      ctx.strokeRect(rect.x + 1, rect.y + 1, rect.w - 2, rect.h - 2);
      ctx.setLineDash([]);

      // 四角定位点
      ctx.fillStyle = '#38bdf8';
      const cs = 8;
      for (const [cx, cy] of [
        [rect.x, rect.y], [rect.x + rect.w - cs, rect.y],
        [rect.x, rect.y + rect.h - cs], [rect.x + rect.w - cs, rect.y + rect.h - cs],
      ]) {
        ctx.fillRect(cx, cy, cs, cs);
      }
    }
    updateConfirmBar();
  }

  function submit() {
    if (!rect || rect.w < 64 || rect.h < 64) return;
    const c = clampRect(rect);
    window.recorderUiAPI.sendRegionResult({ x: c.x, y: c.y, width: c.w, height: c.h });
  }

  function cancel() {
    window.recorderUiAPI.sendRegionResult({ canceled: true });
  }

  function isInside(px, py, r) {
    return r && px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h;
  }

  canvas.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (rect && isInside(e.clientX, e.clientY, rect)) {
      moving = true;
      moveOffsetX = e.clientX - rect.x;
      moveOffsetY = e.clientY - rect.y;
      return;
    }
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    rect = { x: startX, y: startY, w: 0, h: 0 };
    draw();
  });

  window.addEventListener('mousemove', (e) => {
    if (moving && rect) {
      rect = clampRect({ x: e.clientX - moveOffsetX, y: e.clientY - moveOffsetY, w: rect.w, h: rect.h });
      draw();
      return;
    }
    if (!dragging) return;
    const x = Math.min(startX, e.clientX);
    const y = Math.min(startY, e.clientY);
    const w = Math.abs(e.clientX - startX);
    const h = Math.abs(e.clientY - startY);
    rect = { x, y, w, h };
    draw();
  });

  window.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      if (rect && (rect.w < 64 || rect.h < 64)) rect = null;
      else if (rect) rect = clampRect(rect);
      draw();
    }
    moving = false;
  });

  canvas.addEventListener('dblclick', () => {
    if (rect && rect.w >= 64 && rect.h >= 64) submit();
  });

  document.querySelectorAll('.preset-btn[data-w]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const pw = Math.min(W, Math.round(Number(btn.dataset.w) / scaleFactor));
      const ph = Math.min(H, Math.round(Number(btn.dataset.h) / scaleFactor));
      rect = clampRect({ x: (W - pw) / 2, y: (H - ph) / 2, w: pw, h: ph });
      draw();
    });
  });

  document.getElementById('btn-ok').addEventListener('click', (e) => { e.stopPropagation(); submit(); });
  document.getElementById('btn-cancel').addEventListener('click', (e) => { e.stopPropagation(); cancel(); });
  document.getElementById('btn-cancel-top').addEventListener('click', (e) => { e.stopPropagation(); cancel(); });
  hint.addEventListener('mousedown', (e) => e.stopPropagation());
  confirmBar.addEventListener('mousedown', (e) => e.stopPropagation());

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') cancel();
    else if (e.key === 'Enter' && rect && rect.w >= 64 && rect.h >= 64) submit();
  });

  window.addEventListener('resize', resize);
  resize();
})();
