'use strict';
/**
 * 视频工具箱 · 录屏快编工作室前端控制器
 * - 屏幕录制：全屏/多屏、指定窗口、自定义框选、固定尺寸（支持跟随鼠标）、仅录音频；
 *   Electron 33 WASAPI 免驱动系统内录 + 麦克风混录 + 摄像头画中画 + 光标高亮光环 +
 *   F5 实时局部放大 + F6 实时屏幕画笔 + 异常中断一键恢复
 * - 录后快编：首尾拖拽裁剪 + 多段删废片、隐私模糊/马赛克打码、所见即所得画面标注与自动步骤编号、
 *   后期局部平滑缩放、片头/片尾标题页、高清 MP4 / 省流压缩 MP4 / 两遍调色板高清 GIF / 纯音频导出
 */
(() => {
  const B = window._vkdBridge;
  if (!B) return;

  const $ = (id) => document.getElementById(id);
  const api = B.api;
  const toast = B.toast;
  const escapeHtml = B.escapeHtml;
  const formatBytes = B.formatBytes;

  // ==================== 共享工具 ====================
  function fmtClock(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = s - m * 60;
    return `${String(m).padStart(2, '0')}:${r < 10 ? '0' : ''}${r.toFixed(1)}`;
  }
  function fmtHMS(ms) {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const p = n => String(n).padStart(2, '0');
    return h > 0 ? `${p(h)}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
  }
  function clamp(v, lo, hi) {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : lo;
  }
  function uid(prefix = 'it') {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  // ==================== 子视图切换 ====================
  const recState = {
    view: 'record', // 'record' | 'editor'
    mode: 'fullscreen', // 'fullscreen' | 'window' | 'region' | 'fixed' | 'audio'
    sources: { displays: [], screens: [], windows: [] },
    selectedWindowId: '',
    pickedRegion: null,
    outputDir: '',
    recoverable: [],
    // 录制运行态
    recording: false,
    paused: false,
    sessionId: '',
    startedAt: 0,
    pausedAccumMs: 0,
    pauseStartMs: 0,
    writtenBytes: 0,
    mediaRecorder: null,
    activeStreams: [],
    hiddenDomNodes: [],
    audioCtx: null,
    compTimer: null,
    clockTimer: null,
    autoStopTimer: null,
    chunkQueue: Promise.resolve(),
    cursor: { x: 0, y: 0, displayWidth: 1920, displayHeight: 1080 },
    zoomActive: false,
    zoomLevel: 1,
    followPos: null,
  };

  function switchSubView(view) {
    recState.view = view === 'editor' ? 'editor' : 'record';
    $('rec-sub-record').style.display = recState.view === 'record' ? '' : 'none';
    $('rec-sub-editor').style.display = recState.view === 'editor' ? '' : 'none';
    $('rec-tab-record').classList.toggle('active', recState.view === 'record');
    $('rec-tab-editor').classList.toggle('active', recState.view === 'editor');
    if (recState.view === 'editor') {
      requestAnimationFrame(() => syncEditorCanvasSize());
    }
  }

  // ==================== 一、屏幕录制控制台 ====================
  async function loadSources(opts = {}) {
    const includeWindows = !!(opts && opts.includeWindows);
    if (includeWindows) {
      const grid = $('rec-window-grid');
      if (grid && !recState.sources.windows?.length) {
        grid.innerHTML = '<div class="vkd-muted">正在扫描已打开的窗口…</div>';
      }
    }
    try {
      const data = await api('video/recorder-sources', { includeWindows });
      const prevWins = recState.sources.windows || [];
      recState.sources = {
        displays: Array.isArray(data?.displays) ? data.displays : [],
        screens: Array.isArray(data?.screens) ? data.screens : [],
        windows: includeWindows ? (Array.isArray(data?.windows) ? data.windows : []) : prevWins,
      };
      const sel = $('rec-display-select');
      const prev = sel.value;
      sel.innerHTML = '';
      for (const d of recState.sources.displays) {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = d.label;
        sel.appendChild(opt);
      }
      if (prev && recState.sources.displays.some(d => d.id === prev)) sel.value = prev;
      if (includeWindows || recState.mode === 'window') renderWindowGrid();
    } catch (err) {
      toast('枚举录屏源失败：' + err.message, 'error');
    }
  }

  function renderWindowGrid() {
    const grid = $('rec-window-grid');
    if (!grid) return;
    const wins = recState.sources.windows || [];
    if (!wins.length) {
      grid.innerHTML = '<div class="vkd-muted">暂未检测到可录制的独立窗口，请先打开目标软件再点击「刷新窗口」。</div>';
      return;
    }
    if (!recState.selectedWindowId || !wins.some(w => w.id === recState.selectedWindowId)) {
      recState.selectedWindowId = wins[0].id;
    }
    grid.innerHTML = wins.map(w => `
      <div class="vkd-rec-win-item ${w.id === recState.selectedWindowId ? 'active' : ''}" data-win-id="${escapeHtml(w.id)}">
        ${w.thumbnail ? `<img src="${w.thumbnail}" alt="">` : '<div style="height:74px;background:#0f172a;border-radius:5px;"></div>'}
        <div class="vkd-rec-win-name" title="${escapeHtml(w.name)}">${escapeHtml(w.name)}</div>
      </div>
    `).join('');
    grid.querySelectorAll('.vkd-rec-win-item').forEach(el => {
      el.addEventListener('click', () => {
        recState.selectedWindowId = el.dataset.winId;
        grid.querySelectorAll('.vkd-rec-win-item').forEach(x => x.classList.toggle('active', x === el));
      });
    });
  }

  async function loadMediaDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const mics = devices.filter(d => d.kind === 'audioinput');
      const cams = devices.filter(d => d.kind === 'videoinput');
      const micSel = $('rec-mic-device');
      const camSel = $('rec-webcam-device');
      micSel.innerHTML = '<option value="">默认麦克风</option>' + mics.map((m, i) =>
        `<option value="${escapeHtml(m.deviceId)}">${escapeHtml(m.label || `麦克风 ${i + 1}`)}</option>`
      ).join('');
      camSel.innerHTML = '<option value="">默认摄像头</option>' + cams.map((c, i) =>
        `<option value="${escapeHtml(c.deviceId)}">${escapeHtml(c.label || `摄像头 ${i + 1}`)}</option>`
      ).join('');
    } catch { }
  }

  async function loadRecoverableAndHistory() {
    try {
      const [recov, hist] = await Promise.all([
        api('video/recorder-recoverable', {}),
        api('video/recorder-history', {}),
      ]);
      recState.recoverable = Array.isArray(recov?.sessions) ? recov.sessions : [];
      const banner = $('rec-recover-banner');
      if (recState.recoverable.length) {
        const top = recState.recoverable[0];
        $('rec-recover-text').textContent = `检测到 ${recState.recoverable.length} 条意外中断的录屏缓存（最新：${top.modeLabel} · ${formatBytes(top.sizeBytes)}），可一键修复封装为 MP4`;
        banner.style.display = 'flex';
      } else {
        banner.style.display = 'none';
      }
      renderHistoryList(Array.isArray(hist?.items) ? hist.items : []);
    } catch { }
  }

  function renderHistoryList(items) {
    const box = $('rec-history-list');
    if (!box) return;
    if (!items.length) {
      box.innerHTML = '<div class="vkd-muted">暂无录屏记录，录完的视频会自动出现在这里并直接打开快编。</div>';
      return;
    }
    box.innerHTML = items.map((it, idx) => `
      <div class="vkd-rec-hist-row">
        <div class="vkd-rec-hist-meta">
          <div class="vkd-rec-hist-name" title="${escapeHtml(it.filepath)}">${it.audioOnly ? '🎵' : '🎬'} ${escapeHtml(it.filename)}</div>
          <div class="vkd-muted">${it.duration ? fmtClock(it.duration) + ' · ' : ''}${it.width && it.height ? `${it.width}×${it.height} · ` : ''}${formatBytes(it.filesize || 0)}</div>
        </div>
        <div class="vkd-setting-row" style="gap:6px;flex-shrink:0;">
          ${it.audioOnly ? '' : `<button class="vkd-btn vkd-btn-primary vkd-btn-xs" data-hist-edit="${idx}">✂️ 快编</button>`}
          <button class="vkd-btn vkd-btn-secondary vkd-btn-xs" data-hist-play="${idx}">▶ 播放</button>
          <button class="vkd-btn vkd-btn-secondary vkd-btn-xs" data-hist-reveal="${idx}">📂 定位</button>
          ${it.audioOnly ? '' : `<button class="vkd-btn vkd-btn-ghost vkd-btn-xs" data-hist-cmp="${idx}">🗜 压缩</button>`}
        </div>
      </div>
    `).join('');
    box.querySelectorAll('[data-hist-edit]').forEach(b => b.addEventListener('click', () => openQuickEditor(items[Number(b.dataset.histEdit)].filepath)));
    box.querySelectorAll('[data-hist-play]').forEach(b => b.addEventListener('click', () => window.electronAPI?.openPath?.(items[Number(b.dataset.histPlay)].filepath)));
    box.querySelectorAll('[data-hist-reveal]').forEach(b => b.addEventListener('click', () => window.electronAPI?.showItemInFolder?.(items[Number(b.dataset.histReveal)].filepath)));
    box.querySelectorAll('[data-hist-cmp]').forEach(b => b.addEventListener('click', () => {
      const fp = items[Number(b.dataset.histCmp)].filepath;
      B.switchMainPanel('compress');
      B.enqueueCompressFiles?.([fp]);
    }));
  }

  function updateModeUI(mode) {
    recState.mode = mode;
    document.querySelectorAll('#rec-mode-group .vkd-rec-mode-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.recMode === mode);
    });
    $('rec-opt-fullscreen').style.display = mode === 'fullscreen' ? '' : 'none';
    $('rec-opt-window').style.display = mode === 'window' ? '' : 'none';
    $('rec-opt-region').style.display = mode === 'region' ? '' : 'none';
    $('rec-opt-fixed').style.display = mode === 'fixed' ? '' : 'none';
    $('rec-opt-audio').style.display = mode === 'audio' ? '' : 'none';
    const isAudio = mode === 'audio';
    $('rec-video-effects-row').style.display = isAudio ? 'none' : '';
    $('rec-demo-effects-row').style.display = isAudio ? 'none' : '';
    if (mode === 'window') loadSources({ includeWindows: true });
  }

  function getSelectedDisplay() {
    const id = $('rec-display-select')?.value;
    return (recState.sources.displays || []).find(d => d.id === id)
      || (recState.sources.displays || [])[0]
      || { id: '', bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 };
  }

  function findScreenSourceForDisplay(display) {
    const screens = recState.sources.screens || [];
    return screens.find(s => display.id && s.displayId === String(display.id)) || screens[0] || null;
  }

  function stopAllMediaHandles() {
    if (recState.compTimer) { clearInterval(recState.compTimer); recState.compTimer = null; }
    if (recState.clockTimer) { clearInterval(recState.clockTimer); recState.clockTimer = null; }
    if (recState.autoStopTimer) { clearTimeout(recState.autoStopTimer); recState.autoStopTimer = null; }
    for (const s of recState.activeStreams) {
      try { s.getTracks().forEach(t => t.stop()); } catch { }
    }
    recState.activeStreams = [];
    for (const node of recState.hiddenDomNodes) {
      try { node.srcObject = null; node.remove(); } catch { }
    }
    recState.hiddenDomNodes = [];
    if (recState.audioCtx) {
      try { recState.audioCtx.close(); } catch { }
      recState.audioCtx = null;
    }
  }

  /** 启动隐藏媒体流播放并最多等待 timeoutMs 首帧就绪，防止目标窗口最小化/UAC/虚拟摄像头无帧时无限挂起 */
  async function waitForVideoFirstFrame(videoEl, timeoutMs = 1200) {
    try {
      const p = videoEl.play();
      if (p && typeof p.catch === 'function') p.catch(() => { });
    } catch { }
    if (videoEl.videoWidth > 0 && videoEl.readyState >= 2) return;
    await new Promise((resolve) => {
      let doneFlag = false;
      const done = () => {
        if (doneFlag) return;
        doneFlag = true;
        videoEl.removeEventListener('loadeddata', done);
        videoEl.removeEventListener('loadedmetadata', done);
        resolve();
      };
      videoEl.addEventListener('loadeddata', done, { once: true });
      videoEl.addEventListener('loadedmetadata', done, { once: true });
      setTimeout(done, timeoutMs);
    });
  }

  function setRecordingControlsVisible(active) {
    $('rec-idle-controls').style.display = active ? 'none' : 'flex';
    $('rec-active-controls').style.display = active ? 'flex' : 'none';
  }

  async function startRecording() {
    if (recState.recording) return;
    if (!recState.sources.displays.length) await loadSources();

    const mode = recState.mode;
    const isAudioOnly = mode === 'audio';
    const captureSysAudio = $('rec-sys-audio').checked;
    const captureMic = $('rec-mic-audio').checked;
    if (isAudioOnly && !captureSysAudio && !captureMic) {
      toast('仅录音频模式下请至少勾选「系统声音」或「麦克风」', 'warning');
      return;
    }

    const display = getSelectedDisplay();
    let captureRegion = null;
    let sourceId = '';

    if (mode === 'window') {
      if (!recState.selectedWindowId) {
        toast('请先在左侧点击选择一个要录制的窗口', 'warning');
        return;
      }
      sourceId = recState.selectedWindowId;
    } else if (mode === 'region') {
      if (!recState.pickedRegion) {
        const picked = await api('video/recorder-pick-region', { displayId: display.id });
        if (!picked) return;
        recState.pickedRegion = picked;
        $('rec-region-summary').textContent = `已选区域：(${picked.x}, ${picked.y}) · ${picked.width} × ${picked.height}`;
      }
      captureRegion = { ...recState.pickedRegion };
      const scr = findScreenSourceForDisplay({ id: captureRegion.displayId || display.id });
      sourceId = scr?.id || '';
    } else if (mode === 'fixed') {
      const [fw, fh] = ($('rec-fixed-preset').value || '1280x720').split('x').map(Number);
      const rw = Math.min(display.bounds.width, Math.round(fw / (display.scaleFactor || 1)));
      const rh = Math.min(display.bounds.height, Math.round(fh / (display.scaleFactor || 1)));
      captureRegion = {
        x: Math.max(0, Math.round((display.bounds.width - rw) / 2)),
        y: Math.max(0, Math.round((display.bounds.height - rh) / 2)),
        width: rw,
        height: rh,
        displayId: display.id,
        displayWidth: display.bounds.width,
        displayHeight: display.bounds.height,
        followMouse: $('rec-follow-mouse').checked,
      };
      const scr = findScreenSourceForDisplay(display);
      sourceId = scr?.id || '';
    } else if (mode === 'fullscreen') {
      const scr = findScreenSourceForDisplay(display);
      sourceId = scr?.id || '';
      if ($('rec-exclude-taskbar').checked && display.workArea) {
        captureRegion = {
          x: Math.max(0, display.workArea.x - display.bounds.x),
          y: Math.max(0, display.workArea.y - display.bounds.y),
          width: display.workArea.width,
          height: display.workArea.height,
          displayId: display.id,
          displayWidth: display.bounds.width,
          displayHeight: display.bounds.height,
        };
      }
    } else if (mode === 'audio') {
      const scr = findScreenSourceForDisplay(display);
      sourceId = scr?.id || '';
    }

    // 倒计时
    const countdown = parseInt($('rec-countdown').value, 10) || 0;
    const startBtn = $('rec-btn-start');
    startBtn.disabled = true;
    try {
      for (let c = countdown; c > 0; c--) {
        $('rec-ready-status').textContent = `准备开始录制… ${c}`;
        await new Promise(r => setTimeout(r, 1000));
      }

      const fps = parseInt($('rec-fps').value, 10) || 30;
      const quality = $('rec-quality').value || 'balanced';
      const audioFormat = $('rec-audio-only-fmt').value || 'mp3';
      const enableWebcam = !isAudioOnly && $('rec-webcam-enable').checked;

      // 1) 获取桌面/系统音频流（若电脑未插扬声器导致系统内录失败，自动无感降级为仅画面继续录制）
      const targetDisplayId = String(captureRegion?.displayId || display.id || '');
      let displayStream = null;
      if (!isAudioOnly || captureSysAudio) {
        try {
          await api('video/recorder-arm', { sourceId, displayId: targetDisplayId, captureSystemAudio: captureSysAudio });
          displayStream = await navigator.mediaDevices.getDisplayMedia({
            video: { frameRate: { ideal: fps, max: 60 } },
            audio: captureSysAudio,
          });
        } catch (sysErr) {
          if (captureSysAudio && !isAudioOnly) {
            await api('video/recorder-arm', { sourceId, displayId: targetDisplayId, captureSystemAudio: false });
            displayStream = await navigator.mediaDevices.getDisplayMedia({
              video: { frameRate: { ideal: fps, max: 60 } },
              audio: false,
            });
            toast('未检测到可用的系统扬声器内录，已自动切换为无系统音继续录制', 'warning');
          } else {
            throw sysErr;
          }
        }
        recState.activeStreams.push(displayStream);
      }

      // 2) 获取麦克风流
      let micStream = null;
      if (captureMic) {
        const micId = $('rec-mic-device').value;
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: micId ? { deviceId: { exact: micId } } : true,
            video: false,
          });
          recState.activeStreams.push(micStream);
        } catch (err) {
          toast('麦克风打开失败，已跳过麦克风继续录制：' + err.message, 'warning');
        }
      }

      // 3) 获取摄像头流（画中画）
      let webcamStream = null;
      let webcamVideo = null;
      if (enableWebcam) {
        const camId = $('rec-webcam-device').value;
        try {
          webcamStream = await navigator.mediaDevices.getUserMedia({
            video: camId ? { deviceId: { exact: camId }, width: { ideal: 640 }, height: { ideal: 360 } } : { width: { ideal: 640 }, height: { ideal: 360 } },
            audio: false,
          });
          recState.activeStreams.push(webcamStream);
          webcamVideo = document.createElement('video');
          webcamVideo.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.01;pointer-events:none;';
          document.body.appendChild(webcamVideo);
          recState.hiddenDomNodes.push(webcamVideo);
          webcamVideo.srcObject = webcamStream;
          webcamVideo.muted = true;
          await waitForVideoFirstFrame(webcamVideo, 1200);
        } catch (err) {
          toast('摄像头打开失败，已跳过画中画继续录制：' + err.message, 'warning');
        }
      }

      // 4) 混音（系统音频 + 麦克风）
      const mixedAudioTracks = [];
      const sysAudioTracks = displayStream ? displayStream.getAudioTracks() : [];
      const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
      if (sysAudioTracks.length && micAudioTracks.length) {
        const ctx = new AudioContext();
        recState.audioCtx = ctx;
        if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { } }
        const dest = ctx.createMediaStreamDestination();
        ctx.createMediaStreamSource(new MediaStream(sysAudioTracks)).connect(dest);
        ctx.createMediaStreamSource(new MediaStream(micAudioTracks)).connect(dest);
        mixedAudioTracks.push(...dest.stream.getAudioTracks());
      } else if (sysAudioTracks.length) {
        mixedAudioTracks.push(sysAudioTracks[0]);
      } else if (micAudioTracks.length) {
        mixedAudioTracks.push(micAudioTracks[0]);
      }

      // 5) 视频合成管线（支持区域裁剪、跟随鼠标、F5 实时平滑缩放、摄像头画中画）
      let finalStream = null;
      let renderFirstFrame = null;
      if (isAudioOnly) {
        if (!mixedAudioTracks.length) throw new Error('未获取到有效音频轨道');
        finalStream = new MediaStream(mixedAudioTracks);
      } else {
        const srcVideo = document.createElement('video');
        srcVideo.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.01;pointer-events:none;';
        document.body.appendChild(srcVideo);
        recState.hiddenDomNodes.push(srcVideo);
        srcVideo.srcObject = new MediaStream(displayStream.getVideoTracks());
        srcVideo.muted = true;
        await waitForVideoFirstFrame(srcVideo, 1200);

        const fallbackPhysW = display.physicalWidth || Math.round((display.bounds?.width || 1920) * (display.scaleFactor || 1));
        const fallbackPhysH = display.physicalHeight || Math.round((display.bounds?.height || 1080) * (display.scaleFactor || 1));
        const initSrcW = srcVideo.videoWidth || fallbackPhysW;
        const initSrcH = srcVideo.videoHeight || fallbackPhysH;
        const isWindowMode = mode === 'window';
        const dW = captureRegion?.displayWidth || display.bounds?.width || initSrcW;
        const dH = captureRegion?.displayHeight || display.bounds?.height || initSrcH;
        const initScaleX = initSrcW / dW;
        const initScaleY = initSrcH / dH;

        let outW = captureRegion ? Math.round(captureRegion.width * initScaleX) : initSrcW;
        let outH = captureRegion ? Math.round(captureRegion.height * initScaleY) : initSrcH;
        outW = Math.max(64, outW - (outW % 2));
        outH = Math.max(64, outH - (outH % 2));

        const compCanvas = document.createElement('canvas');
        compCanvas.width = outW;
        compCanvas.height = outH;
        const compCtx = compCanvas.getContext('2d', { alpha: false });
        const camPos = $('rec-webcam-pos').value || 'br';
        const camShape = $('rec-webcam-shape').value || 'round';
        const showRing = !isAudioOnly && $('rec-cursor-ring').checked;
        const ringColor = $('rec-ring-color').value || '#facc15';

        recState.zoomActive = false;
        recState.zoomLevel = 1;
        recState.followPos = captureRegion ? { x: captureRegion.x, y: captureRegion.y } : { x: 0, y: 0 };
        let lastOverlayPush = 0;

        const renderFrame = () => {
          if (!recState.recording || recState.paused) return;
          const hasLiveFrame = srcVideo.readyState >= 2 && srcVideo.videoWidth > 0 && srcVideo.videoHeight > 0;
          const curSrcW = hasLiveFrame ? srcVideo.videoWidth : initSrcW;
          const curSrcH = hasLiveFrame ? srcVideo.videoHeight : initSrcH;

          if (!hasLiveFrame) {
            compCtx.fillStyle = '#0f172a';
            compCtx.fillRect(0, 0, outW, outH);
          } else if (isWindowMode) {
            // 指定窗口模式：中途调整目标窗口大小时自动保持纵横比居中适配，不变形不裁边
            compCtx.fillStyle = '#0b1120';
            compCtx.fillRect(0, 0, outW, outH);
            const targetZoom = recState.zoomActive ? 2.0 : 1.0;
            recState.zoomLevel += (targetZoom - recState.zoomLevel) * 0.18;
            if (Math.abs(targetZoom - recState.zoomLevel) < 0.005) recState.zoomLevel = targetZoom;

            let sx = 0, sy = 0, sw = curSrcW, sh = curSrcH;
            if (recState.zoomLevel > 1.01) {
              sw = curSrcW / recState.zoomLevel;
              sh = curSrcH / recState.zoomLevel;
              sx = (curSrcW - sw) / 2;
              sy = (curSrcH - sh) / 2;
            }
            const fit = Math.min(outW / sw, outH / sh);
            const dw = Math.round(sw * fit);
            const dh = Math.round(sh * fit);
            const dx = Math.round((outW - dw) / 2);
            const dy = Math.round((outH - dh) / 2);
            compCtx.drawImage(srcVideo, sx, sy, sw, sh, dx, dy, dw, dh);
          } else {
            const scaleX = curSrcW / dW;
            const scaleY = curSrcH / dH;
            // 1) 计算裁剪框（逻辑屏幕坐标）
            let rx = captureRegion ? captureRegion.x : 0;
            let ry = captureRegion ? captureRegion.y : 0;
            const rw = captureRegion ? captureRegion.width : dW;
            const rh = captureRegion ? captureRegion.height : dH;

            if (captureRegion?.followMouse) {
              const targetX = clamp(recState.cursor.x - rw / 2, 0, Math.max(0, dW - rw));
              const targetY = clamp(recState.cursor.y - rh / 2, 0, Math.max(0, dH - rh));
              recState.followPos.x += (targetX - recState.followPos.x) * 0.16;
              recState.followPos.y += (targetY - recState.followPos.y) * 0.16;
              rx = recState.followPos.x;
              ry = recState.followPos.y;
              const now = Date.now();
              if (now - lastOverlayPush > 45) {
                lastOverlayPush = now;
                window.electronAPI?.recorderUpdateOverlayRegion?.({ x: Math.round(rx), y: Math.round(ry), width: rw, height: rh });
              }
            }

            // 2) F5 围绕鼠标平滑局部放大
            const targetZoom = recState.zoomActive ? 2.0 : 1.0;
            recState.zoomLevel += (targetZoom - recState.zoomLevel) * 0.18;
            if (Math.abs(targetZoom - recState.zoomLevel) < 0.005) recState.zoomLevel = targetZoom;

            let sx = rx * scaleX;
            let sy = ry * scaleY;
            let sw = rw * scaleX;
            let sh = rh * scaleY;

            if (recState.zoomLevel > 1.01) {
              const zw = sw / recState.zoomLevel;
              const zh = sh / recState.zoomLevel;
              const focusX = clamp((recState.cursor.x - rx) * scaleX, 0, sw);
              const focusY = clamp((recState.cursor.y - ry) * scaleY, 0, sh);
              sx += clamp(focusX - zw / 2, 0, Math.max(0, sw - zw));
              sy += clamp(focusY - zh / 2, 0, Math.max(0, sh - zh));
              sw = zw;
              sh = zh;
            }

            compCtx.drawImage(srcVideo, sx, sy, sw, sh, 0, 0, outW, outH);

            // 2.5) 画内合成光标高亮光环（不遮挡真实桌面视线，零透明窗 60Hz 重绘开销）
            if (showRing) {
              const curPhysX = recState.cursor.x * scaleX;
              const curPhysY = recState.cursor.y * scaleY;
              if (curPhysX >= sx && curPhysX <= sx + sw && curPhysY >= sy && curPhysY <= sy + sh) {
                const cx = ((curPhysX - sx) / sw) * outW;
                const cy = ((curPhysY - sy) / sh) * outH;
                const rad = Math.max(14, Math.round(22 * (outW / 1280)));
                compCtx.save();
                compCtx.beginPath();
                compCtx.arc(cx, cy, rad, 0, Math.PI * 2);
                compCtx.fillStyle = ringColor;
                compCtx.globalAlpha = 0.28;
                compCtx.fill();
                compCtx.globalAlpha = 0.82;
                compCtx.lineWidth = Math.max(2, Math.round(2.5 * (outW / 1280)));
                compCtx.strokeStyle = ringColor;
                compCtx.stroke();
                compCtx.restore();
              }
            }
          }

          // 3) 摄像头画中画叠加
          if (webcamVideo && webcamVideo.videoWidth > 0) {
            const pad = Math.round(Math.min(outW, outH) * 0.025);
            const pipW = Math.round(Math.min(outW * 0.22, 320));
            const pipH = camShape === 'circle' ? pipW : Math.round((pipW * webcamVideo.videoHeight) / webcamVideo.videoWidth);
            const px = (camPos === 'tr' || camPos === 'br') ? outW - pipW - pad : pad;
            const py = (camPos === 'bl' || camPos === 'br') ? outH - pipH - pad : pad;
            compCtx.save();
            compCtx.beginPath();
            if (camShape === 'circle') {
              compCtx.arc(px + pipW / 2, py + pipH / 2, pipW / 2, 0, Math.PI * 2);
            } else {
              const r = 14;
              compCtx.roundRect(px, py, pipW, pipH, r);
            }
            compCtx.clip();
            compCtx.drawImage(webcamVideo, px, py, pipW, pipH);
            compCtx.restore();
            compCtx.save();
            compCtx.strokeStyle = 'rgba(255,255,255,0.75)';
            compCtx.lineWidth = 3;
            compCtx.beginPath();
            if (camShape === 'circle') compCtx.arc(px + pipW / 2, py + pipH / 2, pipW / 2, 0, Math.PI * 2);
            else compCtx.roundRect(px, py, pipW, pipH, 14);
            compCtx.stroke();
            compCtx.restore();
          }
        };

        // 使用固定间隔定时器驱动合成画布（配合主进程 setBackgroundThrottling(false)，最小化也保持满帧）
        renderFirstFrame = () => {
          try {
            if (srcVideo.readyState >= 2 && srcVideo.videoWidth > 0) {
              compCtx.drawImage(srcVideo, 0, 0, srcVideo.videoWidth, srcVideo.videoHeight, 0, 0, outW, outH);
            } else {
              compCtx.fillStyle = '#0f172a';
              compCtx.fillRect(0, 0, outW, outH);
            }
          } catch { }
        };
        renderFirstFrame();
        const canvasStream = compCanvas.captureStream(fps);
        recState.activeStreams.push(canvasStream);
        finalStream = new MediaStream([...canvasStream.getVideoTracks(), ...mixedAudioTracks]);
        recState.compTimer = setInterval(renderFrame, Math.max(15, Math.round(1000 / fps)));
      }

      // 6) 创建主进程流式暂存会话
      const modeNames = { fullscreen: '全屏录屏', window: '窗口录屏', region: '区域录屏', fixed: '固定尺寸录屏', audio: '纯音频录制' };
      const started = await api('video/recorder-start', {
        audioOnly: isAudioOnly,
        audioFormat,
        fps,
        quality,
        outputDir: recState.outputDir,
        modeLabel: modeNames[mode] || '屏幕录制',
      });
      recState.sessionId = started.sessionId;
      recState.writtenBytes = 0;
      recState.chunkQueue = Promise.resolve();

      // 7) 启动 MediaRecorder 分片流式写入（按是否含音轨智能匹配编解码器，避免无声流报 opus 不兼容）
      const hasAudioTrack = finalStream.getAudioTracks().length > 0;
      const mimeCandidates = isAudioOnly
        ? ['audio/webm;codecs=opus', 'audio/webm']
        : (hasAudioTrack
          ? ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
          : ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']);
      const mimeType = mimeCandidates.find(m => MediaRecorder.isTypeSupported(m)) || '';
      const bitrate = quality === 'high' ? 8000000 : (quality === 'compact' ? 2200000 : 4500000);
      const mrOpts = {
        ...(mimeType ? { mimeType } : {}),
        ...(isAudioOnly
          ? { audioBitsPerSecond: 192000 }
          : { videoBitsPerSecond: bitrate, ...(hasAudioTrack ? { audioBitsPerSecond: 160000 } : {}) }),
      };
      const mr = new MediaRecorder(finalStream, mrOpts);
      recState.mediaRecorder = mr;

      mr.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size === 0 || !recState.sessionId) return;
        const sid = recState.sessionId;
        const blob = ev.data;
        recState.chunkQueue = recState.chunkQueue.then(async () => {
          const buf = await blob.arrayBuffer();
          const res = await window.electronAPI.recorderAppendChunk(sid, new Uint8Array(buf));
          if (res?.bytes) recState.writtenBytes = res.bytes;
        }).catch(() => { });
      };

      recState.recording = true;
      recState.paused = false;
      recState.startedAt = Date.now();
      recState.pausedAccumMs = 0;
      recState.pauseStartMs = 0;
      setRecordingControlsVisible(true);
      window.electronAPI?.setDownloaderBusy?.(true);

      // 启动置顶浮动控制条 + 穿透红框/光环/F6 画板 + F5/F6 全局快捷键
      await window.electronAPI.recorderStartUi({
        displayId: captureRegion?.displayId || display.id,
        region: captureRegion,
        audioOnly: isAudioOnly,
        showBorder: mode === 'region' || mode === 'fixed',
        showCursorRing: !isAudioOnly && $('rec-cursor-ring').checked,
        ringColor: $('rec-ring-color').value || '#facc15',
        enableF5Zoom: !isAudioOnly && $('rec-enable-f5').checked,
        enableF6Draw: !isAudioOnly && $('rec-enable-f6').checked,
      });

      if (typeof renderFirstFrame === 'function') renderFirstFrame();
      mr.start(500);

      recState.clockTimer = setInterval(() => {
        const elapsed = recState.paused
          ? (recState.pauseStartMs - recState.startedAt - recState.pausedAccumMs)
          : (Date.now() - recState.startedAt - recState.pausedAccumMs);
        $('rec-live-timer').textContent = fmtHMS(elapsed);
        $('rec-live-bytes').textContent = formatBytes(recState.writtenBytes);
      }, 400);

      const autoStopSec = parseInt($('rec-auto-stop').value, 10) || 0;
      if (autoStopSec > 0) {
        recState.autoStopTimer = setTimeout(() => {
          if (recState.recording) stopRecording();
        }, autoStopSec * 1000);
      }

      if ($('rec-auto-minimize').checked) {
        window.electronAPI?.recorderMinimizeMain?.();
      }
    } catch (err) {
      recState.recording = false;
      stopAllMediaHandles();
      await window.electronAPI?.recorderStopUi?.().catch(() => { });
      window.electronAPI?.setDownloaderBusy?.(false);
      setRecordingControlsVisible(false);
      $('rec-ready-status').textContent = '就绪 · 点击右侧按钮开始录制';
      toast('启动录制失败：' + (err?.message || err), 'error');
    } finally {
      startBtn.disabled = false;
    }
  }

  function togglePauseRecording(fromToolbar = false) {
    if (!recState.recording || !recState.mediaRecorder) return;
    if (recState.paused) {
      recState.paused = false;
      if (recState.pauseStartMs > 0) {
        recState.pausedAccumMs += (Date.now() - recState.pauseStartMs);
        recState.pauseStartMs = 0;
      }
      try { if (recState.mediaRecorder.state === 'paused') recState.mediaRecorder.resume(); } catch { }
      $('rec-btn-pause').textContent = '⏸ 暂停';
    } else {
      recState.paused = true;
      recState.pauseStartMs = Date.now();
      try { if (recState.mediaRecorder.state === 'recording') recState.mediaRecorder.pause(); } catch { }
      $('rec-btn-pause').textContent = '▶ 继续';
    }
    if (!fromToolbar) {
      window.electronAPI?.recorderSetPaused?.(recState.paused);
    }
  }

  let stoppingLock = false;
  async function stopRecording() {
    if (!recState.recording || stoppingLock) return;
    stoppingLock = true;
    const sid = recState.sessionId;
    recState.recording = false;
    recState.paused = false;
    try {
      await window.electronAPI?.recorderStopUi?.();
      window.electronAPI?.recorderRestoreMain?.();
      $('rec-ready-status').textContent = '正在高速封装 MP4（约 1~3 秒）…';
      setRecordingControlsVisible(false);

      const mr = recState.mediaRecorder;
      recState.mediaRecorder = null;
      if (mr && mr.state !== 'inactive') {
        await new Promise((resolve) => {
          mr.addEventListener('stop', resolve, { once: true });
          try { if (mr.state === 'recording') mr.requestData(); } catch { }
          try { mr.stop(); } catch { resolve(); }
          setTimeout(resolve, 4000);
        });
      }
      await new Promise(r => setTimeout(r, 80));
      await recState.chunkQueue;
      stopAllMediaHandles();

      const res = await api('video/recorder-finalize', { sessionId: sid });
      recState.sessionId = '';
      window.electronAPI?.setDownloaderBusy?.(false);
      $('rec-ready-status').textContent = `录制完成：${formatBytes(res.filesize || 0)}`;
      toast(`录制已保存：${window.electronAPI?.pathBasename?.(res.filepath) || ''}`, 'success');
      await loadRecoverableAndHistory();

      if (!res.audioOnly && res.filepath) {
        await openQuickEditor(res.filepath);
      }
    } catch (err) {
      window.electronAPI?.setDownloaderBusy?.(false);
      $('rec-ready-status').textContent = '就绪 · 点击右侧按钮开始录制';
      toast('保存录屏失败：' + (err?.message || err), 'error');
      await loadRecoverableAndHistory();
    } finally {
      stoppingLock = false;
    }
  }

  // ==================== 二、录后内置快编工作室 ====================
  const ed = {
    filepath: '',
    meta: null,
    duration: 0,
    trimStart: 0,
    trimEnd: 0,
    cuts: [], // { id, start, end }
    blurs: [], // { id, x, y, w, h, start, end, style, strength }
    zooms: [], // { id, cx, cy, scale, ease, start, end }
    anns: [], // { id, kind, x, y, x2, y2, w, h, text, color, fontSize, stepNum, start, end }
    stepCounter: 1,
    tool: 'select',
    selected: null, // { group: 'cut'|'blur'|'zoom'|'ann', id }
    undoStack: [],
    exportMode: 'mp4',
    exportJobId: '',
    lastExportPath: '',
    dragging: null,
    rafId: 0,
  };

  function pushUndo() {
    ed.undoStack.push(JSON.stringify({
      trimStart: ed.trimStart,
      trimEnd: ed.trimEnd,
      cuts: ed.cuts,
      blurs: ed.blurs,
      zooms: ed.zooms,
      anns: ed.anns,
      stepCounter: ed.stepCounter,
    }));
    if (ed.undoStack.length > 30) ed.undoStack.shift();
  }

  function popUndo() {
    if (!ed.undoStack.length) { toast('没有可撤销的操作', 'info'); return; }
    const snap = JSON.parse(ed.undoStack.pop());
    ed.trimStart = snap.trimStart;
    ed.trimEnd = snap.trimEnd;
    ed.cuts = snap.cuts;
    ed.blurs = snap.blurs;
    ed.zooms = snap.zooms;
    ed.anns = snap.anns;
    ed.stepCounter = snap.stepCounter;
    ed.selected = null;
    renderTimeline();
    syncPropBar();
    renderEditorCanvas();
  }

  async function openQuickEditor(filepath) {
    if (!filepath) return;
    B.switchMainPanel('recorder');
    switchSubView('editor');
    try {
      const meta = await api('video/editor-probe', { inputPath: filepath });
      ed.filepath = filepath;
      ed.meta = meta;
      ed.duration = Math.max(0.1, Number(meta.duration) || 0);
      ed.trimStart = 0;
      ed.trimEnd = ed.duration;
      ed.cuts = [];
      ed.blurs = [];
      ed.zooms = [];
      ed.anns = [];
      ed.stepCounter = 1;
      ed.selected = null;
      ed.undoStack = [];
      ed.lastExportPath = '';

      $('ed-empty-state').style.display = 'none';
      $('ed-workspace').style.display = '';
      $('ed-file-name').textContent = window.electronAPI?.pathBasename?.(filepath) || filepath;
      $('ed-file-meta').textContent = `${meta.width}×${meta.height} · ${fmtClock(ed.duration)} · ${formatBytes(meta.sizeBytes || 0)}`;
      $('ed-btn-play-out').style.display = 'none';
      $('ed-btn-reveal-out').style.display = 'none';
      $('ed-btn-send-compress').style.display = 'none';
      $('ed-export-fill').style.width = '0%';
      $('ed-export-status').textContent = '就绪：支持首尾裁剪、剪除中间片段、模糊打码、画面标注、局部放大、加标题页并导出 MP4 / GIF';

      const vid = $('ed-video');
      vid.src = window.electronAPI.toFileUrl(filepath);
      vid.currentTime = 0;
      vid.onloadedmetadata = () => {
        if (vid.duration && Number.isFinite(vid.duration) && ed.duration <= 0.1) {
          ed.duration = vid.duration;
          ed.trimEnd = ed.duration;
        }
        syncEditorCanvasSize();
        renderTimeline();
        renderEditorCanvas();
      };
      vid.onloadeddata = () => syncEditorCanvasSize();
      setTimeout(syncEditorCanvasSize, 120);
      syncPropBar();
      renderTimeline();
    } catch (err) {
      toast('加载视频失败：' + (err?.message || err), 'error');
    }
  }

  function syncEditorCanvasSize() {
    const vid = $('ed-video');
    const canvas = $('ed-canvas');
    if (!vid || !canvas) return;
    const w = vid.clientWidth || 640;
    const h = vid.clientHeight || 360;
    if (w > 10 && h > 10) {
      canvas.width = w;
      canvas.height = h;
      renderEditorCanvas();
    }
  }

  function drawArrow(ctx, x1, y1, x2, y2, lw) {
    const head = Math.max(12, lw * 3.8);
    const ang = Math.atan2(y2 - y1, x2 - x1);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(ang - Math.PI / 6), y2 - head * Math.sin(ang - Math.PI / 6));
    ctx.lineTo(x2 - head * Math.cos(ang + Math.PI / 6), y2 - head * Math.sin(ang + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  }

  /**
   * 统一标注渲染器：预览画布与高分导出离屏 PNG 共用同一套绘制逻辑，实现 100% 所见即所得
   */
  function drawAnnotationItem(ctx, a, W, H, isSelected = false) {
    ctx.save();
    const scale = W / 1280;
    const lw = Math.max(2, 4 * scale);
    ctx.strokeStyle = a.color || '#ef4444';
    ctx.fillStyle = a.color || '#ef4444';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = lw;

    if (a.kind === 'rect') {
      const rx = Math.min(a.x, a.x2) * W;
      const ry = Math.min(a.y, a.y2) * H;
      const rw = Math.abs(a.x2 - a.x) * W;
      const rh = Math.abs(a.y2 - a.y) * H;
      ctx.strokeRect(rx, ry, rw, rh);
    } else if (a.kind === 'ellipse') {
      const cx = ((a.x + a.x2) / 2) * W;
      const cy = ((a.y + a.y2) / 2) * H;
      const rx = Math.max(4, Math.abs(a.x2 - a.x) * W / 2);
      const ry = Math.max(4, Math.abs(a.y2 - a.y) * H / 2);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (a.kind === 'arrow') {
      drawArrow(ctx, a.x * W, a.y * H, a.x2 * W, a.y2 * H, lw);
    } else if (a.kind === 'highlight') {
      const rx = Math.min(a.x, a.x2) * W;
      const ry = Math.min(a.y, a.y2) * H;
      const rw = Math.max(12, Math.abs(a.x2 - a.x) * W);
      const rh = Math.max(10, Math.abs(a.y2 - a.y) * H);
      ctx.globalAlpha = 0.36;
      ctx.fillRect(rx, ry, rw, rh);
    } else if (a.kind === 'text' || a.kind === 'watermark') {
      const fs = Math.max(12, Math.round((a.fontSize || (a.kind === 'watermark' ? 22 : 28)) * scale));
      ctx.font = `700 ${fs}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      const txt = String(a.text || '说明文字');
      const padX = Math.round(fs * 0.5);
      const padY = Math.round(fs * 0.3);
      const tw = ctx.measureText(txt).width;
      const bx = a.x * W;
      const by = a.y * H;
      const bw = tw + padX * 2;
      const bh = fs + padY * 2;
      if (a.kind === 'watermark') {
        ctx.globalAlpha = 0.72;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 8 * scale);
        ctx.fill();
        ctx.fillStyle = a.color || '#ffffff';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, bx + padX, by + bh / 2);
      } else {
        ctx.fillStyle = 'rgba(15, 23, 42, 0.86)';
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 10 * scale);
        ctx.fill();
        ctx.strokeStyle = a.color || '#ef4444';
        ctx.lineWidth = Math.max(2, 2.5 * scale);
        ctx.stroke();
        ctx.fillStyle = '#ffffff';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, bx + padX, by + bh / 2);
      }
    } else if (a.kind === 'step') {
      const r = Math.max(12, Math.round(22 * scale));
      const cx = a.x * W;
      const cy = a.y * H;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = a.color || '#ef4444';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, 3 * scale);
      ctx.stroke();
      ctx.fillStyle = '#ffffff';
      ctx.font = `800 ${Math.round(r * 1.15)}px "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(a.stepNum || 1), cx, cy + 1);
    }

    if (isSelected) {
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      const bb = getAnnotationBox(a, W, H, ctx);
      ctx.strokeRect(bb.x - 4, bb.y - 4, bb.w + 8, bb.h + 8);
    }
    ctx.restore();
  }

  function getAnnotationBox(a, W, H, ctx) {
    const scale = W / 1280;
    if (a.kind === 'text' || a.kind === 'watermark') {
      const fs = Math.max(12, Math.round((a.fontSize || 28) * scale));
      ctx.font = `700 ${fs}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      const tw = ctx.measureText(String(a.text || '说明文字')).width;
      return { x: a.x * W, y: a.y * H, w: tw + fs, h: fs * 1.6 };
    }
    if (a.kind === 'step') {
      const r = Math.max(12, Math.round(22 * scale));
      return { x: a.x * W - r, y: a.y * H - r, w: r * 2, h: r * 2 };
    }
    const x = Math.min(a.x, a.x2) * W;
    const y = Math.min(a.y, a.y2) * H;
    return { x, y, w: Math.max(16, Math.abs(a.x2 - a.x) * W), h: Math.max(16, Math.abs(a.y2 - a.y) * H) };
  }

  function renderEditorCanvas() {
    const vid = $('ed-video');
    const canvas = $('ed-canvas');
    if (!vid || !canvas || !ed.filepath) return;
    const ctx = canvas.getContext('2d');
    const W = canvas.width;
    const H = canvas.height;
    const t = vid.currentTime || 0;

    // 实时模拟局部缩放（预览平滑效果）
    let activeZoom = null;
    for (const z of ed.zooms) {
      if (t >= z.start && t <= z.end) { activeZoom = z; break; }
    }
    if (activeZoom) {
      const dur = Math.max(0.2, activeZoom.end - activeZoom.start);
      const ease = Math.min(activeZoom.ease || 0.35, dur / 2.2);
      let ramp = 1;
      if (t < activeZoom.start + ease) ramp = Math.sin((Math.PI / 2) * (t - activeZoom.start) / ease);
      else if (t > activeZoom.end - ease) ramp = Math.sin((Math.PI / 2) * (activeZoom.end - t) / ease);
      const sc = 1 + (activeZoom.scale - 1) * clamp(ramp, 0, 1);
      const tx = -clamp(activeZoom.cx * W - W / (2 * sc), 0, W - W / sc) * sc;
      const ty = -clamp(activeZoom.cy * H - H / (2 * sc), 0, H - H / sc) * sc;
      vid.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${sc.toFixed(3)})`;
    } else {
      vid.style.transform = '';
    }

    ctx.clearRect(0, 0, W, H);

    // 1) 渲染当前时刻生效的模糊/马赛克预览框
    for (const b of ed.blurs) {
      if (t < b.start || t > b.end) continue;
      const rx = b.x * W, ry = b.y * H, rw = b.w * W, rh = b.h * H;
      ctx.save();
      ctx.fillStyle = b.style === 'mosaic' ? 'rgba(139, 92, 246, 0.45)' : 'rgba(148, 163, 184, 0.52)';
      ctx.fillRect(rx, ry, rw, rh);
      if (b.style === 'mosaic') {
        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1;
        const step = Math.max(8, Math.round(16 * (W / 800)));
        for (let gx = rx; gx < rx + rw; gx += step) {
          ctx.beginPath(); ctx.moveTo(gx, ry); ctx.lineTo(gx, ry + rh); ctx.stroke();
        }
        for (let gy = ry; gy < ry + rh; gy += step) {
          ctx.beginPath(); ctx.moveTo(rx, gy); ctx.lineTo(rx + rw, gy); ctx.stroke();
        }
      }
      const isSel = ed.selected?.group === 'blur' && ed.selected.id === b.id;
      ctx.strokeStyle = isSel ? '#38bdf8' : '#c084fc';
      ctx.lineWidth = isSel ? 2.5 : 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.fillStyle = '#fff';
      ctx.font = '600 11px "Microsoft YaHei UI", sans-serif';
      ctx.fillText(b.style === 'mosaic' ? '马赛克' : '模糊打码', rx + 5, ry + 14);
      ctx.restore();
    }

    // 2) 若选中某个缩放段，画出其焦点十字标记
    if (ed.selected?.group === 'zoom') {
      const z = ed.zooms.find(x => x.id === ed.selected.id);
      if (z) {
        ctx.save();
        const cx = z.cx * W, cy = z.cy * H;
        ctx.strokeStyle = '#60a5fa';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(cx, cy, 18, 0, Math.PI * 2);
        ctx.moveTo(cx - 26, cy); ctx.lineTo(cx + 26, cy);
        ctx.moveTo(cx, cy - 26); ctx.lineTo(cx, cy + 26);
        ctx.stroke();
        ctx.fillStyle = '#93c5fd';
        ctx.font = '700 12px "Segoe UI", sans-serif';
        ctx.fillText(`🔍 ${z.scale.toFixed(1)}x`, cx + 22, cy - 10);
        ctx.restore();
      }
    }

    // 3) 渲染当前时刻生效的画面标注
    for (const a of ed.anns) {
      if (t < a.start || t > a.end) continue;
      const isSel = ed.selected?.group === 'ann' && ed.selected.id === a.id;
      drawAnnotationItem(ctx, a, W, H, isSel);
    }

    // 4) 渲染拖拽中的临时形状
    if (ed.dragging?.draft) {
      const d = ed.dragging.draft;
      if (d.group === 'blur') {
        ctx.save();
        ctx.fillStyle = 'rgba(168, 85, 247, 0.35)';
        ctx.strokeStyle = '#c084fc';
        ctx.lineWidth = 2;
        ctx.fillRect(d.x * W, d.y * H, d.w * W, d.h * H);
        ctx.strokeRect(d.x * W, d.y * H, d.w * W, d.h * H);
        ctx.restore();
      } else if (d.group === 'ann') {
        drawAnnotationItem(ctx, d, W, H, true);
      }
    }
  }

  function updateClockAndPlayhead() {
    const vid = $('ed-video');
    if (!vid || !ed.duration) return;
    let t = vid.currentTime || 0;

    // 预览播放时自动跳过已标记剪除的红色废片区间
    if (!vid.paused) {
      if (t >= ed.trimEnd) {
        vid.pause();
        vid.currentTime = ed.trimStart;
        $('ed-btn-play').textContent = '▶ 播放';
        return;
      }
      for (const c of ed.cuts) {
        if (t >= c.start && t < c.end - 0.05) {
          vid.currentTime = Math.min(ed.trimEnd, c.end);
          t = vid.currentTime;
          break;
        }
      }
    }

    $('ed-time-readout').textContent = `${fmtClock(t)} / ${fmtClock(ed.duration)}`;
    const pct = clamp((t / ed.duration) * 100, 0, 100);
    $('ed-playhead').style.left = `${pct}%`;
    renderEditorCanvas();
  }

  function computeKeptSeconds() {
    const s0 = clamp(ed.trimStart, 0, ed.duration);
    const e0 = clamp(ed.trimEnd, s0, ed.duration);
    const cuts = ed.cuts
      .map(c => ({ start: clamp(c.start, s0, e0), end: clamp(c.end, s0, e0) }))
      .filter(c => c.end - c.start >= 0.05)
      .sort((a, b) => a.start - b.start);
    let cutTotal = 0;
    let lastEnd = -1;
    for (const c of cuts) {
      const s = Math.max(c.start, lastEnd);
      if (c.end > s) { cutTotal += (c.end - s); lastEnd = c.end; }
    }
    return Math.max(0, (e0 - s0) - cutTotal);
  }

  function renderTimeline() {
    if (!ed.duration) return;
    const pIn = clamp((ed.trimStart / ed.duration) * 100, 0, 100);
    const pOut = clamp((ed.trimEnd / ed.duration) * 100, 0, 100);
    $('ed-trim-mask-l').style.width = `${pIn}%`;
    $('ed-trim-mask-r').style.width = `${Math.max(0, 100 - pOut)}%`;
    $('ed-handle-in').style.left = `${pIn}%`;
    $('ed-handle-out').style.left = `${pOut}%`;
    const kept = computeKeptSeconds();
    const titleAdd = $('ed-title-enable').checked ? (parseFloat($('ed-title-dur').value) || 0) : 0;
    $('ed-kept-readout').textContent = `保留 ${fmtClock(kept)}${titleAdd > 0 ? ` + 标题页 ${titleAdd.toFixed(1)}s` : ''} · 删减 ${ed.cuts.length} 段 · 打码 ${ed.blurs.length} · 标注 ${ed.anns.length}`;

    const mkSeg = (group, item, cls, label) => {
      const left = clamp((item.start / ed.duration) * 100, 0, 99);
      const width = Math.max(1.8, clamp(((item.end - item.start) / ed.duration) * 100, 1.5, 100 - left));
      const isSel = ed.selected?.group === group && ed.selected.id === item.id;
      return `<div class="vkd-ed-seg ${cls} ${isSel ? 'selected' : ''}" data-seg-group="${group}" data-seg-id="${escapeHtml(item.id)}" style="left:${left}%;width:${width}%;" title="${escapeHtml(label)} (${fmtClock(item.start)}~${fmtClock(item.end)})">${escapeHtml(label)}</div>`;
    };

    $('ed-track-cuts').innerHTML = ed.cuts.map((c, i) => mkSeg('cut', c, 'cut', `✂ 删减${i + 1}`)).join('');
    $('ed-track-fx').innerHTML = [
      ...ed.zooms.map((z) => mkSeg('zoom', z, 'zoom', `🔍 ${z.scale.toFixed(1)}x`)),
      ...ed.blurs.map((b) => mkSeg('blur', b, 'blur', b.style === 'mosaic' ? '马赛克' : '模糊')),
    ].join('');
    $('ed-track-ann').innerHTML = ed.anns.map((a) => {
      const map = { text: a.text || '文字', arrow: '↗ 箭头', rect: '▭ 方框', ellipse: '⭕ 椭圆', highlight: '🖍 高亮', step: `① 步骤${a.stepNum}`, watermark: '🏷 水印' };
      return mkSeg('ann', a, 'ann', map[a.kind] || '标注');
    }).join('');

    document.querySelectorAll('#ed-ruler .vkd-ed-seg').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        selectItem(el.dataset.segGroup, el.dataset.segId, true);
      });
    });
  }

  function findSelectedItem() {
    if (!ed.selected) return null;
    const map = { cut: ed.cuts, blur: ed.blurs, zoom: ed.zooms, ann: ed.anns };
    return (map[ed.selected.group] || []).find(x => x.id === ed.selected.id) || null;
  }

  function selectItem(group, id, seekTo = false) {
    ed.selected = { group, id };
    const item = findSelectedItem();
    if (item && seekTo) {
      const vid = $('ed-video');
      vid.currentTime = clamp(item.start + 0.05, 0, ed.duration);
    }
    syncPropBar();
    renderTimeline();
    renderEditorCanvas();
  }

  function syncPropBar() {
    const item = findSelectedItem();
    const label = $('ed-prop-label');
    const colorWrap = $('ed-prop-color-wrap');
    const textWrap = $('ed-prop-text-wrap');
    const sizeWrap = $('ed-prop-size-wrap');
    const blurWrap = $('ed-prop-blur-wrap');
    const zoomWrap = $('ed-prop-zoom-wrap');
    const timeWrap = $('ed-prop-time-wrap');

    colorWrap.style.display = 'none';
    textWrap.style.display = 'none';
    sizeWrap.style.display = 'none';
    blurWrap.style.display = 'none';
    zoomWrap.style.display = 'none';
    timeWrap.style.display = 'none';

    if (item) {
      const g = ed.selected.group;
      label.textContent = g === 'cut' ? '选中：红色剪除区间' : g === 'blur' ? '选中：隐私打码区域' : g === 'zoom' ? '选中：局部放大段' : '选中：画面标注';
      timeWrap.style.display = 'flex';
      $('ed-prop-start').value = item.start.toFixed(1);
      $('ed-prop-end').value = item.end.toFixed(1);
      if (g === 'blur') {
        blurWrap.style.display = 'inline-flex';
        $('ed-prop-blur-style').value = item.style || 'blur';
        $('ed-prop-blur-strength').value = item.strength || 60;
      } else if (g === 'zoom') {
        zoomWrap.style.display = 'inline-flex';
        $('ed-prop-zoom-scale').value = item.scale || 1.8;
        $('ed-prop-zoom-val').textContent = `${Number(item.scale || 1.8).toFixed(1)}x`;
      } else if (g === 'ann') {
        colorWrap.style.display = 'inline-flex';
        $('ed-prop-color').value = item.color || '#ef4444';
        if (item.kind === 'text' || item.kind === 'watermark') {
          textWrap.style.display = 'inline-flex';
          sizeWrap.style.display = 'inline-flex';
          $('ed-prop-text').value = item.text || '';
          $('ed-prop-fontsize').value = item.fontSize || 28;
        }
      }
      return;
    }

    // 未选中对象时根据当前绘制工具展示属性
    const toolTips = {
      select: '选择模式：点中画面上的标注或下方时间轴色块可拖动与调时段',
      blur: '模糊打码：在视频画面拖框遮挡密码、账号等敏感信息',
      zoom: '局部缩放：点击视频画面需要放大的中心位置，自动添加 3 秒平滑缩放',
      text: '文字标注：点击视频画面插入醒目说明气泡',
      arrow: '箭头标注：在画面拖拽绘制指示箭头',
      rect: '方框标注：在画面拖拽绘制重点边框',
      ellipse: '椭圆标注：在画面拖拽绘制高亮圆圈',
      highlight: '荧光高亮：在画面拖拽绘制半透明荧光条',
      step: `步骤序号：点击画面即刻标上步骤 ① ② ③（下一个为 ${ed.stepCounter}）`,
      watermark: '角标水印：点击画面放置全片水印',
    };
    label.textContent = toolTips[ed.tool] || '';
    if (ed.tool === 'blur') blurWrap.style.display = 'inline-flex';
    else if (ed.tool === 'zoom') zoomWrap.style.display = 'inline-flex';
    else if (['text', 'arrow', 'rect', 'ellipse', 'highlight', 'step', 'watermark'].includes(ed.tool)) {
      colorWrap.style.display = 'inline-flex';
      if (ed.tool === 'text' || ed.tool === 'watermark') {
        textWrap.style.display = 'inline-flex';
        sizeWrap.style.display = 'inline-flex';
      }
    }
  }

  /** 将当前标注数组按时段打包为高分透明 PNG 列表（100% 所见即所得，防 FFmpeg 注入） */
  function buildAnnotationPngLayers() {
    if (!ed.anns.length || !ed.meta) return [];
    const W = Math.max(320, ed.meta.width || 1280);
    const H = Math.max(240, ed.meta.height || 720);
    const groups = new Map();
    for (const a of ed.anns) {
      const key = `${a.start.toFixed(2)}_${a.end.toFixed(2)}`;
      if (!groups.has(key)) groups.set(key, { start: a.start, end: a.end, items: [] });
      groups.get(key).items.push(a);
    }
    const layers = [];
    for (const g of groups.values()) {
      const c = document.createElement('canvas');
      c.width = W;
      c.height = H;
      const ctx = c.getContext('2d');
      for (const item of g.items) drawAnnotationItem(ctx, item, W, H, false);
      layers.push({ start: g.start, end: g.end, pngDataUrl: c.toDataURL('image/png') });
    }
    return layers;
  }

  /** 生成高分片头/片尾标题页 PNG */
  function buildTitlePagePayload() {
    if (!$('ed-title-enable').checked || !ed.meta) return null;
    const W = Math.max(640, ed.meta.width || 1280);
    const H = Math.max(360, ed.meta.height || 720);
    const theme = $('ed-title-theme').value || 'tech';
    const mainTxt = ($('ed-title-main').value || '操作演示教程').trim();
    const subTxt = ($('ed-title-sub').value || '').trim();
    const dur = clamp(parseFloat($('ed-title-dur').value) || 2.5, 1, 10);

    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');

    const grad = ctx.createLinearGradient(0, 0, W, H);
    if (theme === 'light') {
      grad.addColorStop(0, '#f8fafc');
      grad.addColorStop(1, '#dbeafe');
    } else if (theme === 'dark') {
      grad.addColorStop(0, '#090d16');
      grad.addColorStop(1, '#1e293b');
    } else {
      grad.addColorStop(0, '#0f172a');
      grad.addColorStop(0.55, '#1e3a8a');
      grad.addColorStop(1, '#4c1d95');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // 装饰光晕
    const rad = ctx.createRadialGradient(W * 0.5, H * 0.45, 20, W * 0.5, H * 0.45, W * 0.55);
    rad.addColorStop(0, theme === 'light' ? 'rgba(59,130,246,0.12)' : 'rgba(99,102,241,0.28)');
    rad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = rad;
    ctx.fillRect(0, 0, W, H);

    const scale = W / 1280;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = theme === 'light' ? '#0f172a' : '#f8fafc';
    ctx.font = `800 ${Math.round(58 * scale)}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
    ctx.fillText(mainTxt, W / 2, H * 0.46, W * 0.84);

    if (subTxt) {
      ctx.fillStyle = theme === 'light' ? '#334155' : '#cbd5e1';
      ctx.font = `500 ${Math.round(28 * scale)}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      ctx.fillText(subTxt, W / 2, H * 0.59, W * 0.8);
    }

    return {
      enabled: true,
      position: $('ed-title-pos').value === 'end' ? 'end' : 'start',
      duration: dur,
      pngDataUrl: c.toDataURL('image/png'),
    };
  }

  async function runExport() {
    if (!ed.filepath) { toast('请先加载一个视频', 'warning'); return; }
    if (ed.exportJobId) return;

    const jobId = uid('ed');
    ed.exportJobId = jobId;
    $('ed-btn-export').disabled = true;
    $('ed-btn-stop-export').style.display = '';
    $('ed-btn-play-out').style.display = 'none';
    $('ed-btn-reveal-out').style.display = 'none';
    $('ed-btn-send-compress').style.display = 'none';
    $('ed-export-fill').style.width = '4%';
    $('ed-export-status').textContent = '正在准备图层并启动 FFmpeg 渲染…';
    window.electronAPI?.setDownloaderBusy?.(true);

    try {
      const annotationLayers = buildAnnotationPngLayers();
      const titlePage = buildTitlePagePayload();
      const res = await api('video/editor-export', {
        inputPath: ed.filepath,
        outputDir: recState.outputDir || '',
        exportMode: ed.exportMode,
        trimStart: ed.trimStart,
        trimEnd: ed.trimEnd,
        cutSegments: ed.cuts.map(c => ({ start: c.start, end: c.end })),
        blurs: ed.blurs.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h, start: b.start, end: b.end, style: b.style, strength: b.strength })),
        zooms: ed.zooms.map(z => ({ cx: z.cx, cy: z.cy, scale: z.scale, ease: z.ease, start: z.start, end: z.end })),
        annotationLayers,
        titlePage,
        gifFps: parseInt($('ed-gif-fps').value, 10) || 12,
        gifWidth: parseInt($('ed-gif-width').value, 10) || 640,
        useGpu: true,
        jobId,
      });

      ed.lastExportPath = res.filepath;
      $('ed-export-fill').style.width = '100%';
      $('ed-export-status').textContent = `✅ 导出成功：${window.electronAPI?.pathBasename?.(res.filepath) || res.filepath}（${formatBytes(res.filesize || 0)}）`;
      $('ed-btn-play-out').style.display = '';
      $('ed-btn-reveal-out').style.display = '';
      if (ed.exportMode !== 'mp3' && ed.exportMode !== 'gif') {
        $('ed-btn-send-compress').style.display = '';
      }
      toast('视频导出完成！', 'success');
    } catch (err) {
      $('ed-export-status').textContent = `❌ ${err?.message || '导出失败'}`;
      toast('导出失败：' + (err?.message || err), 'error');
    } finally {
      ed.exportJobId = '';
      $('ed-btn-export').disabled = false;
      $('ed-btn-stop-export').style.display = 'none';
      window.electronAPI?.setDownloaderBusy?.(false);
    }
  }

  // ==================== 事件绑定 ====================
  function bindRecorderEvents() {
    $('rec-tab-record').addEventListener('click', () => switchSubView('record'));
    $('rec-tab-editor').addEventListener('click', () => switchSubView('editor'));
    $('rec-btn-open-local').addEventListener('click', async () => {
      const files = await window.electronAPI?.selectFiles?.({
        title: '选择要快编的视频文件',
        multiple: false,
        filters: [{ name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'wmv'] }],
      });
      if (files && files[0]) openQuickEditor(files[0]);
    });
    $('ed-btn-pick-empty').addEventListener('click', () => $('rec-btn-open-local').click());
    $('ed-btn-change-video').addEventListener('click', () => $('rec-btn-open-local').click());

    document.querySelectorAll('#rec-mode-group .vkd-rec-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => updateModeUI(btn.dataset.recMode));
    });

    $('rec-btn-refresh-sources').addEventListener('click', () => loadSources({ includeWindows: false }));
    $('rec-btn-refresh-win').addEventListener('click', () => loadSources({ includeWindows: true }));
    $('rec-btn-refresh-history').addEventListener('click', loadRecoverableAndHistory);

    $('rec-btn-pick-region').addEventListener('click', async () => {
      const display = getSelectedDisplay();
      const picked = await api('video/recorder-pick-region', { displayId: display.id });
      if (picked) {
        recState.pickedRegion = picked;
        $('rec-region-summary').textContent = `已选区域：(${picked.x}, ${picked.y}) · ${picked.width} × ${picked.height}`;
      }
    });

    $('rec-btn-pick-dir').addEventListener('click', async () => {
      const dir = await window.electronAPI?.selectDirectory?.();
      if (dir) {
        recState.outputDir = dir;
        $('rec-output-dir').value = dir;
      }
    });

    $('rec-mic-audio').addEventListener('change', () => {
      $('rec-mic-device').style.display = $('rec-mic-audio').checked ? '' : 'none';
      if ($('rec-mic-audio').checked) loadMediaDevices();
    });
    $('rec-webcam-enable').addEventListener('change', () => {
      const on = $('rec-webcam-enable').checked;
      $('rec-webcam-device').style.display = on ? '' : 'none';
      $('rec-webcam-pos').style.display = on ? '' : 'none';
      $('rec-webcam-shape').style.display = on ? '' : 'none';
      if (on) loadMediaDevices();
    });

    $('rec-btn-start').addEventListener('click', startRecording);
    $('rec-btn-pause').addEventListener('click', () => togglePauseRecording(false));
    $('rec-btn-stop').addEventListener('click', stopRecording);

    $('rec-recover-run').addEventListener('click', async () => {
      const top = recState.recoverable[0];
      if (!top) return;
      $('rec-recover-run').disabled = true;
      try {
        const res = await api('video/recorder-recover', { sessionId: top.sessionId });
        toast('已成功恢复中断录屏并保存为 MP4！', 'success');
        await loadRecoverableAndHistory();
        if (res?.filepath && !res.audioOnly) await openQuickEditor(res.filepath);
      } catch (err) {
        toast('恢复失败：' + (err?.message || err), 'error');
      } finally {
        $('rec-recover-run').disabled = false;
      }
    });
    $('rec-recover-discard').addEventListener('click', async () => {
      for (const s of recState.recoverable) {
        await api('video/recorder-discard', { sessionId: s.sessionId }).catch(() => { });
      }
      await loadRecoverableAndHistory();
      toast('已清理旧录屏缓存', 'info');
    });

    // 接收来自浮动控制条 / F5 / F6 / 60Hz 光标泵的主进程事件
    window.electronAPI?.onRecorderUiEvent?.((ev) => {
      if (!ev) return;
      if (ev.type === 'stop') stopRecording();
      else if (ev.type === 'pause-toggle') {
        if (!!ev.paused !== recState.paused) togglePauseRecording(true);
      } else if (ev.type === 'zoom-toggle') {
        recState.zoomActive = !!ev.active;
      }
    });
    window.electronAPI?.onRecorderCursor?.((pt) => {
      if (pt) recState.cursor = pt;
    });
    window.electronAPI?.onVideoEditorProgress?.((p) => {
      if (!p || p.jobId !== ed.exportJobId) return;
      if (typeof p.percent === 'number') $('ed-export-fill').style.width = `${clamp(p.percent, 0, 100)}%`;
      if (p.message) $('ed-export-status').textContent = `${p.message}${p.speed ? ` (${p.speed})` : ''} ${Math.round(p.percent || 0)}%`;
    });
  }

  function bindEditorEvents() {
    const vid = $('ed-video');
    const canvas = $('ed-canvas');
    const ruler = $('ed-ruler');

    // 播放循环
    const tick = () => {
      if (!vid.paused && !vid.ended) {
        updateClockAndPlayhead();
        ed.rafId = requestAnimationFrame(tick);
      }
    };
    vid.addEventListener('play', () => {
      $('ed-btn-play').textContent = '⏸ 暂停';
      cancelAnimationFrame(ed.rafId);
      ed.rafId = requestAnimationFrame(tick);
    });
    vid.addEventListener('pause', () => {
      $('ed-btn-play').textContent = '▶ 播放';
      cancelAnimationFrame(ed.rafId);
      updateClockAndPlayhead();
    });
    vid.addEventListener('timeupdate', updateClockAndPlayhead);
    vid.addEventListener('seeked', updateClockAndPlayhead);

    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => syncEditorCanvasSize()).observe($('ed-stage'));
    }

    $('ed-btn-play').addEventListener('click', () => {
      if (!ed.filepath) return;
      if (vid.paused) {
        if (vid.currentTime < ed.trimStart || vid.currentTime >= ed.trimEnd - 0.05) vid.currentTime = ed.trimStart;
        vid.play().catch(() => { });
      } else {
        vid.pause();
      }
    });
    $('ed-btn-step-back').addEventListener('click', () => { vid.pause(); vid.currentTime = Math.max(0, (vid.currentTime || 0) - 0.2); });
    $('ed-btn-step-fwd').addEventListener('click', () => { vid.pause(); vid.currentTime = Math.min(ed.duration, (vid.currentTime || 0) + 0.2); });

    $('ed-btn-set-in').addEventListener('click', () => {
      pushUndo();
      ed.trimStart = clamp(vid.currentTime || 0, 0, Math.max(0, ed.trimEnd - 0.2));
      renderTimeline();
    });
    $('ed-btn-set-out').addEventListener('click', () => {
      pushUndo();
      ed.trimEnd = clamp(vid.currentTime || 0, Math.min(ed.duration, ed.trimStart + 0.2), ed.duration);
      renderTimeline();
    });
    $('ed-btn-add-cut').addEventListener('click', () => {
      if (!ed.duration) return;
      pushUndo();
      const s = clamp(vid.currentTime || 0, ed.trimStart, Math.max(ed.trimStart, ed.trimEnd - 0.4));
      const e = clamp(s + Math.min(3, (ed.trimEnd - s) * 0.5), s + 0.2, ed.trimEnd);
      const cut = { id: uid('cut'), start: s, end: e };
      ed.cuts.push(cut);
      selectItem('cut', cut.id, false);
    });

    $('ed-btn-undo').addEventListener('click', popUndo);
    $('ed-btn-reset-all').addEventListener('click', () => {
      if (!ed.filepath) return;
      pushUndo();
      ed.trimStart = 0;
      ed.trimEnd = ed.duration;
      ed.cuts = [];
      ed.blurs = [];
      ed.zooms = [];
      ed.anns = [];
      ed.stepCounter = 1;
      ed.selected = null;
      renderTimeline();
      syncPropBar();
      renderEditorCanvas();
    });

    // 工具选择
    document.querySelectorAll('#ed-tool-ribbon .vkd-ed-tool[data-ed-tool]').forEach(btn => {
      btn.addEventListener('click', () => {
        ed.tool = btn.dataset.edTool;
        ed.selected = null;
        document.querySelectorAll('#ed-tool-ribbon .vkd-ed-tool[data-ed-tool]').forEach(b => b.classList.toggle('active', b === btn));
        canvas.style.cursor = ed.tool === 'select' ? 'default' : 'crosshair';
        syncPropBar();
        renderTimeline();
        renderEditorCanvas();
      });
    });

    $('ed-btn-title-toggle').addEventListener('click', () => {
      const panel = $('ed-title-panel');
      const show = panel.style.display === 'none';
      panel.style.display = show ? 'flex' : 'none';
      $('ed-btn-title-toggle').classList.toggle('active', show);
    });
    $('ed-title-enable').addEventListener('change', renderTimeline);
    $('ed-title-dur').addEventListener('input', renderTimeline);

    // 属性修改绑定
    $('ed-prop-color').addEventListener('input', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.color = $('ed-prop-color').value; renderEditorCanvas(); }
    });
    $('ed-prop-text').addEventListener('input', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.text = $('ed-prop-text').value; renderTimeline(); renderEditorCanvas(); }
    });
    $('ed-prop-fontsize').addEventListener('input', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.fontSize = clamp(parseInt($('ed-prop-fontsize').value, 10) || 28, 12, 80); renderEditorCanvas(); }
    });
    $('ed-prop-blur-style').addEventListener('change', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'blur') { it.style = $('ed-prop-blur-style').value; renderTimeline(); renderEditorCanvas(); }
    });
    $('ed-prop-blur-strength').addEventListener('input', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'blur') { it.strength = parseInt($('ed-prop-blur-strength').value, 10) || 60; }
    });
    $('ed-prop-zoom-scale').addEventListener('input', () => {
      const val = parseFloat($('ed-prop-zoom-scale').value) || 1.8;
      $('ed-prop-zoom-val').textContent = `${val.toFixed(1)}x`;
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'zoom') { it.scale = val; renderTimeline(); renderEditorCanvas(); }
    });
    const onTimeEdit = () => {
      const it = findSelectedItem();
      if (!it) return;
      const s = clamp(parseFloat($('ed-prop-start').value), 0, Math.max(0, ed.duration - 0.1));
      const e = clamp(parseFloat($('ed-prop-end').value), s + 0.1, ed.duration);
      it.start = s;
      it.end = e;
      renderTimeline();
      renderEditorCanvas();
    };
    $('ed-prop-start').addEventListener('change', onTimeEdit);
    $('ed-prop-end').addEventListener('change', onTimeEdit);
    $('ed-prop-full-dur').addEventListener('click', () => {
      const it = findSelectedItem();
      if (!it) return;
      it.start = 0;
      it.end = ed.duration;
      syncPropBar();
      renderTimeline();
      renderEditorCanvas();
    });
    $('ed-prop-delete').addEventListener('click', () => {
      if (!ed.selected) return;
      pushUndo();
      const { group, id } = ed.selected;
      if (group === 'cut') ed.cuts = ed.cuts.filter(x => x.id !== id);
      else if (group === 'blur') ed.blurs = ed.blurs.filter(x => x.id !== id);
      else if (group === 'zoom') ed.zooms = ed.zooms.filter(x => x.id !== id);
      else if (group === 'ann') ed.anns = ed.anns.filter(x => x.id !== id);
      ed.selected = null;
      syncPropBar();
      renderTimeline();
      renderEditorCanvas();
    });

    // 画布鼠标交互（点击/拖拽绘制标注、打码、缩放或拖动已有项）
    const getNorm = (e) => {
      const rect = canvas.getBoundingClientRect();
      return {
        nx: clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1),
        ny: clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0, 1),
      };
    };

    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !ed.filepath) return;
      const { nx, ny } = getNorm(e);
      const t = vid.currentTime || 0;
      const defStart = clamp(t, 0, Math.max(0, ed.duration - 0.2));
      const defEnd = clamp(defStart + Math.min(3.5, Math.max(1, ed.duration - defStart)), defStart + 0.2, ed.duration);

      if (ed.tool === 'select') {
        const ctx = canvas.getContext('2d');
        const W = canvas.width, H = canvas.height;
        const px = nx * W, py = ny * H;
        // 优先命中当前时刻可见标注
        for (let i = ed.anns.length - 1; i >= 0; i--) {
          const a = ed.anns[i];
          if (t < a.start || t > a.end) continue;
          const bb = getAnnotationBox(a, W, H, ctx);
          if (px >= bb.x - 8 && px <= bb.x + bb.w + 8 && py >= bb.y - 8 && py <= bb.y + bb.h + 8) {
            pushUndo();
            selectItem('ann', a.id, false);
            ed.dragging = { mode: 'move-ann', item: a, ox: nx, oy: ny, init: { ...a } };
            return;
          }
        }
        // 其次命中模糊打码块
        for (let i = ed.blurs.length - 1; i >= 0; i--) {
          const b = ed.blurs[i];
          if (t < b.start || t > b.end) continue;
          if (nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h) {
            pushUndo();
            selectItem('blur', b.id, false);
            ed.dragging = { mode: 'move-blur', item: b, ox: nx, oy: ny, init: { ...b } };
            return;
          }
        }
        ed.selected = null;
        syncPropBar();
        renderTimeline();
        renderEditorCanvas();
        return;
      }

      if (ed.tool === 'zoom') {
        pushUndo();
        const z = {
          id: uid('zm'),
          cx: nx,
          cy: ny,
          scale: parseFloat($('ed-prop-zoom-scale').value) || 1.8,
          ease: 0.35,
          start: defStart,
          end: defEnd,
        };
        ed.zooms.push(z);
        selectItem('zoom', z.id, false);
        return;
      }

      if (ed.tool === 'text' || ed.tool === 'watermark') {
        pushUndo();
        const isWm = ed.tool === 'watermark';
        const ann = {
          id: uid('ann'),
          kind: ed.tool,
          x: nx,
          y: ny,
          text: ($('ed-prop-text').value || (isWm ? '视频工具箱' : '重点说明')).trim(),
          color: $('ed-prop-color').value || (isWm ? '#ffffff' : '#ef4444'),
          fontSize: parseInt($('ed-prop-fontsize').value, 10) || (isWm ? 22 : 28),
          start: isWm ? 0 : defStart,
          end: isWm ? ed.duration : defEnd,
        };
        ed.anns.push(ann);
        selectItem('ann', ann.id, false);
        $('ed-prop-text').focus();
        return;
      }

      if (ed.tool === 'step') {
        pushUndo();
        const ann = {
          id: uid('ann'),
          kind: 'step',
          x: nx,
          y: ny,
          stepNum: ed.stepCounter++,
          color: $('ed-prop-color').value || '#ef4444',
          start: defStart,
          end: defEnd,
        };
        ed.anns.push(ann);
        selectItem('ann', ann.id, false);
        return;
      }

      if (ed.tool === 'blur') {
        ed.dragging = {
          mode: 'draw-blur',
          sx: nx,
          sy: ny,
          draft: {
            group: 'blur',
            x: nx, y: ny, w: 0.01, h: 0.01,
            style: $('ed-prop-blur-style').value || 'blur',
            strength: parseInt($('ed-prop-blur-strength').value, 10) || 60,
            start: defStart,
            end: Math.min(ed.duration, defStart + 6),
          },
        };
        return;
      }

      // arrow / rect / ellipse / highlight
      ed.dragging = {
        mode: 'draw-ann',
        draft: {
          group: 'ann',
          id: uid('ann'),
          kind: ed.tool,
          x: nx, y: ny, x2: nx, y2: ny,
          color: $('ed-prop-color').value || '#ef4444',
          start: defStart,
          end: defEnd,
        },
      };
    });

    window.addEventListener('mousemove', (e) => {
      if (!ed.dragging) return;
      const d = ed.dragging;
      if (d.mode === 'trim-in' || d.mode === 'trim-out' || d.mode === 'scrub') {
        const rr = ruler.getBoundingClientRect();
        const ratio = clamp((e.clientX - rr.left) / Math.max(1, rr.width), 0, 1);
        const sec = ratio * ed.duration;
        if (d.mode === 'trim-in') {
          ed.trimStart = clamp(sec, 0, Math.max(0, ed.trimEnd - 0.2));
          vid.currentTime = ed.trimStart;
          renderTimeline();
        } else if (d.mode === 'trim-out') {
          ed.trimEnd = clamp(sec, Math.min(ed.duration, ed.trimStart + 0.2), ed.duration);
          vid.currentTime = ed.trimEnd;
          renderTimeline();
        } else {
          vid.currentTime = sec;
          updateClockAndPlayhead();
        }
        return;
      }

      const { nx, ny } = getNorm(e);
      if (d.mode === 'move-ann') {
        const dx = nx - d.ox, dy = ny - d.oy;
        d.item.x = clamp(d.init.x + dx, 0, 0.98);
        d.item.y = clamp(d.init.y + dy, 0, 0.98);
        if (typeof d.init.x2 === 'number') {
          d.item.x2 = clamp(d.init.x2 + dx, 0, 0.99);
          d.item.y2 = clamp(d.init.y2 + dy, 0, 0.99);
        }
        renderEditorCanvas();
      } else if (d.mode === 'move-blur') {
        d.item.x = clamp(d.init.x + (nx - d.ox), 0, Math.max(0, 1 - d.item.w));
        d.item.y = clamp(d.init.y + (ny - d.oy), 0, Math.max(0, 1 - d.item.h));
        renderEditorCanvas();
      } else if (d.mode === 'draw-blur') {
        d.draft.x = Math.min(d.sx, nx);
        d.draft.y = Math.min(d.sy, ny);
        d.draft.w = Math.max(0.02, Math.abs(nx - d.sx));
        d.draft.h = Math.max(0.02, Math.abs(ny - d.sy));
        renderEditorCanvas();
      } else if (d.mode === 'draw-ann') {
        d.draft.x2 = nx;
        d.draft.y2 = ny;
        renderEditorCanvas();
      }
    });

    window.addEventListener('mouseup', () => {
      if (!ed.dragging) return;
      const d = ed.dragging;
      ed.dragging = null;
      if (d.mode === 'draw-blur' && d.draft.w >= 0.02 && d.draft.h >= 0.02) {
        pushUndo();
        const b = { id: uid('bl'), x: d.draft.x, y: d.draft.y, w: d.draft.w, h: d.draft.h, style: d.draft.style, strength: d.draft.strength, start: d.draft.start, end: d.draft.end };
        ed.blurs.push(b);
        selectItem('blur', b.id, false);
      } else if (d.mode === 'draw-ann') {
        const dist = Math.hypot(d.draft.x2 - d.draft.x, d.draft.y2 - d.draft.y);
        if (dist >= 0.015) {
          pushUndo();
          const { group: _g, ...ann } = d.draft;
          ed.anns.push(ann);
          selectItem('ann', ann.id, false);
        }
      }
      renderEditorCanvas();
    });

    // 时间轴首尾拖拽与点击跳转
    $('ed-handle-in').addEventListener('mousedown', (e) => { e.stopPropagation(); pushUndo(); ed.dragging = { mode: 'trim-in' }; });
    $('ed-handle-out').addEventListener('mousedown', (e) => { e.stopPropagation(); pushUndo(); ed.dragging = { mode: 'trim-out' }; });
    ruler.addEventListener('mousedown', (e) => {
      if (e.target.closest('.vkd-ed-seg') || e.target.closest('.vkd-ed-trim-handle')) return;
      const rr = ruler.getBoundingClientRect();
      const ratio = clamp((e.clientX - rr.left) / Math.max(1, rr.width), 0, 1);
      vid.currentTime = ratio * ed.duration;
      updateClockAndPlayhead();
      ed.dragging = { mode: 'scrub' };
    });

    // 导出模式与按钮
    document.querySelectorAll('#ed-export-mode-group .vkd-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        ed.exportMode = btn.dataset.expMode;
        document.querySelectorAll('#ed-export-mode-group .vkd-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
        $('ed-gif-opts').style.display = ed.exportMode === 'gif' ? 'flex' : 'none';
      });
    });

    $('ed-btn-export').addEventListener('click', runExport);
    $('ed-btn-stop-export').addEventListener('click', async () => {
      if (ed.exportJobId) await api('video/editor-cancel', { jobId: ed.exportJobId }).catch(() => { });
    });
    $('ed-btn-play-out').addEventListener('click', () => { if (ed.lastExportPath) window.electronAPI?.openPath?.(ed.lastExportPath); });
    $('ed-btn-reveal-out').addEventListener('click', () => { if (ed.lastExportPath) window.electronAPI?.showItemInFolder?.(ed.lastExportPath); });
    $('ed-btn-send-compress').addEventListener('click', () => {
      if (!ed.lastExportPath) return;
      B.switchMainPanel('compress');
      B.enqueueCompressFiles?.([ed.lastExportPath]);
    });

    // 空格键播控（仅在录后快编活跃且未聚焦输入框时生效）
    window.addEventListener('keydown', (e) => {
      if (B.state.panel !== 'recorder' || recState.view !== 'editor' || !ed.filepath) return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.code === 'Space') {
        e.preventDefault();
        $('ed-btn-play').click();
      } else if (e.key === 'Delete' && ed.selected) {
        $('ed-prop-delete').click();
      }
    });
  }

  let initialized = false;
  async function onRecorderPanelOpen() {
    if (!initialized) {
      initialized = true;
      await Promise.all([loadSources(), loadMediaDevices(), loadRecoverableAndHistory()]);
    } else {
      loadRecoverableAndHistory();
    }
  }

  window._vkdOnRecorderPanelOpen = onRecorderPanelOpen;
  window._vkdOpenQuickEditor = openQuickEditor;
  window._vkdRecorderController = {
    startRecording,
    stopRecording,
    togglePauseRecording,
    setOutputDir: (dir) => { recState.outputDir = dir; if ($('rec-output-dir')) $('rec-output-dir').value = dir; },
    getState: () => ({
      recording: recState.recording,
      paused: recState.paused,
      writtenBytes: recState.writtenBytes,
      view: recState.view,
      editorFile: ed.filepath,
      editorDuration: ed.duration,
      lastExportPath: ed.lastExportPath,
    }),
    runExport,
    setExportMode: (m) => { ed.exportMode = m; },
    addTestEdits: () => {
      ed.blurs.push({ id: uid('bl'), x: 0.1, y: 0.1, w: 0.25, h: 0.2, style: 'mosaic', strength: 65, start: 0, end: ed.duration });
      ed.anns.push({ id: uid('ann'), kind: 'step', x: 0.3, y: 0.3, stepNum: 1, color: '#ef4444', start: 0, end: ed.duration });
      ed.anns.push({ id: uid('ann'), kind: 'text', x: 0.35, y: 0.3, text: '真机实测标注', color: '#38bdf8', fontSize: 28, start: 0, end: ed.duration });
    },
  };

  function boot() {
    if (!$('panel-recorder')) return;
    bindRecorderEvents();
    bindEditorEvents();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
