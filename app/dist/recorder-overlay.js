'use strict';
(() => {
  const canvas = document.getElementById('layer');
  const ctx = canvas.getContext('2d');
  const banner = document.getElementById('draw-banner');
  const q = new URLSearchParams(window.location.search);

  let region = {
    x: Number(q.get('rx')) || 0,
    y: Number(q.get('ry')) || 0,
    w: Number(q.get('rw')) || window.innerWidth,
    h: Number(q.get('rh')) || window.innerHeight,
  };
  const showBorder = q.get('border') !== '0';
  const showRing = q.get('ring') === '1';
  const ringColor = /^#[0-9a-fA-F]{3,8}$/.test(q.get('ringColor') || '') ? q.get('ringColor') : '#facc15';
  const ringRadius = Math.max(12, Math.min(48, Number(q.get('ringRadius')) || 22));

  let cursor = null;
  let drawMode = false;
  let tool = 'pen'; // pen | arrow | rect | highlight
  let color = '#ef4444';
  const strokes = [];
  let current = null;

  function resize() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
    render();
  }

  function drawArrow(c, x1, y1, x2, y2, w) {
    const head = Math.max(12, w * 4);
    const angle = Math.atan2(y2 - y1, x2 - x1);
    c.beginPath();
    c.moveTo(x1, y1);
    c.lineTo(x2, y2);
    c.stroke();
    c.beginPath();
    c.moveTo(x2, y2);
    c.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
    c.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
    c.closePath();
    c.fill();
  }

  function renderStroke(s) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (s.tool === 'highlight') {
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 18;
    } else {
      ctx.globalAlpha = 0.95;
      ctx.lineWidth = 4;
    }
    if (s.tool === 'pen' || s.tool === 'highlight') {
      if (s.pts.length < 2) { ctx.restore(); return; }
      ctx.beginPath();
      ctx.moveTo(s.pts[0].x, s.pts[0].y);
      for (let i = 1; i < s.pts.length; i++) ctx.lineTo(s.pts[i].x, s.pts[i].y);
      ctx.stroke();
    } else if (s.tool === 'arrow') {
      drawArrow(ctx, s.x1, s.y1, s.x2, s.y2, 4);
    } else if (s.tool === 'rect') {
      ctx.strokeRect(Math.min(s.x1, s.x2), Math.min(s.y1, s.y2), Math.abs(s.x2 - s.x1), Math.abs(s.y2 - s.y1));
    }
    ctx.restore();
  }

  function render() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // 录屏区域外侧 3px 红色虚线框（位于录屏区域外，不会被录进画面）
    if (showBorder && (region.w < canvas.width - 6 || region.h < canvas.height - 6)) {
      ctx.save();
      ctx.strokeStyle = drawMode ? '#facc15' : 'rgba(239, 68, 68, 0.92)';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(Math.max(1, region.x - 3), Math.max(1, region.y - 3), Math.min(canvas.width - 2, region.w + 6), Math.min(canvas.height - 2, region.h + 6));
      ctx.restore();
    }

    // 实时画笔标注
    for (const s of strokes) renderStroke(s);
    if (current) renderStroke(current);

    // 光标高亮光环
    if (showRing && cursor) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(cursor.x, cursor.y, ringRadius, 0, Math.PI * 2);
      ctx.fillStyle = ringColor;
      ctx.globalAlpha = 0.28;
      ctx.fill();
      ctx.globalAlpha = 0.78;
      ctx.lineWidth = 2;
      ctx.strokeStyle = ringColor;
      ctx.stroke();
      ctx.restore();
    }
  }

  canvas.addEventListener('mousedown', (e) => {
    if (!drawMode || e.button !== 0) return;
    if (tool === 'pen' || tool === 'highlight') {
      current = { tool, color, pts: [{ x: e.clientX, y: e.clientY }] };
    } else {
      current = { tool, color, x1: e.clientX, y1: e.clientY, x2: e.clientX, y2: e.clientY };
    }
    render();
  });

  window.addEventListener('mousemove', (e) => {
    if (!drawMode || !current) return;
    if (current.tool === 'pen' || current.tool === 'highlight') {
      current.pts.push({ x: e.clientX, y: e.clientY });
    } else {
      current.x2 = e.clientX;
      current.y2 = e.clientY;
    }
    render();
  });

  window.addEventListener('mouseup', () => {
    if (!current) return;
    strokes.push(current);
    current = null;
    render();
  });

  banner.addEventListener('mousedown', (e) => e.stopPropagation());
  banner.querySelectorAll('.tbtn[data-tool]').forEach((b) => {
    b.addEventListener('click', () => {
      tool = b.dataset.tool;
      banner.querySelectorAll('.tbtn[data-tool]').forEach(x => x.classList.toggle('active', x === b));
    });
  });
  banner.querySelectorAll('.swatch').forEach((sw) => {
    sw.addEventListener('click', () => {
      color = sw.dataset.color;
      banner.querySelectorAll('.swatch').forEach(x => x.classList.toggle('active', x === sw));
    });
  });
  document.getElementById('btn-undo').addEventListener('click', () => { strokes.pop(); render(); });
  document.getElementById('btn-clear').addEventListener('click', () => { strokes.length = 0; render(); });
  document.getElementById('btn-exit').addEventListener('click', () => {
    window.recorderUiAPI.sendAction({ action: 'draw-toggle' });
  });

  window.addEventListener('keydown', (e) => {
    if (!drawMode) return;
    if (e.key === 'Escape') window.recorderUiAPI.sendAction({ action: 'draw-toggle' });
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { strokes.pop(); render(); }
    else if (e.key.toLowerCase() === 'c') { strokes.length = 0; render(); }
  });

  window.recorderUiAPI.onCursor((pt) => {
    cursor = pt;
    render();
  });
  window.recorderUiAPI.onDrawMode(({ enabled }) => {
    drawMode = !!enabled;
    banner.style.display = drawMode ? 'flex' : 'none';
    document.body.style.cursor = drawMode ? 'crosshair' : 'default';
    render();
  });
  window.recorderUiAPI.onDrawCmd((cmd) => {
    if (cmd?.sub === 'clear') { strokes.length = 0; render(); }
    else if (cmd?.sub === 'undo') { strokes.pop(); render(); }
  });
  window.recorderUiAPI.onRegionUpdate((r) => {
    if (r && r.width && r.height) {
      region = { x: r.x, y: r.y, w: r.width, h: r.height };
      render();
    }
  });

  window.addEventListener('resize', resize);
  resize();
})();
