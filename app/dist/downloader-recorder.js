'use strict';
/**
 * 视频工具箱 · 商业级录屏快编工作室前端控制器 (v3.3.0)
 * - 丝滑录屏：先预热流 → 屏幕正中央圆环倒计时 → 0ms 无缝开录；
 *   全屏无特效自动启用零拷贝原生直通（60fps 极低 CPU），需合成时采用 rVFC 帧同步 + H.264/VP8 优先；
 *   内置零驱动实时本地变声 AudioWorklet（男声/大叔/女声/少女/机械电音/自定义音调，原声永不落盘）
 * - 商业级 NLE 四区快编：满屏 100vh 布局、真实胶片缩略图多轨可拖拽时间轴、
 *   实时像素级打码/马赛克/聚光灯预览、8 点缩放手柄、画面裁剪、变速、音量淡入淡出、BGM 混音、
 *   人声变声、9:16 竖屏毛玻璃包装、片头标题页、当前帧截图 PNG 与一键导出 MP4/GIF/MP3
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

  // ==================== 实时变声参数与 AudioWorklet 管线 ====================
  // 按「我的原声」自动匹配参数：semi=音高半音，formant=共振峰（嗓音音色）比例，robotHz=机器人单调基频
  const VOICE_TARGETS = {
    mature_male:   { eq: 'male',   male: { semi: -2.0, formant: 0.92 }, female: { semi: -7.0, formant: 0.82 } },
    young_male:    { eq: 'male',   male: { semi: 1.5,  formant: 1.04 }, female: { semi: -5.0, formant: 0.87 } },
    gentle_female: { eq: 'female', male: { semi: 5.0,  formant: 1.15 }, female: { semi: -1.0, formant: 0.96 } },
    sweet_girl:    { eq: 'female', male: { semi: 7.0,  formant: 1.19 }, female: { semi: 2.0,  formant: 1.07 } },
    robot:         { eq: 'robot',  male: { semi: 0, formant: 1.0, robotHz: 110 }, female: { semi: 0, formant: 1.0, robotHz: 180 } },
  };
  // 温和 EQ（±2dB 级别，只做润色不做重塑）
  const VOICE_EQ = {
    male:   { lowF: 150, lowG: 2.0,  midF: 2800, midG: -1.0, highF: 7000, highG: -1.5 },
    female: { lowF: 180, lowG: -2.5, midF: 3000, midG: 2.0,  highF: 8500, highG: 1.5 },
    robot:  { lowF: 160, lowG: -1.0, midF: 1500, midG: 3.0,  highF: 6000, highG: -2.0 },
    flat:   { lowF: 160, lowG: 0,    midF: 2500, midG: 0,    highF: 7000, highG: 0 },
  };

  function getVoiceOrigin() {
    return $('rec-voice-origin')?.value === 'female' ? 'female' : 'male';
  }

  function getSelectedVoiceConfig() {
    const preset = $('rec-voice-preset')?.value || 'none';
    if (preset === 'none') return { preset, semi: 0, formant: 1, robotHz: 0, eq: 'flat' };
    if (preset === 'custom') {
      const semi = clamp(parseFloat($('rec-voice-semitones')?.value) || 0, -12, 12);
      const formant = clamp(1 + (parseFloat($('rec-voice-formant')?.value) || 0) / 100, 0.75, 1.35);
      return { preset, semi, formant, robotHz: 0, eq: formant > 1.03 ? 'female' : (formant < 0.97 ? 'male' : 'flat') };
    }
    const t = VOICE_TARGETS[preset];
    if (!t) return { preset: 'none', semi: 0, formant: 1, robotHz: 0, eq: 'flat' };
    const p = t[getVoiceOrigin()];
    return { preset, semi: p.semi, formant: p.formant, robotHz: p.robotHz || 0, eq: t.eq };
  }

  function isVoiceChangeActive(cfg) {
    return !!cfg && cfg.preset !== 'none' && (Math.abs(cfg.semi) >= 0.05 || Math.abs(cfg.formant - 1) >= 0.005 || cfg.robotHz > 0);
  }

  const voiceWorkletLoaded = new WeakSet();
  /**
   * 处理链：麦克风 → 80Hz 低切 → PSOLA 变声（音高+共振峰独立）→ 温和 EQ → 轻压缩 → 输出
   * 安全底线：变声引擎加载失败时直接报错中止，绝不静默回退为原声录制
   */
  async function attachVoiceShifter(ctx, sourceNode, destinationNode, cfg) {
    if (!isVoiceChangeActive(cfg)) {
      sourceNode.connect(destinationNode);
      return;
    }
    if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') {
      throw new Error('当前环境不支持变声引擎，为保护原声已取消');
    }
    try {
      if (!voiceWorkletLoaded.has(ctx)) {
        await ctx.audioWorklet.addModule('./voice-shifter-worklet.js');
        voiceWorkletLoaded.add(ctx);
      }
    } catch (err) {
      throw new Error('变声引擎加载失败，为保护原声已取消：' + (err?.message || err));
    }
    const shifterNode = new AudioWorkletNode(ctx, 'voice-shifter-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      parameterData: {
        pitchRatio: Math.pow(2, cfg.semi / 12),
        formantRatio: cfg.formant,
        robotHz: cfg.robotHz || 0,
      },
    });

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 80;
    hp.Q.value = 0.707;

    const eqCfg = VOICE_EQ[cfg.eq] || VOICE_EQ.flat;
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = eqCfg.lowF;
    low.gain.value = eqCfg.lowG;
    const mid = ctx.createBiquadFilter();
    mid.type = 'peaking';
    mid.frequency.value = eqCfg.midF;
    mid.Q.value = 1.0;
    mid.gain.value = eqCfg.midG;
    const high = ctx.createBiquadFilter();
    high.type = 'highshelf';
    high.frequency.value = eqCfg.highF;
    high.gain.value = eqCfg.highG;

    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -22;
    comp.knee.value = 8;
    comp.ratio.value = 3;
    comp.attack.value = 0.004;
    comp.release.value = 0.2;

    sourceNode.connect(hp);
    hp.connect(shifterNode);
    shifterNode.connect(low);
    low.connect(mid);
    mid.connect(high);
    high.connect(comp);
    comp.connect(destinationNode);
  }

  let voicePreviewBusy = false;
  async function previewVoiceChanger() {
    if (voicePreviewBusy) return;
    const cfg = getSelectedVoiceConfig();
    if (!isVoiceChangeActive(cfg)) {
      toast('请先选择一种变声效果（如成熟男声 / 温柔女声）再试听', 'info');
      return;
    }
    const btn = $('rec-voice-preview-btn');
    voicePreviewBusy = true;
    btn.disabled = true;
    let stream = null;
    let ctx = null;
    try {
      const micId = $('rec-mic-device')?.value || '';
      stream = await navigator.mediaDevices.getUserMedia({
        audio: micId ? { deviceId: { exact: micId }, echoCancellation: true, noiseSuppression: true } : { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      ctx = new AudioContext();
      if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { } }
      const dest = ctx.createMediaStreamDestination();
      await attachVoiceShifter(ctx, ctx.createMediaStreamSource(stream), dest, cfg);
      const mr = new MediaRecorder(dest.stream);
      const chunks = [];
      mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
      btn.textContent = '请说话 3s…';
      mr.start();
      await new Promise(r => setTimeout(r, 3000));
      await new Promise(r => {
        mr.addEventListener('stop', r, { once: true });
        try { mr.stop(); } catch { r(); }
      });
      stream.getTracks().forEach(t => t.stop());
      stream = null;
      const blob = new Blob(chunks, { type: mr.mimeType || 'audio/webm' });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      btn.textContent = '试听回放中…';
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play().catch(() => {});
      await new Promise(r => setTimeout(r, 3100));
    } catch (err) {
      toast('试听变声失败：' + (err?.message || err), 'error');
    } finally {
      if (stream) { try { stream.getTracks().forEach(t => t.stop()); } catch { } }
      if (ctx) { try { ctx.close(); } catch { } }
      btn.textContent = '🎧 试听3秒';
      btn.disabled = false;
      voicePreviewBusy = false;
    }
  }

  // ==================== 子视图切换 ====================
  const recState = {
    view: 'record',
    mode: 'fullscreen',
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
    rvfcHandle: null,
    rafRenderId: 0,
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
    const isEd = recState.view === 'editor';
    $('rec-sub-record').style.display = isEd ? 'none' : '';
    $('rec-sub-editor').style.display = isEd ? 'flex' : 'none';
    $('rec-tab-record').classList.toggle('active', !isEd);
    $('rec-tab-editor').classList.toggle('active', isEd);
    $('panel-recorder')?.classList.toggle('is-editor-active', isEd);
    window.electronAPI?.recorderSetEditorWindowMode?.(isEd && !!ed.filepath);
    if (!isEd) document.body.classList.remove('editor-fullscreen');
    if (isEd) {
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

  function isSafeImageDataUrl(raw) {
    return typeof raw === 'string' && /^data:image\/(?:png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(raw);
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
        ${isSafeImageDataUrl(w.thumbnail) ? `<img src="${escapeHtml(w.thumbnail)}" alt="">` : '<div style="height:74px;background:#0f172a;border-radius:5px;"></div>'}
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
          <div class="vkd-muted">${it.duration ? fmtClock(it.duration) + ' · ' : ''}${Number(it.width) > 0 && Number(it.height) > 0 ? `${Math.round(Number(it.width))}×${Math.round(Number(it.height))} · ` : ''}${formatBytes(it.filesize || 0)}</div>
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
    if (recState.rafRenderId) { cancelAnimationFrame(recState.rafRenderId); recState.rafRenderId = 0; }
    recState.rvfcHandle = null;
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

    const startBtn = $('rec-btn-start');
    startBtn.disabled = true;
    try {
      const fps = parseInt($('rec-fps').value, 10) || 30;
      const quality = $('rec-quality').value || 'balanced';
      const audioFormat = $('rec-audio-only-fmt').value || 'mp3';
      const enableWebcam = !isAudioOnly && $('rec-webcam-enable').checked;
      const enableRing = !isAudioOnly && $('rec-cursor-ring').checked;
      const enableF5 = !isAudioOnly && $('rec-enable-f5').checked;
      const enableF6 = !isAudioOnly && $('rec-enable-f6').checked;
      const countdown = parseInt($('rec-countdown').value, 10) || 0;
      const targetDisplayId = String(captureRegion?.displayId || display.id || '');
      const voiceCfg = getSelectedVoiceConfig();
      const voiceTarget = $('rec-voice-target')?.value || 'mic';
      const applyVoice = isVoiceChangeActive(voiceCfg);

      // 关键丝滑优化：先预热媒体采集流，再跑屏幕正中央大字倒计时！倒计时归零瞬间 0ms 开录
      $('rec-ready-status').textContent = '正在预热采集源…';

      // 1) 获取桌面/系统音频流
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
            audio: micId ? { deviceId: { exact: micId }, echoCancellation: true, noiseSuppression: true } : { echoCancellation: true, noiseSuppression: true },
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

      // 4) 屏幕正中央醒目倒计时浮窗（支持 Esc 取消，关闭后再起录，绝不入画）
      if (countdown > 0 && window.electronAPI?.recorderRunCountdown) {
        $('rec-ready-status').textContent = `倒计时 ${countdown} 秒后开始…`;
        const cdRes = await window.electronAPI.recorderRunCountdown({
          seconds: countdown,
          displayId: targetDisplayId,
          label: isAudioOnly ? '准备开始录音' : (applyVoice ? '准备开录（已开启实时变声）' : '准备开始录制'),
        });
        if (cdRes?.canceled) {
          stopAllMediaHandles();
          $('rec-ready-status').textContent = '已取消录制';
          return;
        }
      }

      // 5) 混音与实时本地变声管线（变声后原声绝不写入磁盘！）
      const mixedAudioTracks = [];
      const sysAudioTracks = displayStream ? displayStream.getAudioTracks() : [];
      const micAudioTracks = micStream ? micStream.getAudioTracks() : [];
      const needAudioGraph = (sysAudioTracks.length && micAudioTracks.length)
        || (applyVoice && (micAudioTracks.length || (voiceTarget === 'both' && sysAudioTracks.length)));

      if (needAudioGraph) {
        const ctx = new AudioContext();
        recState.audioCtx = ctx;
        if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { } }
        const dest = ctx.createMediaStreamDestination();
        if (sysAudioTracks.length) {
          const sysNode = ctx.createMediaStreamSource(new MediaStream(sysAudioTracks));
          if (applyVoice && voiceTarget === 'both') await attachVoiceShifter(ctx, sysNode, dest, voiceCfg);
          else sysNode.connect(dest);
        }
        if (micAudioTracks.length) {
          const micNode = ctx.createMediaStreamSource(new MediaStream(micAudioTracks));
          if (applyVoice) await attachVoiceShifter(ctx, micNode, dest, voiceCfg);
          else micNode.connect(dest);
        }
        mixedAudioTracks.push(...dest.stream.getAudioTracks());
      } else if (sysAudioTracks.length) {
        mixedAudioTracks.push(sysAudioTracks[0]);
      } else if (micAudioTracks.length) {
        mixedAudioTracks.push(micAudioTracks[0]);
      }

      // 6) 视频管线：智能零拷贝直通 vs rVFC 帧同步画布合成
      let finalStream = null;
      let startRenderLoop = null;
      const needCanvasCompose = !isAudioOnly && (
        !!captureRegion
        || mode === 'window'
        || !!webcamVideo
        || enableRing
        || enableF5
      );

      if (isAudioOnly) {
        if (!mixedAudioTracks.length) throw new Error('未获取到有效音频轨道');
        finalStream = new MediaStream(mixedAudioTracks);
      } else if (!needCanvasCompose) {
        // 零拷贝原生直通（60fps 丝滑且几乎零 CPU 占用！）
        finalStream = new MediaStream([...displayStream.getVideoTracks(), ...mixedAudioTracks]);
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
        const compCtx = compCanvas.getContext('2d', { alpha: false, desynchronized: true });
        const camPos = $('rec-webcam-pos').value || 'br';
        const camShape = $('rec-webcam-shape').value || 'round';
        const ringColor = $('rec-ring-color').value || '#facc15';

        recState.zoomActive = false;
        recState.zoomLevel = 1;
        recState.followPos = captureRegion ? { x: captureRegion.x, y: captureRegion.y } : { x: 0, y: 0 };
        let lastOverlayPush = 0;

        const drawFrame = () => {
          const hasLiveFrame = srcVideo.readyState >= 2 && srcVideo.videoWidth > 0 && srcVideo.videoHeight > 0;
          const curSrcW = hasLiveFrame ? srcVideo.videoWidth : initSrcW;
          const curSrcH = hasLiveFrame ? srcVideo.videoHeight : initSrcH;

          if (!hasLiveFrame) {
            compCtx.fillStyle = '#0f172a';
            compCtx.fillRect(0, 0, outW, outH);
          } else if (isWindowMode) {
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
            compCtx.drawImage(srcVideo, sx, sy, sw, sh, Math.round((outW - dw) / 2), Math.round((outH - dh) / 2), dw, dh);
          } else {
            const scaleX = curSrcW / dW;
            const scaleY = curSrcH / dH;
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

            if (enableRing) {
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
                compCtx.globalAlpha = 0.85;
                compCtx.lineWidth = Math.max(2, Math.round(2.5 * (outW / 1280)));
                compCtx.strokeStyle = ringColor;
                compCtx.stroke();
                compCtx.restore();
              }
            }
          }

          if (webcamVideo && webcamVideo.videoWidth > 0) {
            const pad = Math.round(Math.min(outW, outH) * 0.025);
            const pipW = Math.round(Math.min(outW * 0.22, 320));
            const pipH = camShape === 'circle' ? pipW : Math.round((pipW * webcamVideo.videoHeight) / webcamVideo.videoWidth);
            const px = (camPos === 'tr' || camPos === 'br') ? outW - pipW - pad : pad;
            const py = (camPos === 'bl' || camPos === 'br') ? outH - pipH - pad : pad;
            compCtx.save();
            compCtx.beginPath();
            if (camShape === 'circle') compCtx.arc(px + pipW / 2, py + pipH / 2, pipW / 2, 0, Math.PI * 2);
            else compCtx.roundRect(px, py, pipW, pipH, 14);
            compCtx.clip();
            compCtx.drawImage(webcamVideo, px, py, pipW, pipH);
            compCtx.restore();
            compCtx.save();
            compCtx.strokeStyle = 'rgba(255,255,255,0.78)';
            compCtx.lineWidth = 3;
            compCtx.beginPath();
            if (camShape === 'circle') compCtx.arc(px + pipW / 2, py + pipH / 2, pipW / 2, 0, Math.PI * 2);
            else compCtx.roundRect(px, py, pipW, pipH, 14);
            compCtx.stroke();
            compCtx.restore();
          }
        };

        drawFrame();
        const canvasStream = compCanvas.captureStream(fps);
        recState.activeStreams.push(canvasStream);
        finalStream = new MediaStream([...canvasStream.getVideoTracks(), ...mixedAudioTracks]);

        // 采用 rVFC / 间隔兜底保持最小化与前台双丝滑
        startRenderLoop = () => {
          const minInterval = Math.max(14, Math.round(1000 / fps));
          let lastPaint = 0;
          const scheduleInterval = () => {
            if (recState.compTimer) return;
            recState.compTimer = setInterval(() => {
              if (!recState.recording || recState.paused) return;
              const now = performance.now();
              if (now - lastPaint >= minInterval - 2) {
                lastPaint = now;
                drawFrame();
              }
            }, minInterval);
          };
          if (typeof srcVideo.requestVideoFrameCallback === 'function') {
            const onFrame = () => {
              if (!recState.recording) return;
              if (!recState.paused) {
                lastPaint = performance.now();
                drawFrame();
              }
              recState.rvfcHandle = srcVideo.requestVideoFrameCallback(onFrame);
            };
            recState.rvfcHandle = srcVideo.requestVideoFrameCallback(onFrame);
          }
          // 辅以轻量心跳定时（保障静止画面光标光环与最小化录制不断帧）
          scheduleInterval();
        };
      }

      // 7) 创建主进程流式暂存会话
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

      // 8) 编解码器优先顺序：优先低 CPU 耗用的硬件友好 H.264 / VP8，再兜底 VP9
      const hasAudioTrack = finalStream.getAudioTracks().length > 0;
      const mimeCandidates = isAudioOnly
        ? ['audio/webm;codecs=opus', 'audio/webm']
        : (hasAudioTrack
          ? ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
          : ['video/webm;codecs=h264', 'video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm']);
      const mimeType = mimeCandidates.find(m => MediaRecorder.isTypeSupported(m)) || '';
      const bitrate = quality === 'high' ? 8000000 : (quality === 'compact' ? 2400000 : 4800000);
      const mr = new MediaRecorder(finalStream, {
        ...(mimeType ? { mimeType } : {}),
        ...(isAudioOnly
          ? { audioBitsPerSecond: 192000 }
          : { videoBitsPerSecond: bitrate, ...(hasAudioTrack ? { audioBitsPerSecond: 160000 } : {}) }),
      });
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

      const needCursorPump = !isAudioOnly && (enableRing || enableF5 || !!captureRegion?.followMouse);
      await window.electronAPI.recorderStartUi({
        displayId: targetDisplayId,
        region: captureRegion,
        audioOnly: isAudioOnly,
        showBorder: mode === 'region' || mode === 'fixed',
        showCursorRing: enableRing,
        ringColor: $('rec-ring-color').value || '#facc15',
        enableF5Zoom: enableF5,
        enableF6Draw: enableF6,
        needCursorPump,
      });

      if (typeof startRenderLoop === 'function') startRenderLoop();
      mr.start(1000);

      recState.clockTimer = setInterval(() => {
        const elapsed = recState.paused
          ? (recState.pauseStartMs - recState.startedAt - recState.pausedAccumMs)
          : (Date.now() - recState.startedAt - recState.pausedAccumMs);
        $('rec-live-timer').textContent = fmtHMS(elapsed);
        $('rec-live-bytes').textContent = formatBytes(recState.writtenBytes);
      }, 250);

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
    if (!fromToolbar) window.electronAPI?.recorderSetPaused?.(recState.paused);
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

  // ==================== 二、商业级四区 NLE 录后快编工作室（对标 CleanShot X + 剪映 + LosslessCut） ====================
  const ed = {
    filepath: '',
    meta: null,
    duration: 0,
    trimStart: 0,
    trimEnd: 0,
    clips: [], // [{ id, start, end, speed, muted, deleted }] 剪映式剃刀分段切片
    cuts: [],  // 附加红色废片删减区间（与 clips 共同生效）
    blurs: [],
    spotlights: [],
    zooms: [],
    anns: [],
    crop: null, // { x, y, w, h } 0..1 归一化视口
    cropDraft: null,
    cropRatio: 'free', // 'free' | '16:9' | '9:16' | '4:3' | '1:1'
    playbackSpeed: 1,
    audioVolume: 1,
    muteAudio: false,
    audioFadeIn: 0,
    audioFadeOut: 0,
    bgmPath: '',
    bgmVolume: 0.25,
    outputPreset: 'source',
    voicePreset: 'none',
    voiceOrigin: 'male',
    defaultColor: '#ef4444',
    defaultStroke: 4.5,
    defaultFontSize: 28,
    stepCounter: 1,
    tool: 'select',
    pinnedTool: '', // 双击左侧工具可锁定连续绘制 📌
    insTab: 'props',
    selected: null, // { group: 'clip'|'cut'|'blur'|'spot'|'zoom'|'ann', id }
    hovered: null,  // { group, id } 悬停高亮反馈
    inlineEditingId: '',
    pendingKeycapPos: null,
    pendingKeycapEditId: '',
    snapGuides: { x: null, y: null }, // 画布磁吸居中/对齐辅助线
    tlZoom: 1,
    tlSnap: true,
    waveformPeaks: [],
    waveformHasAudio: false,
    stageW: 640,
    stageH: 360,
    vidOffsetLeft: 0,
    vidOffsetTop: 0,
    vidFullW: 640,
    vidFullH: 360,
    shuttleRate: 0,
    seekInFlight: false,
    pendingSeekSec: null,
    undoStack: [],
    redoStack: [],
    exportMode: 'mp4',
    exportJobId: '',
    lastExportPath: '',
    dragging: null,
    rafId: 0,
    filmstripToken: 0,
    waveformToken: 0,
  };

  function snapshotState() {
    return JSON.stringify({
      trimStart: ed.trimStart,
      trimEnd: ed.trimEnd,
      clips: ed.clips,
      cuts: ed.cuts,
      blurs: ed.blurs,
      spotlights: ed.spotlights,
      zooms: ed.zooms,
      anns: ed.anns,
      crop: ed.crop,
      stepCounter: ed.stepCounter,
    });
  }

  function restoreSnapshot(raw) {
    const snap = JSON.parse(raw);
    ed.trimStart = snap.trimStart;
    ed.trimEnd = snap.trimEnd;
    ed.clips = Array.isArray(snap.clips) && snap.clips.length
      ? snap.clips
      : [{ id: uid('clip'), start: 0, end: ed.duration, speed: 1, muted: false, deleted: false }];
    ed.cuts = snap.cuts || [];
    ed.blurs = snap.blurs || [];
    ed.spotlights = snap.spotlights || [];
    ed.zooms = snap.zooms || [];
    ed.anns = snap.anns || [];
    ed.crop = snap.crop || null;
    ed.stepCounter = snap.stepCounter || 1;
    ed.selected = null;
    closeInlineTextEditor(false);
    syncEditorCanvasSize();
    renderTimeline();
    syncPropBar();
    renderEditorCanvas();
    updateFloatBar();
    refreshLosslessHint();
  }

  function pushUndo() {
    ed.undoStack.push(snapshotState());
    if (ed.undoStack.length > 50) ed.undoStack.shift();
    ed.redoStack = [];
  }

  function popUndo() {
    if (!ed.undoStack.length) { toast('没有可撤销的操作', 'info'); return; }
    closeInlineTextEditor(true);
    ed.redoStack.push(snapshotState());
    restoreSnapshot(ed.undoStack.pop());
  }

  function popRedo() {
    if (!ed.redoStack.length) { toast('没有可重做的操作', 'info'); return; }
    closeInlineTextEditor(true);
    ed.undoStack.push(snapshotState());
    restoreSnapshot(ed.redoStack.pop());
  }

  // 当裁剪视口变更时，将已有打码/聚光灯/缩放/标注坐标平滑换算至新视口，确保画面像素 100% 锁定不偏移
  function remapAllCoordsBetweenCrops(oldCrop, newCrop) {
    const oc = (oldCrop && (oldCrop.w < 0.999 || oldCrop.h < 0.999)) ? oldCrop : { x: 0, y: 0, w: 1, h: 1 };
    const nc = (newCrop && (newCrop.w < 0.999 || newCrop.h < 0.999)) ? newCrop : { x: 0, y: 0, w: 1, h: 1 };
    if (Math.abs(oc.x - nc.x) < 1e-4 && Math.abs(oc.y - nc.y) < 1e-4 && Math.abs(oc.w - nc.w) < 1e-4 && Math.abs(oc.h - nc.h) < 1e-4) return;
    const mapX = (x) => clamp((oc.x + x * oc.w - nc.x) / Math.max(0.02, nc.w), -0.2, 1.2);
    const mapY = (y) => clamp((oc.y + y * oc.h - nc.y) / Math.max(0.02, nc.h), -0.2, 1.2);
    const mapW = (w) => clamp((w * oc.w) / Math.max(0.02, nc.w), 0.01, 1);
    const mapH = (h) => clamp((h * oc.h) / Math.max(0.02, nc.h), 0.01, 1);

    for (const b of ed.blurs) {
      b.x = clamp(mapX(b.x), 0, 0.98); b.y = clamp(mapY(b.y), 0, 0.98);
      b.w = Math.min(1 - b.x, mapW(b.w)); b.h = Math.min(1 - b.y, mapH(b.h));
    }
    for (const s of ed.spotlights) {
      s.x = clamp(mapX(s.x), 0, 0.98); s.y = clamp(mapY(s.y), 0, 0.98);
      s.w = Math.min(1 - s.x, mapW(s.w)); s.h = Math.min(1 - s.y, mapH(s.h));
    }
    for (const z of ed.zooms) {
      z.cx = clamp(mapX(z.cx), 0.05, 0.95); z.cy = clamp(mapY(z.cy), 0.05, 0.95);
    }
    for (const a of ed.anns) {
      if (typeof a.x === 'number') a.x = clamp(mapX(a.x), 0, 0.99);
      if (typeof a.y === 'number') a.y = clamp(mapY(a.y), 0, 0.99);
      if (typeof a.x2 === 'number') a.x2 = clamp(mapX(a.x2), 0, 0.995);
      if (typeof a.y2 === 'number') a.y2 = clamp(mapY(a.y2), 0, 0.995);
      if (typeof a.cx === 'number') a.cx = clamp(mapX(a.cx), -0.1, 1.1);
      if (typeof a.cy === 'number') a.cy = clamp(mapY(a.cy), -0.1, 1.1);
      if (typeof a.tx === 'number') a.tx = clamp(mapX(a.tx), 0, 1);
      if (typeof a.ty === 'number') a.ty = clamp(mapY(a.ty), 0, 1);
      if (Array.isArray(a.pts)) {
        a.pts = a.pts.map(pt => [clamp(mapX(pt[0]), 0, 1), clamp(mapY(pt[1]), 0, 1)]);
      }
    }
  }

  function switchInspectorTab(tab) {
    ed.insTab = ['props', 'media', 'export'].includes(tab) ? tab : 'props';
    document.querySelectorAll('.vkd-ins-tab').forEach(b => b.classList.toggle('active', b.dataset.insTab === ed.insTab));
    $('ed-ins-props').style.display = ed.insTab === 'props' ? 'flex' : 'none';
    $('ed-ins-media').style.display = ed.insTab === 'media' ? 'flex' : 'none';
    $('ed-ins-export').style.display = ed.insTab === 'export' ? 'flex' : 'none';
    if (ed.insTab === 'export') refreshLosslessHint();
  }

  function setActiveTool(tool, { keepSelection = false } = {}) {
    closeInlineTextEditor(true);
    closeKeycapPopover();
    const prevTool = ed.tool;
    ed.tool = tool || 'select';
    if (ed.tool === 'select') ed.pinnedTool = '';
    if (!keepSelection) ed.selected = null;
    ed.hovered = null;

    document.querySelectorAll('#ed-tool-ribbon .vkd-rail-btn[data-ed-tool]').forEach(b => {
      b.classList.toggle('active', b.dataset.edTool === ed.tool);
      b.classList.toggle('pinned', !!ed.pinnedTool && b.dataset.edTool === ed.pinnedTool);
    });
    const canvas = $('ed-canvas');
    if (canvas) canvas.style.cursor = ed.tool === 'select' ? 'default' : (ed.tool === 'text' ? 'text' : 'crosshair');
    const cropBar = $('ed-crop-bar');
    if (cropBar) cropBar.style.display = ed.tool === 'crop' ? 'flex' : 'none';
    if (ed.tool === 'crop') {
      ed.cropDraft = ed.crop ? { ...ed.crop } : { x: 0.06, y: 0.06, w: 0.88, h: 0.88 };
      updateCropReadout();
    }
    if (prevTool === 'crop' || ed.tool === 'crop') {
      syncEditorCanvasSize();
    }
    syncPropBar();
    renderTimeline();
    renderEditorCanvas();
    updateFloatBar();
  }

  // 画完一个图形后自动切回「选择」并选中新对象（除非用户双击锁定了连续绘制 📌 或步骤圆标工具）
  function autoReturnToSelectAfterCreate(group, id) {
    ed.selected = { group, id };
    if (ed.pinnedTool === ed.tool || ed.tool === 'step') {
      switchInspectorTab('props');
      syncPropBar();
      renderTimeline();
      renderEditorCanvas();
      updateFloatBar();
    } else {
      setActiveTool('select', { keepSelection: true });
    }
    refreshLosslessHint();
  }

  function applyCropAspectRatio(ratioKey) {
    ed.cropRatio = ratioKey || 'free';
    document.querySelectorAll('#ed-crop-ratios [data-crop-ratio]').forEach(b => {
      b.classList.toggle('active', b.dataset.cropRatio === ed.cropRatio);
    });
    if (ed.cropRatio === 'free' || !ed.meta) { updateCropReadout(); renderEditorCanvas(); return; }
    const [rw, rh] = ed.cropRatio.split(':').map(Number);
    if (!rw || !rh) return;
    const srcAspect = (ed.meta.width || 1280) / Math.max(1, ed.meta.height || 720);
    const targetNormRatio = (rw / rh) / srcAspect; // w / h in normalized coords
    const cur = ed.cropDraft || { x: 0.05, y: 0.05, w: 0.9, h: 0.9 };
    const cx = cur.x + cur.w / 2;
    const cy = cur.y + cur.h / 2;
    let nw = Math.min(0.92, cur.w);
    let nh = nw / targetNormRatio;
    if (nh > 0.92) { nh = 0.92; nw = nh * targetNormRatio; }
    if (nw > 0.96) { nw = 0.96; nh = nw / targetNormRatio; }
    ed.cropDraft = {
      x: clamp(cx - nw / 2, 0, Math.max(0, 1 - nw)),
      y: clamp(cy - nh / 2, 0, Math.max(0, 1 - nh)),
      w: clamp(nw, 0.05, 1),
      h: clamp(nh, 0.05, 1),
    };
    updateCropReadout();
    renderEditorCanvas();
  }

  function updateCropReadout() {
    const r = ed.cropDraft || ed.crop;
    const el = $('ed-crop-readout');
    if (!el || !r || !ed.meta) return;
    const cw = Math.max(2, Math.round((r.w * (ed.meta.width || 1280)) / 2) * 2);
    const ch = Math.max(2, Math.round((r.h * (ed.meta.height || 720)) / 2) * 2);
    el.textContent = `保留画面：${cw} × ${ch} px`;
  }

  async function loadFilmstripAsync(filepath) {
    const token = ++ed.filmstripToken;
    const strip = $('ed-filmstrip');
    if (!strip) return;
    strip.innerHTML = '';
    try {
      const res = await api('video/editor-filmstrip', { inputPath: filepath, count: 18, thumbHeight: 56 });
      if (token !== ed.filmstripToken || !res?.frames?.length) return;
      const frag = document.createDocumentFragment();
      for (const f of res.frames) {
        if (!isSafeImageDataUrl(f?.dataUrl)) continue;
        const img = document.createElement('img');
        img.src = f.dataUrl;
        img.alt = '';
        img.draggable = false;
        frag.appendChild(img);
      }
      strip.appendChild(frag);
    } catch { }
  }

  async function loadWaveformAsync(filepath) {
    const token = ++ed.waveformToken;
    ed.waveformPeaks = [];
    ed.waveformHasAudio = false;
    renderWaveformCanvas();
    try {
      const res = await api('video/editor-waveform', { inputPath: filepath, buckets: 840 });
      if (token !== ed.waveformToken || !res) return;
      ed.waveformHasAudio = !!res.hasAudio;
      ed.waveformPeaks = Array.isArray(res.peaks) ? res.peaks : [];
      renderWaveformCanvas();
    } catch { }
  }

  function isPureLosslessEligibleNow() {
    if (ed.exportMode !== 'mp4') return false;
    const hasClipMod = ed.clips.some(c => !c.deleted && (Math.abs((c.speed || 1) - 1) > 0.005 || c.muted));
    const hasCrop = !!(ed.crop && (ed.crop.w < 0.995 || ed.crop.h < 0.995));
    const hasTitle = !!$('ed-title-enable')?.checked;
    return !hasCrop
      && ed.outputPreset === 'source'
      && !ed.blurs.length
      && !ed.spotlights.length
      && !ed.zooms.length
      && !ed.anns.length
      && !hasTitle
      && !ed.bgmPath
      && !ed.muteAudio
      && !hasClipMod
      && Math.abs(ed.playbackSpeed - 1) <= 0.005
      && Math.abs(ed.audioVolume - 1) <= 0.01
      && ed.audioFadeIn <= 0.05
      && ed.audioFadeOut <= 0.05
      && (ed.voicePreset === 'none' || !ed.voicePreset);
  }

  function refreshLosslessHint() {
    const wrap = $('ed-lossless-wrap');
    const hint = $('ed-lossless-hint');
    const chk = $('ed-lossless-copy');
    if (!wrap || !hint || !chk) return;
    if (ed.exportMode !== 'mp4') {
      wrap.style.display = 'none';
      return;
    }
    wrap.style.display = 'flex';
    if (isPureLosslessEligibleNow()) {
      chk.disabled = false;
      hint.textContent = '⚡ 纯剪辑无损极速秒导（1秒出片，零画质损耗）';
    } else {
      hint.textContent = '🎯 已含画面标注/变速/特效，自动启用显卡硬件精准渲染';
    }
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
      ed.clips = [{ id: uid('clip'), start: 0, end: ed.duration, speed: 1, muted: false, deleted: false }];
      ed.cuts = [];
      ed.blurs = [];
      ed.spotlights = [];
      ed.zooms = [];
      ed.anns = [];
      ed.crop = null;
      ed.cropDraft = null;
      ed.cropRatio = 'free';
      ed.playbackSpeed = 1;
      ed.audioVolume = 1;
      ed.muteAudio = false;
      ed.audioFadeIn = 0;
      ed.audioFadeOut = 0;
      ed.bgmPath = '';
      ed.voicePreset = 'none';
      ed.voiceOrigin = $('rec-voice-origin')?.value === 'female' ? 'female' : 'male';
      ed.outputPreset = 'source';
      ed.stepCounter = 1;
      ed.selected = null;
      ed.hovered = null;
      ed.pinnedTool = '';
      ed.tlZoom = 1;
      ed.shuttleRate = 0;
      ed.undoStack = [];
      ed.redoStack = [];
      ed.lastExportPath = '';
      closeInlineTextEditor(false);
      closeKeycapPopover();

      $('ed-empty-state').style.display = 'none';
      $('ed-workspace').style.display = 'flex';
      window.electronAPI?.recorderSetEditorWindowMode?.(true);

      $('ed-file-name').textContent = window.electronAPI?.pathBasename?.(filepath) || filepath;
      $('ed-file-meta').textContent = `${meta.width}×${meta.height} · ${Math.round(meta.fps || 30)}fps · ${fmtClock(ed.duration)} · ${formatBytes(meta.filesize || meta.sizeBytes || 0)}`;
      $('ed-time-readout').textContent = `00:00.0 / ${fmtClock(ed.duration)}`;
      $('ed-speed-quick').value = '1';
      $('ed-speed-range').value = '1';
      $('ed-speed-val').textContent = '1.0×';
      $('ed-audio-vol').value = '100';
      $('ed-vol-val').textContent = '100%';
      $('ed-vol-quick').value = '1';
      $('ed-mute-audio').checked = false;
      $('ed-btn-mute-quick').textContent = '🔊';
      $('ed-output-preset').value = 'source';
      $('ed-voice-preset').value = 'none';
      if ($('ed-voice-origin')) $('ed-voice-origin').value = ed.voiceOrigin;
      if ($('ed-tl-zoom')) $('ed-tl-zoom').value = '1';
      $('ed-bgm-name').textContent = '未添加背景音乐';
      $('ed-btn-clear-bgm').style.display = 'none';
      $('ed-bgm-vol-wrap').style.display = 'none';
      $('ed-btn-play-out').style.display = 'none';
      $('ed-btn-reveal-out').style.display = 'none';
      $('ed-btn-send-compress').style.display = 'none';
      $('ed-export-fill').style.width = '0%';
      $('ed-export-status').textContent = '非破坏性编辑，原视频不会被覆盖';

      const vid = $('ed-video');
      vid.src = window.electronAPI.toFileUrl(filepath);
      vid.currentTime = 0;
      vid.playbackRate = 1;
      vid.volume = 1;
      vid.muted = false;
      vid.onloadedmetadata = () => {
        if (vid.duration && Number.isFinite(vid.duration) && ed.duration <= 0.1) {
          ed.duration = vid.duration;
          ed.trimEnd = ed.duration;
          ed.clips = [{ id: uid('clip'), start: 0, end: ed.duration, speed: 1, muted: false, deleted: false }];
        }
        syncEditorCanvasSize();
        renderTimeline();
        renderEditorCanvas();
      };
      vid.onloadeddata = () => syncEditorCanvasSize();
      setActiveTool('select');
      switchInspectorTab('props');
      applyTimelineZoom(1);
      renderTimeline();
      refreshLosslessHint();
      setTimeout(syncEditorCanvasSize, 100);
      loadFilmstripAsync(filepath);
      loadWaveformAsync(filepath);
    } catch (err) {
      toast('加载视频失败：' + (err?.message || err), 'error');
    }
  }

  // ==================== HiDPI 画布与真实视口裁剪对齐 ====================
  function syncEditorCanvasSize() {
    const vid = $('ed-video');
    const canvas = $('ed-canvas');
    const stage = $('ed-stage');
    const wrap = $('ed-stage-wrap');
    if (!vid || !canvas || !wrap || !ed.filepath) return;
    const rawW = vid.videoWidth || ed.meta?.width || 1280;
    const rawH = vid.videoHeight || ed.meta?.height || 720;
    const useCroppedViewport = ed.tool !== 'crop' && ed.crop && (ed.crop.w < 0.998 || ed.crop.h < 0.998);
    const cropView = useCroppedViewport ? ed.crop : { x: 0, y: 0, w: 1, h: 1 };

    const effW = Math.max(64, rawW * cropView.w);
    const effH = Math.max(64, rawH * cropView.h);
    const maxW = Math.max(240, wrap.clientWidth - 24);
    const maxH = Math.max(180, wrap.clientHeight - 24);
    const scale = Math.min(maxW / effW, maxH / effH);
    const w = Math.max(160, Math.round(effW * scale));
    const h = Math.max(90, Math.round(effH * scale));

    ed.stageW = w;
    ed.stageH = h;
    stage.style.width = `${w}px`;
    stage.style.height = `${h}px`;

    const fullVidW = w / cropView.w;
    const fullVidH = h / cropView.h;
    const vidLeft = -cropView.x * fullVidW;
    const vidTop = -cropView.y * fullVidH;
    ed.vidFullW = fullVidW;
    ed.vidFullH = fullVidH;
    ed.vidOffsetLeft = vidLeft;
    ed.vidOffsetTop = vidTop;

    vid.style.width = `${fullVidW.toFixed(2)}px`;
    vid.style.height = `${fullVidH.toFixed(2)}px`;
    vid.style.left = `${vidLeft.toFixed(2)}px`;
    vid.style.top = `${vidTop.toFixed(2)}px`;

    const dpr = Math.min(2.5, Math.max(1, window.devicePixelRatio || 1));
    const physW = Math.round(w * dpr);
    const physH = Math.round(h * dpr);
    if (canvas.width !== physW || canvas.height !== physH) {
      canvas.width = physW;
      canvas.height = physH;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    renderEditorCanvas();
    updateFloatBar();
  }

  // ==================== 商业级现代矢量教学标注绘制引擎 ====================
  function getArrowControlPoint(a, W, H) {
    const mx = ((a.x + a.x2) / 2) * W;
    const my = ((a.y + a.y2) / 2) * H;
    if (typeof a.cx === 'number' && typeof a.cy === 'number') {
      return { x: a.cx * W, y: a.cy * H, isCurved: Math.hypot(a.cx * W - mx, a.cy * H - my) > 3 };
    }
    return { x: mx, y: my, isCurved: false };
  }

  // CleanShot X / Screen Studio 风格流线型锥形直/弧线箭头（带高对比描边光环与投影）
  function drawModernTaperedArrow(ctx, a, W, H, scale) {
    const x1 = a.x * W, y1 = a.y * H;
    const x2 = a.x2 * W, y2 = a.y2 * H;
    const dist = Math.hypot(x2 - x1, y2 - y1);
    if (dist < 4) return;
    const cp = getArrowControlPoint(a, W, H);
    // 二次贝塞尔真实控制点：使曲线顶点恰好穿过手柄 (cp.x, cp.y)
    const qcx = 2 * cp.x - 0.5 * (x1 + x2);
    const qcy = 2 * cp.y - 0.5 * (y1 + y2);

    const baseLw = (a.strokeWidth || 4.5) * scale;
    const headLen = Math.min(dist * 0.52, Math.max(15 * scale, baseLw * 4.4));
    const headHalfW = headLen * 0.54;
    const tailHalfW = Math.max(1.2, baseLw * 0.34);
    const neckHalfW = Math.max(2.2, baseLw * 0.92);

    const qPt = (u) => {
      const omt = 1 - u;
      return {
        x: omt * omt * x1 + 2 * omt * u * qcx + u * u * x2,
        y: omt * omt * y1 + 2 * omt * u * qcy + u * u * y2,
      };
    };
    const qTan = (u) => {
      let dx = 2 * (1 - u) * (qcx - x1) + 2 * u * (x2 - qcx);
      let dy = 2 * (1 - u) * (qcy - y1) + 2 * u * (y2 - qcy);
      const len = Math.hypot(dx, dy) || 1;
      return { x: dx / len, y: dy / len };
    };

    // 找到距离箭头尖端 headLen * 0.78 的箭颈参数 uNeck
    let uNeck = Math.max(0.15, 1 - headLen / Math.max(dist, 1));
    for (let k = 0; k < 5; k++) {
      const p = qPt(uNeck);
      const d = Math.hypot(x2 - p.x, y2 - p.y);
      const err = (d - headLen * 0.78) / Math.max(dist, 1);
      uNeck = clamp(uNeck + err * 0.7, 0.08, 0.96);
    }

    const steps = 20;
    const leftPts = [];
    const rightPts = [];
    for (let i = 0; i <= steps; i++) {
      const u = (i / steps) * uNeck;
      const p = qPt(u);
      const t = qTan(u);
      const nx = -t.y, ny = t.x;
      const hw = tailHalfW + (neckHalfW - tailHalfW) * (i / steps);
      leftPts.push({ x: p.x + nx * hw, y: p.y + ny * hw });
      rightPts.push({ x: p.x - nx * hw, y: p.y - ny * hw });
    }

    const tipTan = qTan(0.98);
    const tipNx = -tipTan.y, tipNy = tipTan.x;
    const barbBaseX = x2 - tipTan.x * headLen;
    const barbBaseY = y2 - tipTan.y * headLen;
    const barbL = { x: barbBaseX + tipNx * headHalfW, y: barbBaseY + tipNy * headHalfW };
    const barbR = { x: barbBaseX - tipNx * headHalfW, y: barbBaseY - tipNy * headHalfW };

    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.42)';
    ctx.shadowBlur = Math.max(4, 9 * scale);
    ctx.shadowOffsetY = Math.max(1, 2.5 * scale);

    ctx.beginPath();
    ctx.moveTo(leftPts[0].x, leftPts[0].y);
    for (let i = 1; i < leftPts.length; i++) ctx.lineTo(leftPts[i].x, leftPts[i].y);
    ctx.lineTo(barbL.x, barbL.y);
    ctx.lineTo(x2, y2);
    ctx.lineTo(barbR.x, barbR.y);
    for (let i = rightPts.length - 1; i >= 0; i--) ctx.lineTo(rightPts[i].x, rightPts[i].y);
    ctx.closePath();

    ctx.fillStyle = a.color || '#ef4444';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.lineWidth = Math.max(1.2, 1.6 * scale);
    ctx.strokeStyle = (a.color || '').toLowerCase() === '#ffffff' ? 'rgba(15,23,42,0.72)' : 'rgba(255,255,255,0.86)';
    ctx.stroke();
    ctx.restore();
  }

  function measureMultilineText(ctx, text, fs) {
    const lines = String(text || '说明文字').split(/\r?\n/);
    let maxW = 24;
    for (const ln of lines) {
      maxW = Math.max(maxW, ctx.measureText(ln || ' ').width);
    }
    const lineH = Math.round(fs * 1.34);
    return { lines, maxW, lineH, totalH: lines.length * lineH };
  }

  // 3D 机械键盘快捷键贴纸渲染（如 Ctrl + Shift + S）
  function drawKeystrokeBadge(ctx, a, W, H, scale) {
    const fs = Math.max(12, Math.round((a.fontSize || 24) * scale));
    ctx.save();
    ctx.font = `700 ${fs}px "Segoe UI", "Consolas", "Microsoft YaHei UI", sans-serif`;
    const parts = String(a.text || 'Ctrl + C').split('+').map(s => s.trim()).filter(Boolean);
    if (!parts.length) parts.push('Space');

    const padX = Math.round(fs * 0.62);
    const capH = Math.round(fs * 1.72);
    const lip = Math.max(2, Math.round(3.5 * scale));
    const plusW = Math.round(fs * 0.85);
    const capWidths = parts.map(p => Math.max(capH, Math.round(ctx.measureText(p).width + padX * 2)));
    const totalW = capWidths.reduce((s, w) => s + w, 0) + Math.max(0, parts.length - 1) * plusW;

    let curX = a.x * W;
    const topY = a.y * H;

    // 外层柔和底托
    const trayPad = Math.round(7 * scale);
    ctx.shadowColor = 'rgba(0,0,0,0.48)';
    ctx.shadowBlur = 12 * scale;
    ctx.shadowOffsetY = 3 * scale;
    ctx.fillStyle = 'rgba(9, 13, 22, 0.72)';
    ctx.beginPath();
    ctx.roundRect(curX - trayPad, topY - trayPad, totalW + trayPad * 2, capH + lip + trayPad * 2, 11 * scale);
    ctx.fill();
    ctx.shadowColor = 'transparent';

    parts.forEach((capTxt, idx) => {
      const cw = capWidths[idx];
      // 3D 键帽底座
      ctx.fillStyle = '#020617';
      ctx.beginPath();
      ctx.roundRect(curX, topY + lip, cw, capH, 7 * scale);
      ctx.fill();

      // 3D 键帽顶面渐变
      const grad = ctx.createLinearGradient(curX, topY, curX, topY + capH);
      grad.addColorStop(0, '#334155');
      grad.addColorStop(1, '#1e293b');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.roundRect(curX, topY, cw, capH, 7 * scale);
      ctx.fill();

      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = Math.max(1, 1.4 * scale);
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(capTxt, curX + cw / 2, topY + capH / 2 + 0.5);
      curX += cw;

      if (idx < parts.length - 1) {
        ctx.fillStyle = '#94a3b8';
        ctx.fillText('+', curX + plusW / 2, topY + capH / 2);
        curX += plusW;
      }
    });
    ctx.restore();
    return { x: a.x * W - trayPad, y: topY - trayPad, w: totalW + trayPad * 2, h: capH + lip + trayPad * 2 };
  }

  function drawAnnotationItem(ctx, a, W, H, isSelected = false, isHovered = false) {
    if (ed.inlineEditingId && ed.inlineEditingId === a.id) return;
    ctx.save();
    const scale = W / 1280;
    const lw = Math.max(1.8, (a.strokeWidth || 4.5) * scale);
    const col = a.color || '#ef4444';
    ctx.strokeStyle = col;
    ctx.fillStyle = col;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = lw;

    if (a.kind === 'rect') {
      const rx = Math.min(a.x, a.x2) * W, ry = Math.min(a.y, a.y2) * H;
      const rw = Math.abs(a.x2 - a.x) * W, rh = Math.abs(a.y2 - a.y) * H;
      const rad = Math.min(10 * scale, rw / 4, rh / 4);
      ctx.shadowColor = 'rgba(0,0,0,0.38)';
      ctx.shadowBlur = 8 * scale;
      if (a.filled) {
        ctx.save();
        ctx.globalAlpha = 0.2;
        ctx.beginPath();
        ctx.roundRect(rx, ry, rw, rh, rad);
        ctx.fill();
        ctx.restore();
      }
      ctx.beginPath();
      ctx.roundRect(rx, ry, rw, rh, rad);
      ctx.stroke();
      ctx.shadowColor = 'transparent';
    } else if (a.kind === 'ellipse') {
      ctx.shadowColor = 'rgba(0,0,0,0.38)';
      ctx.shadowBlur = 8 * scale;
      ctx.beginPath();
      ctx.ellipse(((a.x + a.x2) / 2) * W, ((a.y + a.y2) / 2) * H, Math.max(4, Math.abs(a.x2 - a.x) * W / 2), Math.max(4, Math.abs(a.y2 - a.y) * H / 2), 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.shadowColor = 'transparent';
    } else if (a.kind === 'arrow') {
      drawModernTaperedArrow(ctx, a, W, H, scale);
    } else if (a.kind === 'pen') {
      const pts = Array.isArray(a.pts) ? a.pts : [];
      if (pts.length >= 2) {
        ctx.shadowColor = 'rgba(0,0,0,0.3)';
        ctx.shadowBlur = 4 * scale;
        ctx.beginPath();
        ctx.moveTo(pts[0][0] * W, pts[0][1] * H);
        for (let i = 1; i < pts.length - 1; i++) {
          const mx = ((pts[i][0] + pts[i + 1][0]) / 2) * W;
          const my = ((pts[i][1] + pts[i + 1][1]) / 2) * H;
          ctx.quadraticCurveTo(pts[i][0] * W, pts[i][1] * H, mx, my);
        }
        const last = pts[pts.length - 1];
        ctx.lineTo(last[0] * W, last[1] * H);
        ctx.stroke();
        ctx.shadowColor = 'transparent';
      }
    } else if (a.kind === 'highlight') {
      ctx.globalAlpha = 0.36;
      const rx = Math.min(a.x, a.x2) * W, ry = Math.min(a.y, a.y2) * H;
      const rw = Math.max(12, Math.abs(a.x2 - a.x) * W), rh = Math.max(10, Math.abs(a.y2 - a.y) * H);
      ctx.beginPath();
      ctx.roundRect(rx, ry, rw, rh, 5 * scale);
      ctx.fill();
      ctx.globalAlpha = 1;
    } else if (a.kind === 'text' || a.kind === 'watermark' || a.kind === 'callout') {
      const fs = Math.max(12, Math.round((a.fontSize || (a.kind === 'watermark' ? 22 : 28)) * scale));
      ctx.font = `700 ${fs}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      const m = measureMultilineText(ctx, a.text || (a.kind === 'watermark' ? '视频工具箱' : '说明文字'), fs);
      const padX = Math.round(fs * 0.56);
      const padY = Math.round(fs * 0.36);
      const bx = a.x * W;
      const by = a.y * H;
      const bw = m.maxW + padX * 2;
      const bh = m.totalH + padY * 2;
      const tStyle = a.kind === 'watermark' ? 'watermark' : (a.textStyle || 'dark');

      if (a.kind === 'callout') {
        const tx = (typeof a.tx === 'number' ? a.tx : clamp(a.x - 0.04, 0.02, 0.98)) * W;
        const ty = (typeof a.ty === 'number' ? a.ty : clamp(a.y + 0.14, 0.02, 0.98)) * H;
        const cx = bx + bw / 2, cy = by + bh / 2;
        const ang = Math.atan2(ty - cy, tx - cx);
        const baseSpread = Math.min(14 * scale, Math.min(bw, bh) * 0.25);
        const b1x = cx + Math.cos(ang + Math.PI / 2) * baseSpread;
        const b1y = cy + Math.sin(ang + Math.PI / 2) * baseSpread;
        const b2x = cx + Math.cos(ang - Math.PI / 2) * baseSpread;
        const b2y = cy + Math.sin(ang - Math.PI / 2) * baseSpread;

        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 10 * scale;
        ctx.fillStyle = tStyle === 'solid' ? col : 'rgba(15, 23, 42, 0.93)';
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(2, 2.6 * scale);
        ctx.beginPath();
        ctx.moveTo(b1x, b1y);
        ctx.lineTo(tx, ty);
        ctx.lineTo(b2x, b2y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 11 * scale);
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.stroke();
        ctx.restore();
      } else if (tStyle === 'watermark') {
        ctx.globalAlpha = 0.72;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.55)';
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 8 * scale);
        ctx.fill();
      } else if (tStyle === 'solid') {
        ctx.shadowColor = 'rgba(0,0,0,0.42)';
        ctx.shadowBlur = 10 * scale;
        ctx.fillStyle = col;
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 10 * scale);
        ctx.fill();
        ctx.shadowColor = 'transparent';
      } else if (tStyle === 'dark') {
        ctx.shadowColor = 'rgba(0,0,0,0.45)';
        ctx.shadowBlur = 10 * scale;
        ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
        ctx.beginPath();
        ctx.roundRect(bx, by, bw, bh, 10 * scale);
        ctx.fill();
        ctx.shadowColor = 'transparent';
        ctx.strokeStyle = col;
        ctx.lineWidth = Math.max(2, 2.4 * scale);
        ctx.stroke();
      }

      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      const isLightBg = tStyle === 'solid' && ['#facc15', '#ffffff', '#22c55e', '#38bdf8'].includes(col.toLowerCase());
      m.lines.forEach((ln, idx) => {
        const ly = by + padY + idx * m.lineH + (m.lineH - fs) * 0.35;
        if (tStyle === 'plain') {
          ctx.lineWidth = Math.max(3, 4.5 * scale);
          ctx.strokeStyle = 'rgba(9, 13, 22, 0.92)';
          ctx.strokeText(ln, bx + padX, ly);
          ctx.fillStyle = col;
          ctx.fillText(ln, bx + padX, ly);
        } else {
          ctx.fillStyle = tStyle === 'watermark' ? col : (isLightBg ? '#0f172a' : '#ffffff');
          ctx.fillText(ln, bx + padX, ly);
        }
      });
    } else if (a.kind === 'step') {
      const r = Math.max(12, Math.round(((a.fontSize || 24) * 0.92) * scale));
      const cx = a.x * W, cy = a.y * H;
      ctx.shadowColor = 'rgba(0,0,0,0.45)';
      ctx.shadowBlur = 8 * scale;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, 3 * scale);
      ctx.stroke();
      ctx.fillStyle = col.toLowerCase() === '#facc15' || col.toLowerCase() === '#ffffff' ? '#0f172a' : '#ffffff';
      ctx.font = `800 ${Math.round(r * 1.12)}px "Segoe UI", sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(a.stepNum || 1), cx, cy + 0.5);
    } else if (a.kind === 'keystroke') {
      drawKeystrokeBadge(ctx, a, W, H, scale);
    }

    if (isSelected) {
      drawSelectionHandles(ctx, a, W, H);
    } else if (isHovered) {
      const bb = getAnnotationBox(a, W, H, ctx);
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.7)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(bb.x - 3, bb.y - 3, bb.w + 6, bb.h + 6);
      ctx.restore();
    }
    ctx.restore();
  }

  function getAnnotationBox(a, W, H, ctx) {
    const scale = W / 1280;
    if (a.kind === 'text' || a.kind === 'watermark' || a.kind === 'callout') {
      const fs = Math.max(12, Math.round((a.fontSize || (a.kind === 'watermark' ? 22 : 28)) * scale));
      ctx.font = `700 ${fs}px "Microsoft YaHei UI", "Segoe UI", sans-serif`;
      const m = measureMultilineText(ctx, a.text || '说明文字', fs);
      const padX = Math.round(fs * 0.56);
      const padY = Math.round(fs * 0.36);
      return { x: a.x * W, y: a.y * H, w: m.maxW + padX * 2, h: m.totalH + padY * 2 };
    }
    if (a.kind === 'keystroke') {
      const fs = Math.max(12, Math.round((a.fontSize || 24) * scale));
      ctx.font = `700 ${fs}px "Segoe UI", "Consolas", sans-serif`;
      const parts = String(a.text || 'Ctrl + C').split('+').map(s => s.trim()).filter(Boolean);
      const padX = Math.round(fs * 0.62);
      const capH = Math.round(fs * 1.72);
      const plusW = Math.round(fs * 0.85);
      const totalW = parts.reduce((s, p) => s + Math.max(capH, Math.round(ctx.measureText(p).width + padX * 2)), 0) + Math.max(0, parts.length - 1) * plusW;
      const trayPad = Math.round(7 * scale);
      return { x: a.x * W - trayPad, y: a.y * H - trayPad, w: totalW + trayPad * 2, h: capH + trayPad * 2 + 4 * scale };
    }
    if (a.kind === 'step') {
      const r = Math.max(12, Math.round(((a.fontSize || 24) * 0.92) * scale));
      return { x: a.x * W - r, y: a.y * H - r, w: r * 2, h: r * 2 };
    }
    if (a.kind === 'pen') {
      const pts = Array.isArray(a.pts) && a.pts.length ? a.pts : [[0.5, 0.5]];
      let minX = 1, minY = 1, maxX = 0, maxY = 0;
      for (const p of pts) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      return {
        x: minX * W - 6,
        y: minY * H - 6,
        w: Math.max(16, (maxX - minX) * W + 12),
        h: Math.max(16, (maxY - minY) * H + 12),
      };
    }
    if (a.kind === 'arrow') {
      const cp = getArrowControlPoint(a, W, H);
      const minX = Math.min(a.x * W, a.x2 * W, cp.x);
      const minY = Math.min(a.y * H, a.y2 * H, cp.y);
      const maxX = Math.max(a.x * W, a.x2 * W, cp.x);
      const maxY = Math.max(a.y * H, a.y2 * H, cp.y);
      return { x: minX - 8, y: minY - 8, w: Math.max(18, maxX - minX + 16), h: Math.max(18, maxY - minY + 16) };
    }
    return {
      x: Math.min(a.x, a.x2) * W,
      y: Math.min(a.y, a.y2) * H,
      w: Math.max(14, Math.abs(a.x2 - a.x) * W),
      h: Math.max(14, Math.abs(a.y2 - a.y) * H),
    };
  }

  function getResizeHandlesForRect(rx, ry, rw, rh) {
    return [
      { key: 'nw', x: rx, y: ry, cur: 'nwse-resize' },
      { key: 'n', x: rx + rw / 2, y: ry, cur: 'ns-resize' },
      { key: 'ne', x: rx + rw, y: ry, cur: 'nesw-resize' },
      { key: 'e', x: rx + rw, y: ry + rh / 2, cur: 'ew-resize' },
      { key: 'se', x: rx + rw, y: ry + rh, cur: 'nwse-resize' },
      { key: 's', x: rx + rw / 2, y: ry + rh, cur: 'ns-resize' },
      { key: 'sw', x: rx, y: ry + rh, cur: 'nesw-resize' },
      { key: 'w', x: rx, y: ry + rh / 2, cur: 'ew-resize' },
    ];
  }

  function drawHandles(ctx, pts) {
    ctx.save();
    for (const p of pts) {
      ctx.fillStyle = p.diamond ? '#facc15' : '#ffffff';
      ctx.strokeStyle = p.diamond ? '#0f172a' : '#0284c7';
      ctx.lineWidth = 2;
      if (p.diamond) {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - 5.5);
        ctx.lineTo(p.x + 5.5, p.y);
        ctx.lineTo(p.x, p.y + 5.5);
        ctx.lineTo(p.x - 5.5, p.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4.8, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawSelectionHandles(ctx, a, W, H) {
    ctx.save();
    ctx.setLineDash([5, 4]);
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 1.6;
    if (a.kind === 'arrow') {
      ctx.setLineDash([]);
      const cp = getArrowControlPoint(a, W, H);
      drawHandles(ctx, [
        { key: 'p1', x: a.x * W, y: a.y * H },
        { key: 'mid', x: cp.x, y: cp.y, diamond: true },
        { key: 'p2', x: a.x2 * W, y: a.y2 * H },
      ]);
    } else {
      const bb = getAnnotationBox(a, W, H, ctx);
      ctx.strokeRect(bb.x - 3, bb.y - 3, bb.w + 6, bb.h + 6);
      ctx.setLineDash([]);
      if (['rect', 'ellipse', 'highlight'].includes(a.kind)) {
        drawHandles(ctx, getResizeHandlesForRect(bb.x, bb.y, bb.w, bb.h));
      } else if (a.kind === 'callout') {
        const tx = (typeof a.tx === 'number' ? a.tx : clamp(a.x - 0.04, 0.02, 0.98)) * W;
        const ty = (typeof a.ty === 'number' ? a.ty : clamp(a.y + 0.14, 0.02, 0.98)) * H;
        drawHandles(ctx, [
          { key: 'se-scale', x: bb.x + bb.w + 3, y: bb.y + bb.h + 3 },
          { key: 'tail', x: tx, y: ty, diamond: true },
        ]);
      } else if (['text', 'watermark', 'keystroke', 'step'].includes(a.kind)) {
        drawHandles(ctx, [{ key: 'se-scale', x: bb.x + bb.w + 3, y: bb.y + bb.h + 3 }]);
      }
    }
    ctx.restore();
  }

  function getZoomBoxRect(z, W, H) {
    const sc = clamp(z.scale || 1.8, 1.15, 3.0);
    const bw = W / sc;
    const bh = H / sc;
    const bx = clamp(z.cx * W - bw / 2, 0, Math.max(0, W - bw));
    const by = clamp(z.cy * H - bh / 2, 0, Math.max(0, H - bh));
    return { x: bx, y: by, w: bw, h: bh };
  }

  // 离屏小画布用于实时像素级马赛克预览（自动适配真实视口裁剪）
  const mosaicTmpCanvas = document.createElement('canvas');
  const mosaicTmpCtx = mosaicTmpCanvas.getContext('2d');

  function renderBlurToContext(ctx, vid, b, W, H, cropView, drawGuides = true) {
    const rx = b.x * W;
    const ry = b.y * H;
    const rw = Math.max(8, b.w * W);
    const rh = Math.max(8, b.h * H);
    const vw = vid.videoWidth;
    const vh = vid.videoHeight;
    const cv = cropView || { x: 0, y: 0, w: 1, h: 1 };

    ctx.save();
    if (vw > 0 && vh > 0 && vid.readyState >= 2) {
      const sx = (cv.x + b.x * cv.w) * vw;
      const sy = (cv.y + b.y * cv.h) * vh;
      const sw = Math.max(4, b.w * cv.w * vw);
      const sh = Math.max(4, b.h * cv.h * vh);
      if (b.style === 'mosaic') {
        const block = Math.max(4, Math.round((4 + ((b.strength || 60) / 100) * 22) * (W / 1280)));
        const mw = Math.max(2, Math.round(rw / block));
        const mh = Math.max(2, Math.round(rh / block));
        mosaicTmpCanvas.width = mw;
        mosaicTmpCanvas.height = mh;
        mosaicTmpCtx.imageSmoothingEnabled = true;
        mosaicTmpCtx.drawImage(vid, sx, sy, sw, sh, 0, 0, mw, mh);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(mosaicTmpCanvas, 0, 0, mw, mh, rx, ry, rw, rh);
        ctx.imageSmoothingEnabled = true;
      } else {
        const pxBlur = Math.max(3, Math.round((3 + ((b.strength || 60) / 100) * 20) * (W / 1280)));
        ctx.beginPath();
        ctx.rect(rx, ry, rw, rh);
        ctx.clip();
        ctx.filter = `blur(${pxBlur}px)`;
        ctx.drawImage(vid, cv.x * vw, cv.y * vh, cv.w * vw, cv.h * vh, 0, 0, W, H);
        ctx.filter = 'none';
      }
    } else {
      ctx.fillStyle = b.style === 'mosaic' ? 'rgba(139, 92, 246, 0.5)' : 'rgba(148, 163, 184, 0.5)';
      ctx.fillRect(rx, ry, rw, rh);
    }
    ctx.restore();

    if (!drawGuides) return;
    const isSel = ed.selected?.group === 'blur' && ed.selected.id === b.id;
    const isHov = ed.hovered?.group === 'blur' && ed.hovered.id === b.id;
    if (isSel || isHov || vid.paused) {
      ctx.save();
      ctx.strokeStyle = isSel ? '#38bdf8' : (isHov ? 'rgba(56,189,248,0.75)' : 'rgba(192, 132, 252, 0.65)');
      ctx.lineWidth = isSel ? 2 : 1.3;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.setLineDash([]);
      if (isSel) drawHandles(ctx, getResizeHandlesForRect(rx, ry, rw, rh));
      ctx.restore();
    }
  }

  function renderSpotlightToContext(ctx, sp, W, H, drawGuides = true) {
    const rx = sp.x * W, ry = sp.y * H, rw = sp.w * W, rh = sp.h * H;
    const dim = clamp(sp.dim ?? 0.62, 0.2, 0.9);
    ctx.save();
    ctx.fillStyle = `rgba(0, 0, 0, ${dim.toFixed(2)})`;
    ctx.fillRect(0, 0, W, ry);
    ctx.fillRect(0, ry + rh, W, H - ry - rh);
    ctx.fillRect(0, ry, rx, rh);
    ctx.fillRect(rx + rw, ry, W - rx - rw, rh);
    if (drawGuides) {
      const isSel = ed.selected?.group === 'spot' && ed.selected.id === sp.id;
      const isHov = ed.hovered?.group === 'spot' && ed.hovered.id === sp.id;
      if (isSel || isHov) {
        ctx.strokeStyle = isSel ? '#38bdf8' : 'rgba(94, 234, 212, 0.8)';
        ctx.lineWidth = isSel ? 2 : 1.4;
        ctx.strokeRect(rx, ry, rw, rh);
        if (isSel) drawHandles(ctx, getResizeHandlesForRect(rx, ry, rw, rh));
      }
    }
    ctx.restore();
  }

  function renderEditorCanvas() {
    const vid = $('ed-video');
    const canvas = $('ed-canvas');
    if (!vid || !canvas || !ed.filepath) return;
    const ctx = canvas.getContext('2d');
    const W = ed.stageW || 640;
    const H = ed.stageH || 360;
    const t = vid.currentTime || 0;
    const useCroppedViewport = ed.tool !== 'crop' && ed.crop && (ed.crop.w < 0.998 || ed.crop.h < 0.998);
    const cropView = useCroppedViewport ? ed.crop : { x: 0, y: 0, w: 1, h: 1 };

    // 实时模拟局部平滑缩放（播放态或未选中编辑缩放框时平滑作用到视频层）
    let activeZoom = null;
    for (const z of ed.zooms) {
      if (t >= z.start && t <= z.end) { activeZoom = z; break; }
    }
    const editingThisZoom = !!(vid.paused && activeZoom && ed.selected?.group === 'zoom' && ed.selected.id === activeZoom.id);
    if (activeZoom && !editingThisZoom && ed.tool !== 'crop') {
      const dur = Math.max(0.2, activeZoom.end - activeZoom.start);
      const ease = Math.min(activeZoom.ease || 0.35, dur / 2.2);
      let ramp = 1;
      if (t < activeZoom.start + ease) ramp = Math.sin((Math.PI / 2) * (t - activeZoom.start) / ease);
      else if (t > activeZoom.end - ease) ramp = Math.sin((Math.PI / 2) * (activeZoom.end - t) / ease);
      const sc = 1 + (activeZoom.scale - 1) * clamp(ramp, 0, 1);
      const zx = clamp(activeZoom.cx * W - W / (2 * sc), 0, Math.max(0, W - W / sc));
      const zy = clamp(activeZoom.cy * H - H / (2 * sc), 0, Math.max(0, H - H / sc));
      const tx = ed.vidOffsetLeft * (sc - 1) - zx * sc;
      const ty = ed.vidOffsetTop * (sc - 1) - zy * sc;
      vid.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${sc.toFixed(3)})`;
    } else {
      vid.style.transform = '';
    }

    ctx.clearRect(0, 0, W, H);

    // 1) 真实像素级模糊/马赛克打码预览
    for (const b of ed.blurs) {
      if (t < b.start || t > b.end) continue;
      renderBlurToContext(ctx, vid, b, W, H, cropView, true);
    }

    // 2) 聚光灯聚焦暗角预览
    for (const sp of ed.spotlights) {
      if (t < sp.start || t > sp.end) continue;
      renderSpotlightToContext(ctx, sp, W, H, true);
    }

    // 3) 可视化 16:9 局部放大取景框（暂停编辑或选中时直观拖框改范围与倍率）
    if (ed.selected?.group === 'zoom') {
      const z = ed.zooms.find(x => x.id === ed.selected.id);
      if (z) {
        const zb = getZoomBoxRect(z, W, H);
        ctx.save();
        ctx.fillStyle = 'rgba(59, 130, 246, 0.12)';
        ctx.fillRect(zb.x, zb.y, zb.w, zb.h);
        ctx.strokeStyle = '#60a5fa';
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(zb.x, zb.y, zb.w, zb.h);
        ctx.setLineDash([]);
        drawHandles(ctx, [
          { key: 'nw', x: zb.x, y: zb.y },
          { key: 'ne', x: zb.x + zb.w, y: zb.y },
          { key: 'se', x: zb.x + zb.w, y: zb.y + zb.h },
          { key: 'sw', x: zb.x, y: zb.y + zb.h },
        ]);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
        ctx.beginPath();
        ctx.roundRect(zb.x + 6, zb.y + 6, 98, 22, 5);
        ctx.fill();
        ctx.fillStyle = '#93c5fd';
        ctx.font = '700 11.5px "Microsoft YaHei UI", "Segoe UI", sans-serif';
        ctx.fillText(`🔍 放大 ${z.scale.toFixed(1)}×`, zb.x + 12, zb.y + 21);
        ctx.restore();
      }
    }

    // 4) 画面标注图层
    for (const a of ed.anns) {
      if (t < a.start || t > a.end) continue;
      const isSel = ed.selected?.group === 'ann' && ed.selected.id === a.id;
      const isHov = ed.hovered?.group === 'ann' && ed.hovered.id === a.id;
      drawAnnotationItem(ctx, a, W, H, isSel, isHov);
    }

    // 5) 画面裁剪编辑态（显示三分构图辅助线 + 8 缩放手柄）
    if (ed.tool === 'crop') {
      const activeCrop = ed.cropDraft || ed.crop || { x: 0.06, y: 0.06, w: 0.88, h: 0.88 };
      const rx = activeCrop.x * W, ry = activeCrop.y * H, rw = activeCrop.w * W, rh = activeCrop.h * H;
      ctx.save();
      ctx.fillStyle = 'rgba(2, 6, 23, 0.65)';
      ctx.fillRect(0, 0, W, ry);
      ctx.fillRect(0, ry + rh, W, H - ry - rh);
      ctx.fillRect(0, ry, rx, rh);
      ctx.fillRect(rx + rw, ry, W - rx - rw, rh);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(rx + rw / 3, ry); ctx.lineTo(rx + rw / 3, ry + rh);
      ctx.moveTo(rx + (rw * 2) / 3, ry); ctx.lineTo(rx + (rw * 2) / 3, ry + rh);
      ctx.moveTo(rx, ry + rh / 3); ctx.lineTo(rx + rw, ry + rh / 3);
      ctx.moveTo(rx, ry + (rh * 2) / 3); ctx.lineTo(rx + rw, ry + (rh * 2) / 3);
      ctx.stroke();
      drawHandles(ctx, getResizeHandlesForRect(rx, ry, rw, rh));
      ctx.restore();
    }

    // 6) 拖拽新建时的实时草稿预览
    if (ed.dragging?.draft) {
      const d = ed.dragging.draft;
      if (d.group === 'blur' || d.group === 'spot') {
        ctx.save();
        ctx.fillStyle = d.group === 'spot' ? 'rgba(20,184,166,0.22)' : 'rgba(168,85,247,0.32)';
        ctx.strokeStyle = d.group === 'spot' ? '#5eead4' : '#c084fc';
        ctx.lineWidth = 2;
        ctx.fillRect(d.x * W, d.y * H, d.w * W, d.h * H);
        ctx.strokeRect(d.x * W, d.y * H, d.w * W, d.h * H);
        ctx.restore();
      } else if (d.group === 'ann') {
        drawAnnotationItem(ctx, d, W, H, true, false);
      }
    }

    // 7) 拖拽对象时的洋红智能磁吸对齐辅助线（Figma / 剪映风格）
    if (ed.snapGuides.x !== null || ed.snapGuides.y !== null) {
      ctx.save();
      ctx.strokeStyle = '#f43f5e';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      if (ed.snapGuides.x !== null) {
        const gx = ed.snapGuides.x * W;
        ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, H); ctx.stroke();
      }
      if (ed.snapGuides.y !== null) {
        const gy = ed.snapGuides.y * H;
        ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(W, gy); ctx.stroke();
      }
      ctx.restore();
    }
  }

  // ==================== 原地文字输入框 / 3D按键捕获 / 对象悬浮快捷条 ====================
  function openInlineTextEditor(ann, isNew = false) {
    const ta = $('ed-inline-text');
    if (!ta || !ann) return;
    ed.inlineEditingId = ann.id;
    const W = ed.stageW || 640;
    const H = ed.stageH || 360;
    const scale = W / 1280;
    const fs = Math.max(13, Math.round((ann.fontSize || 28) * scale));

    ta.style.display = 'block';
    ta.style.left = `${clamp(ann.x * W, 4, Math.max(8, W - 120))}px`;
    ta.style.top = `${clamp(ann.y * H, 4, Math.max(8, H - 48))}px`;
    ta.style.fontSize = `${fs}px`;
    ta.style.borderColor = ann.color || '#38bdf8';
    ta.value = isNew ? '' : (ann.text || '');
    const autoSizeTa = () => {
      ta.style.height = 'auto';
      ta.style.width = 'auto';
      const lines = (ta.value || ta.placeholder || '说明文字').split('\n');
      const longest = lines.reduce((m, s) => Math.max(m, s.length), 4);
      ta.style.width = `${clamp(longest * fs * 0.95 + 32, 130, W * 0.86)}px`;
      ta.style.height = `${Math.max(fs * 1.75, ta.scrollHeight + 4)}px`;
    };
    ta.oninput = () => {
      autoSizeTa();
      ann.text = ta.value || (ann.kind === 'watermark' ? '视频工具箱' : '说明文字');
      if ($('ed-prop-text')) $('ed-prop-text').value = ann.text;
    };
    autoSizeTa();
    renderEditorCanvas();
    updateFloatBar();
    requestAnimationFrame(() => {
      ta.focus();
      if (!isNew) ta.select();
    });
  }

  function closeInlineTextEditor(commit = true) {
    const ta = $('ed-inline-text');
    if (!ta || !ed.inlineEditingId) return;
    const id = ed.inlineEditingId;
    ed.inlineEditingId = '';
    ta.style.display = 'none';
    const ann = ed.anns.find(x => x.id === id);
    if (ann && commit) {
      const val = ta.value.trim();
      ann.text = val || ann.text || (ann.kind === 'watermark' ? '视频工具箱' : '说明文字');
      if ($('ed-prop-text')) $('ed-prop-text').value = ann.text;
    }
    renderTimeline();
    renderEditorCanvas();
    updateFloatBar();
  }

  function openKeycapPopover(pos, existingAnn = null) {
    const pop = $('ed-keycap-pop');
    const inp = $('ed-keycap-input');
    if (!pop || !inp) return;
    ed.pendingKeycapPos = pos;
    ed.pendingKeycapEditId = existingAnn ? existingAnn.id : '';
    inp.value = existingAnn ? (existingAnn.text || 'Ctrl + C') : 'Ctrl + C';
    pop.style.display = 'flex';
    requestAnimationFrame(() => { inp.focus(); inp.select(); });
  }

  function closeKeycapPopover() {
    const pop = $('ed-keycap-pop');
    if (pop) pop.style.display = 'none';
    ed.pendingKeycapPos = null;
    ed.pendingKeycapEditId = '';
  }

  function commitKeycapPopover() {
    const inp = $('ed-keycap-input');
    const txt = (inp?.value || 'Ctrl + C').trim() || 'Ctrl + C';
    if (ed.pendingKeycapEditId) {
      const ann = ed.anns.find(x => x.id === ed.pendingKeycapEditId);
      if (ann) { pushUndo(); ann.text = txt; }
      closeKeycapPopover();
      renderTimeline(); syncPropBar(); renderEditorCanvas(); updateFloatBar();
      return;
    }
    if (ed.pendingKeycapPos) {
      const { nx, ny, start, end } = ed.pendingKeycapPos;
      pushUndo();
      const ann = { id: uid('ann'), kind: 'keystroke', x: clamp(nx, 0.02, 0.85), y: clamp(ny, 0.02, 0.88), text: txt, color: '#38bdf8', fontSize: 24, start, end };
      ed.anns.push(ann);
      closeKeycapPopover();
      autoReturnToSelectAfterCreate('ann', ann.id);
    }
  }

  // 对象就近悬浮快捷操作条（选中任何画布元素时自动紧贴显示）
  function updateFloatBar() {
    const bar = $('ed-float-bar');
    const stage = $('ed-stage');
    const wrap = $('ed-stage-wrap');
    if (!bar || !stage || !wrap) return;
    if (!ed.selected || ed.selected.group === 'clip' || ed.selected.group === 'cut' || ed.dragging || ed.inlineEditingId || ed.tool === 'crop') {
      bar.style.display = 'none';
      return;
    }
    const item = findSelectedItem();
    const vid = $('ed-video');
    const t = vid?.currentTime || 0;
    if (!item || t < item.start - 0.05 || t > item.end + 0.05) {
      bar.style.display = 'none';
      return;
    }

    const W = ed.stageW || 640, H = ed.stageH || 360;
    const ctx = $('ed-canvas').getContext('2d');
    let box = { x: W * 0.4, y: H * 0.4, w: 60, h: 40 };
    const g = ed.selected.group;
    if (g === 'ann') box = getAnnotationBox(item, W, H, ctx);
    else if (g === 'blur' || g === 'spot') box = { x: item.x * W, y: item.y * H, w: item.w * W, h: item.h * H };
    else if (g === 'zoom') box = getZoomBoxRect(item, W, H);

    // 根据对象类型动态配置快捷控件
    const colorsEl = $('ed-fb-colors');
    const strokeEl = $('ed-fb-stroke');
    const extraEl = $('ed-fb-extra');
    colorsEl.style.display = g === 'ann' && item.kind !== 'keystroke' ? 'inline-flex' : 'none';
    if (g === 'ann') {
      colorsEl.querySelectorAll('[data-fb-color]').forEach(d => {
        d.classList.toggle('active', (item.color || '').toLowerCase() === d.dataset.fbColor.toLowerCase());
      });
    }
    const hasStroke = g === 'ann' && ['arrow', 'rect', 'ellipse', 'pen'].includes(item.kind);
    strokeEl.style.display = hasStroke ? 'inline-flex' : 'none';
    if (hasStroke) {
      const curLw = item.strokeWidth || 4.5;
      strokeEl.querySelectorAll('[data-fb-lw]').forEach(b => {
        b.classList.toggle('active', Math.abs(parseFloat(b.dataset.fbLw) - curLw) < 0.8);
      });
    }

    let extraHtml = '';
    if (g === 'blur') {
      extraHtml = `
        <button type="button" class="vkd-fb-btn ${item.style !== 'mosaic' ? 'active' : ''}" data-fb-act="blur-gauss">高斯模糊</button>
        <button type="button" class="vkd-fb-btn ${item.style === 'mosaic' ? 'active' : ''}" data-fb-act="blur-mosaic">马赛克</button>
      `;
    } else if (g === 'zoom') {
      extraHtml = [1.5, 2.0, 2.5].map(sc =>
        `<button type="button" class="vkd-fb-btn ${Math.abs((item.scale || 1.8) - sc) < 0.15 ? 'active' : ''}" data-fb-act="zoom-${sc}">${sc.toFixed(1)}×</button>`
      ).join('');
    } else if (g === 'ann' && item.kind === 'arrow') {
      const cp = getArrowControlPoint(item, W, H);
      extraHtml = `<button type="button" class="vkd-fb-btn ${cp.isCurved ? 'active' : ''}" data-fb-act="arrow-curve">${cp.isCurved ? '重置直箭头' : '✨ 变弧线'}</button>`;
    } else if (g === 'ann' && item.kind === 'rect') {
      extraHtml = `<button type="button" class="vkd-fb-btn ${item.filled ? 'active' : ''}" data-fb-act="rect-fill">半透底色</button>`;
    } else if (g === 'ann' && (item.kind === 'text' || item.kind === 'callout')) {
      const st = item.textStyle || 'dark';
      extraHtml = `
        <button type="button" class="vkd-fb-btn" data-fb-act="font-dec">A-</button>
        <button type="button" class="vkd-fb-btn" data-fb-act="font-inc">A+</button>
        <button type="button" class="vkd-fb-btn ${st === 'dark' ? 'active' : ''}" data-fb-act="tstyle-dark">暗底</button>
        <button type="button" class="vkd-fb-btn ${st === 'solid' ? 'active' : ''}" data-fb-act="tstyle-solid">彩底</button>
        ${item.kind === 'text' ? `<button type="button" class="vkd-fb-btn ${st === 'plain' ? 'active' : ''}" data-fb-act="tstyle-plain">纯字</button>` : ''}
        <button type="button" class="vkd-fb-btn" data-fb-act="text-edit">✎ 改字</button>
      `;
    } else if (g === 'ann' && (item.kind === 'keystroke' || item.kind === 'step' || item.kind === 'watermark')) {
      extraHtml = `
        <button type="button" class="vkd-fb-btn" data-fb-act="font-dec">小</button>
        <button type="button" class="vkd-fb-btn" data-fb-act="font-inc">大</button>
        ${item.kind === 'keystroke' ? '<button type="button" class="vkd-fb-btn" data-fb-act="key-edit">⌨ 改按键</button>' : ''}
      `;
    }
    extraEl.innerHTML = extraHtml;
    extraEl.style.display = extraHtml ? 'inline-flex' : 'none';

    bar.style.display = 'flex';
    const stageRect = stage.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    const offX = stageRect.left - wrapRect.left;
    const offY = stageRect.top - wrapRect.top;
    const centerX = clamp(offX + box.x + box.w / 2, 130, Math.max(140, wrapRect.width - 130));
    let topY = offY + box.y - 38;
    if (topY < 6) topY = Math.min(wrapRect.height - 36, offY + box.y + box.h + 10);
    bar.style.left = `${centerX}px`;
    bar.style.top = `${topY}px`;
  }

  // ==================== 剃刀分割 / 局部变速 / 可缩放音频波形多轨时间轴 ====================
  function findActiveClipAt(sec) {
    return ed.clips.find(c => sec >= c.start - 1e-4 && sec <= c.end + 1e-4) || null;
  }

  function splitClipAtPlayhead() {
    if (!ed.duration) return;
    const vid = $('ed-video');
    const t = clamp(vid.currentTime || 0, ed.trimStart, ed.trimEnd);
    const idx = ed.clips.findIndex(c => t > c.start + 0.08 && t < c.end - 0.08);
    if (idx < 0) {
      toast('请将播放头移至片段中间位置（距边缘至少 0.1 秒）再分割', 'info');
      return;
    }
    pushUndo();
    const orig = ed.clips[idx];
    const leftClip = { ...orig, id: uid('clip'), end: Number(t.toFixed(3)) };
    const rightClip = { ...orig, id: uid('clip'), start: Number(t.toFixed(3)) };
    ed.clips.splice(idx, 1, leftClip, rightClip);
    selectItem('clip', rightClip.id, false);
    toast(`✂ 已在 ${fmtClock(t)} 处分割片段（可选中任意一段按 Delete 剪除或设 2×/4× 快进）`, 'info', 2600);
  }

  function deleteOrSmartCutAction() {
    if (!ed.duration) return;
    if (ed.selected) {
      if (ed.selected.group === 'clip') {
        const c = ed.clips.find(x => x.id === ed.selected.id);
        if (!c) return;
        const activeLeft = ed.clips.filter(x => !x.deleted && x.id !== c.id);
        if (!c.deleted && !activeLeft.length) {
          toast('不能删除最后唯一保留的视频片段（可先按 Ctrl+B 分割后再删废片段）', 'warning');
          return;
        }
        pushUndo();
        c.deleted = !c.deleted;
        syncPropBar(); renderTimeline(); renderWaveformCanvas(); refreshLosslessHint();
        return;
      }
      $('ed-prop-delete').click();
      return;
    }
    // 未选中任何对象时：在当前播放头处自动切出一段废片并标记剪除
    const vid = $('ed-video');
    const s = clamp(vid.currentTime || 0, ed.trimStart, Math.max(ed.trimStart, ed.trimEnd - 0.3));
    const e = clamp(s + Math.min(2.5, (ed.trimEnd - s) * 0.45), s + 0.2, ed.trimEnd);
    const idx = ed.clips.findIndex(c => !c.deleted && s >= c.start - 0.02 && e <= c.end + 0.02);
    pushUndo();
    if (idx >= 0) {
      const orig = ed.clips[idx];
      const replacement = [];
      if (s - orig.start >= 0.08) replacement.push({ ...orig, id: uid('clip'), end: Number(s.toFixed(3)) });
      const cutClip = { ...orig, id: uid('clip'), start: Number(s.toFixed(3)), end: Number(e.toFixed(3)), deleted: true };
      replacement.push(cutClip);
      if (orig.end - e >= 0.08) replacement.push({ ...orig, id: uid('clip'), start: Number(e.toFixed(3)) });
      ed.clips.splice(idx, 1, ...replacement);
      selectItem('clip', cutClip.id, false);
    } else {
      const cut = { id: uid('cut'), start: s, end: e };
      ed.cuts.push(cut);
      selectItem('cut', cut.id, false);
    }
    renderWaveformCanvas();
    refreshLosslessHint();
  }

  function applyTimelineZoom(nextZoom, anchorClientX = null) {
    const scrollEl = $('ed-tl-scroll');
    const ruler = $('ed-ruler');
    if (!ruler || !scrollEl) return;
    const oldZoom = ed.tlZoom || 1;
    const z = clamp(nextZoom, 1, 16);
    let anchorRatio = (ed.duration > 0 && $('ed-video')) ? (($('ed-video').currentTime || 0) / ed.duration) : 0;
    let cursorOffsetInScroll = scrollEl.clientWidth / 2;

    if (anchorClientX !== null) {
      const sr = scrollEl.getBoundingClientRect();
      cursorOffsetInScroll = clamp(anchorClientX - sr.left, 0, sr.width);
      const oldTotalW = Math.max(1, scrollEl.clientWidth * oldZoom);
      anchorRatio = clamp((scrollEl.scrollLeft + cursorOffsetInScroll) / oldTotalW, 0, 1);
    }

    ed.tlZoom = z;
    if ($('ed-tl-zoom')) $('ed-tl-zoom').value = String(z);
    ruler.style.width = `${(z * 100).toFixed(2)}%`;

    const newTotalW = scrollEl.clientWidth * z;
    scrollEl.scrollLeft = Math.max(0, anchorRatio * newTotalW - cursorOffsetInScroll);
    renderTimeline();
    renderWaveformCanvas();
  }

  function snapTimelineSec(rawSec, excludeId = '', bypass = false) {
    const snapLine = $('ed-tl-snap-line');
    if (bypass || !ed.tlSnap || !ed.duration) {
      if (snapLine) snapLine.style.display = 'none';
      return rawSec;
    }
    const ruler = $('ed-ruler');
    const rW = Math.max(200, ruler?.getBoundingClientRect().width || 600);
    const tolSec = (8 / rW) * ed.duration;
    const vid = $('ed-video');
    const targets = [0, ed.duration, ed.trimStart, ed.trimEnd, vid?.currentTime || 0];
    for (const c of ed.clips) { targets.push(c.start, c.end); }
    for (const list of [ed.cuts, ed.blurs, ed.spotlights, ed.zooms, ed.anns]) {
      for (const it of list) {
        if (it.id === excludeId) continue;
        targets.push(it.start, it.end);
      }
    }
    let best = rawSec, minDiff = tolSec + 1, matched = false;
    for (const tg of targets) {
      const d = Math.abs(rawSec - tg);
      if (d <= tolSec && d < minDiff) { minDiff = d; best = tg; matched = true; }
    }
    if (snapLine) {
      if (matched) {
        snapLine.style.display = 'block';
        snapLine.style.left = `${clamp((best / ed.duration) * 100, 0, 100)}%`;
      } else {
        snapLine.style.display = 'none';
      }
    }
    return best;
  }

  // 零卡顿帧合并丝滑擦洗（防止高频赋值 currentTime 阻塞解码队列）
  function requestSmoothSeek(sec) {
    const vid = $('ed-video');
    if (!vid || !ed.duration) return;
    const clamped = clamp(sec, 0, ed.duration);
    $('ed-time-readout').textContent = `${fmtClock(clamped)} / ${fmtClock(ed.duration)}`;
    $('ed-playhead').style.left = `${clamp((clamped / ed.duration) * 100, 0, 100)}%`;
    if (ed.seekInFlight) {
      ed.pendingSeekSec = clamped;
      return;
    }
    ed.seekInFlight = true;
    ed.pendingSeekSec = null;
    try { vid.currentTime = clamped; } catch { ed.seekInFlight = false; }
  }

  function renderWaveformCanvas() {
    const cvs = $('ed-waveform-canvas');
    const ruler = $('ed-ruler');
    if (!cvs || !ruler) return;
    const cssW = Math.max(240, Math.min(8192, Math.round(ruler.clientWidth || 640)));
    const cssH = 34;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pw = Math.min(8192, Math.round(cssW * dpr));
    const ph = Math.round(cssH * dpr);
    if (cvs.width !== pw || cvs.height !== ph) {
      cvs.width = pw;
      cvs.height = ph;
    }
    const ctx = cvs.getContext('2d');
    ctx.clearRect(0, 0, pw, ph);

    const midY = ph / 2;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, midY); ctx.lineTo(pw, midY); ctx.stroke();

    const peaks = ed.waveformPeaks;
    if (!peaks || !peaks.length || !ed.duration) {
      if (ed.filepath && !ed.waveformHasAudio) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.45)';
        ctx.font = `${Math.round(10 * dpr)}px "Microsoft YaHei UI", sans-serif`;
        ctx.fillText('无音轨 / 静音录屏', 10 * dpr, midY + 3 * dpr);
      }
      return;
    }

    const barStep = Math.max(2 * dpr, pw / Math.min(peaks.length, Math.floor(pw / (2 * dpr))));
    const barW = Math.max(1.2 * dpr, barStep * 0.66);
    const maxAmp = ph * 0.44;

    for (let x = 0; x < pw; x += barStep) {
      const ratio = x / pw;
      const pIdx = Math.min(peaks.length - 1, Math.floor(ratio * peaks.length));
      const amp = Math.max(1.2 * dpr, (peaks[pIdx] / 1000) * maxAmp);
      const sec = ratio * ed.duration;

      let inactive = ed.muteAudio || sec < ed.trimStart || sec > ed.trimEnd;
      if (!inactive) {
        const clip = findActiveClipAt(sec);
        if (clip && (clip.deleted || clip.muted)) inactive = true;
        if (!inactive && ed.cuts.some(c => sec >= c.start && sec <= c.end)) inactive = true;
      }

      ctx.fillStyle = inactive ? 'rgba(100, 116, 139, 0.28)' : (peaks[pIdx] > 780 ? '#34d399' : '#2dd4bf');
      ctx.fillRect(x, midY - amp, barW, amp * 2);
    }
  }

  function updateClockAndPlayhead() {
    const vid = $('ed-video');
    if (!vid || !ed.duration) return;
    let t = vid.currentTime || 0;
    if (!vid.paused) {
      if (t >= ed.trimEnd - 0.02) {
        vid.pause();
        vid.currentTime = ed.trimStart;
        $('ed-btn-play').textContent = '▶ 播放';
        return;
      }
      // 实时跳过已剪除的切片与红色删减段，并实时套用当前片段的独立倍速与独立静音！
      const curClip = findActiveClipAt(t);
      if (curClip && curClip.deleted) {
        const nextValid = ed.clips.find(c => !c.deleted && c.end > curClip.end + 0.02 && c.start >= curClip.start);
        if (nextValid && nextValid.start < ed.trimEnd - 0.02) {
          vid.currentTime = Math.max(ed.trimStart, nextValid.start);
          t = vid.currentTime;
        } else {
          vid.pause();
          vid.currentTime = ed.trimStart;
          $('ed-btn-play').textContent = '▶ 播放';
          return;
        }
      } else if (curClip) {
        const effRate = clamp((ed.shuttleRate > 0 ? ed.shuttleRate : ed.playbackSpeed) * (curClip.speed || 1), 0.25, 8);
        if (Math.abs(vid.playbackRate - effRate) > 0.01) vid.playbackRate = effRate;
        const shouldMute = !!(ed.muteAudio || curClip.muted);
        if (vid.muted !== shouldMute) vid.muted = shouldMute;
      }
      for (const c of ed.cuts) {
        if (t >= c.start && t < c.end - 0.05) {
          vid.currentTime = Math.min(ed.trimEnd, c.end);
          t = vid.currentTime;
          break;
        }
      }

      // 放大时间轴播放时自动平滑横向滚屏跟随播放头
      if (ed.tlZoom > 1.05) {
        const scrollEl = $('ed-tl-scroll');
        const ruler = $('ed-ruler');
        if (scrollEl && ruler) {
          const headPx = (t / ed.duration) * ruler.clientWidth;
          if (headPx > scrollEl.scrollLeft + scrollEl.clientWidth * 0.88 || headPx < scrollEl.scrollLeft) {
            scrollEl.scrollLeft = Math.max(0, headPx - scrollEl.clientWidth * 0.2);
          }
        }
      }
    }
    $('ed-time-readout').textContent = `${fmtClock(t)} / ${fmtClock(ed.duration)}`;
    $('ed-playhead').style.left = `${clamp((t / ed.duration) * 100, 0, 100)}%`;
    renderEditorCanvas();
    updateFloatBar();
  }

  function computeKeptSeconds() {
    const s0 = clamp(ed.trimStart, 0, ed.duration);
    const e0 = clamp(ed.trimEnd, s0, ed.duration);
    let totalOut = 0;
    for (const clip of ed.clips) {
      if (clip.deleted) continue;
      const cs = Math.max(s0, clip.start);
      const ce = Math.min(e0, clip.end);
      if (ce - cs < 0.04) continue;
      // 扣除落在该片段内的附加红色删减区
      let subDur = ce - cs;
      const localCuts = ed.cuts
        .map(c => ({ start: clamp(c.start, cs, ce), end: clamp(c.end, cs, ce) }))
        .filter(c => c.end - c.start >= 0.04)
        .sort((a, b) => a.start - b.start);
      let lastEnd = -1;
      for (const lc of localCuts) {
        const s = Math.max(lc.start, lastEnd);
        if (lc.end > s) { subDur -= (lc.end - s); lastEnd = lc.end; }
      }
      const spd = clamp((clip.speed || 1) * ed.playbackSpeed, 0.25, 8);
      totalOut += Math.max(0, subDur) / spd;
    }
    return totalOut;
  }

  function renderTimeTicks() {
    const ticksEl = $('ed-time-ticks');
    if (!ticksEl || !ed.duration) return;
    const targetTicks = Math.round(10 * (ed.tlZoom || 1));
    const rawStep = ed.duration / Math.max(4, targetTicks);
    const niceSteps = [0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = niceSteps.find(s => s >= rawStep) || 600;
    let html = '';
    for (let t = 0; t < ed.duration; t += step) {
      const pct = (t / ed.duration) * 100;
      const lbl = step < 1 ? fmtClock(t) : fmtClock(t).replace(/\.0$/, '');
      html += `<span class="vkd-nle-tick" style="left:${pct.toFixed(3)}%;">${lbl}</span>`;
      if (t + step / 2 < ed.duration) {
        const subPct = ((t + step / 2) / ed.duration) * 100;
        html += `<span class="vkd-nle-subtick" style="left:${subPct.toFixed(3)}%;"></span>`;
      }
    }
    ticksEl.innerHTML = html;
  }

  function renderTimeline() {
    if (!ed.duration) return;
    renderTimeTicks();
    const pIn = clamp((ed.trimStart / ed.duration) * 100, 0, 100);
    const pOut = clamp((ed.trimEnd / ed.duration) * 100, 0, 100);
    $('ed-trim-mask-l').style.width = `${pIn}%`;
    $('ed-trim-mask-r').style.width = `${Math.max(0, 100 - pOut)}%`;
    $('ed-handle-in').style.left = `${pIn}%`;
    $('ed-handle-out').style.left = `${pOut}%`;

    const kept = computeKeptSeconds();
    const titleAdd = $('ed-title-enable')?.checked ? (parseFloat($('ed-title-dur')?.value) || 0) : 0;
    const delCount = ed.clips.filter(c => c.deleted).length + ed.cuts.length;
    const spdTag = Math.abs(ed.playbackSpeed - 1) > 0.01 ? ` · ${ed.playbackSpeed}×` : '';
    const cropTag = (ed.crop && (ed.crop.w < 0.995 || ed.crop.h < 0.995)) ? ' · 已裁切' : '';
    $('ed-kept-readout').textContent = `成品约 ${fmtClock(kept + titleAdd)}${spdTag}${cropTag} · 分段 ${ed.clips.length}${delCount ? ` (已剪 ${delCount})` : ''} · 特效 ${ed.blurs.length + ed.spotlights.length + ed.zooms.length} · 标注 ${ed.anns.length}`;

    // 渲染剪映式视频分段切片
    const clipsBox = $('ed-track-clips');
    if (clipsBox) {
      clipsBox.innerHTML = ed.clips.map((c, idx) => {
        const left = clamp((c.start / ed.duration) * 100, 0, 99.6);
        const width = Math.max(0.5, clamp(((c.end - c.start) / ed.duration) * 100, 0.4, 100 - left));
        const isSel = ed.selected?.group === 'clip' && ed.selected.id === c.id;
        const badges = [];
        if (c.deleted) badges.push('🗑 已剪除 (点此可恢复)');
        else {
          if (ed.clips.length > 1) badges.push(`#${idx + 1}`);
          if (Math.abs((c.speed || 1) - 1) > 0.01) badges.push(`⚡${c.speed}×`);
          if (c.muted) badges.push('🔇');
        }
        return `<div class="vkd-ed-clip ${c.deleted ? 'deleted' : ''} ${isSel ? 'selected' : ''}" data-clip-id="${escapeHtml(c.id)}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%;" title="片段 ${idx + 1} (${fmtClock(c.start)} ~ ${fmtClock(c.end)}) · 点击可选中单独调速/静音/剪除">${badges.length ? `<span class="vkd-ed-clip-tag">${escapeHtml(badges.join(' '))}</span>` : ''}</div>`;
      }).join('');
      clipsBox.querySelectorAll('[data-clip-id]').forEach(el => {
        el.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.stopPropagation();
          selectItem('clip', el.dataset.clipId, false);
        });
      });
    }

    // 同步时间轴顶部片段快捷调速条
    const quickBar = $('ed-tl-clip-quick');
    if (quickBar) {
      if (ed.selected?.group === 'clip') {
        const c = ed.clips.find(x => x.id === ed.selected.id);
        if (c) {
          quickBar.style.display = 'inline-flex';
          $('ed-tl-clip-tag').textContent = `${fmtClock(c.start)}~${fmtClock(c.end)}`;
          quickBar.querySelectorAll('[data-tl-spd]').forEach(b => {
            b.classList.toggle('active', !c.deleted && Math.abs(parseFloat(b.dataset.tlSpd) - (c.speed || 1)) < 0.05);
          });
          $('ed-tl-clip-mute').classList.toggle('active', !!c.muted);
          $('ed-tl-clip-del').textContent = c.deleted ? '↩ 恢复片段' : '🗑 剪除';
        } else {
          quickBar.style.display = 'none';
        }
      } else {
        quickBar.style.display = 'none';
      }
    }

    const mkSeg = (group, item, cls, label) => {
      const left = clamp((item.start / ed.duration) * 100, 0, 99.2);
      const width = Math.max(1.2, clamp(((item.end - item.start) / ed.duration) * 100, 1.0, 100 - left));
      const isSel = ed.selected?.group === group && ed.selected.id === item.id;
      return `<div class="vkd-ed-seg ${cls} ${isSel ? 'selected' : ''}" data-seg-group="${group}" data-seg-id="${escapeHtml(item.id)}" style="left:${left.toFixed(3)}%;width:${width.toFixed(3)}%;" title="${escapeHtml(label)} (${fmtClock(item.start)}~${fmtClock(item.end)})">${escapeHtml(label)}</div>`;
    };

    $('ed-track-cuts').innerHTML = ed.cuts.map((c, i) => mkSeg('cut', c, 'cut', `✂ 删减${i + 1}`)).join('');
    if ($('ed-track-blur')) {
      $('ed-track-blur').innerHTML = ed.blurs.map(b => mkSeg('blur', b, 'blur', b.style === 'mosaic' ? '▦ 马赛克' : '▨ 模糊')).join('');
    }
    $('ed-track-fx').innerHTML = [
      ...ed.zooms.map(z => mkSeg('zoom', z, 'zoom', `🔍 ${z.scale.toFixed(1)}×`)),
      ...ed.spotlights.map(s => mkSeg('spot', s, 'spot', '🔦 聚光灯')),
    ].join('');
    $('ed-track-ann').innerHTML = ed.anns.map(a => {
      const firstLine = String(a.text || '').split('\n')[0];
      const map = {
        text: `T ${firstLine || '文字'}`,
        callout: `💬 ${firstLine || '气泡'}`,
        keystroke: `⌨ ${a.text || '快捷键'}`,
        arrow: '↗ 箭头',
        rect: '▭ 方框',
        ellipse: '⭕ 椭圆',
        pen: '✏ 画笔',
        highlight: '🖍 荧光',
        step: `① 步骤${a.stepNum}`,
        watermark: '🏷 水印',
      };
      return mkSeg('ann', a, 'ann', map[a.kind] || '标注');
    }).join('');

    document.querySelectorAll('#ed-ruler .vkd-ed-seg').forEach(el => {
      el.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        const grp = el.dataset.segGroup;
        const id = el.dataset.segId;
        selectItem(grp, id, false);
        const item = findItem(grp, id);
        if (!item) return;
        const rect = el.getBoundingClientRect();
        const relX = e.clientX - rect.left;
        const edge = relX <= 8 ? 'seg-resize-l' : (relX >= rect.width - 8 ? 'seg-resize-r' : 'seg-move');
        pushUndo();
        ed.dragging = { mode: edge, item, startX: e.clientX, origStart: item.start, origEnd: item.end };
      });
    });
  }

  function findItem(group, id) {
    const map = { clip: ed.clips, cut: ed.cuts, blur: ed.blurs, spot: ed.spotlights, zoom: ed.zooms, ann: ed.anns };
    return (map[group] || []).find(x => x.id === id) || null;
  }

  function findSelectedItem() {
    if (!ed.selected) return null;
    return findItem(ed.selected.group, ed.selected.id);
  }

  function selectItem(group, id, seekTo = false) {
    ed.selected = { group, id };
    const item = findSelectedItem();
    if (item && seekTo) $('ed-video').currentTime = clamp(item.start + 0.05, 0, ed.duration);
    switchInspectorTab('props');
    syncPropBar();
    renderTimeline();
    renderEditorCanvas();
    updateFloatBar();
  }

  function duplicateSelectedItem() {
    const item = findSelectedItem();
    if (!item || !ed.selected || ed.selected.group === 'clip' || ed.selected.group === 'cut') return;
    pushUndo();
    const copy = JSON.parse(JSON.stringify(item));
    copy.id = uid(ed.selected.group);
    if (typeof copy.x === 'number') copy.x = clamp(copy.x + 0.03, 0, 0.94);
    if (typeof copy.y === 'number') copy.y = clamp(copy.y + 0.03, 0, 0.94);
    if (typeof copy.x2 === 'number') copy.x2 = clamp(copy.x2 + 0.03, 0, 0.98);
    if (typeof copy.y2 === 'number') copy.y2 = clamp(copy.y2 + 0.03, 0, 0.98);
    if (typeof copy.cx === 'number') copy.cx = clamp(copy.cx + 0.03, 0.02, 0.96);
    if (typeof copy.cy === 'number') copy.cy = clamp(copy.cy + 0.03, 0.02, 0.96);
    if (typeof copy.tx === 'number') copy.tx = clamp(copy.tx + 0.03, 0.02, 0.98);
    if (typeof copy.ty === 'number') copy.ty = clamp(copy.ty + 0.03, 0.02, 0.98);
    if (Array.isArray(copy.pts)) copy.pts = copy.pts.map(p => [clamp(p[0] + 0.03, 0, 1), clamp(p[1] + 0.03, 0, 1)]);
    if (copy.kind === 'step') copy.stepNum = ed.stepCounter++;
    const map = { blur: ed.blurs, spot: ed.spotlights, zoom: ed.zooms, ann: ed.anns };
    map[ed.selected.group]?.push(copy);
    selectItem(ed.selected.group, copy.id, false);
    toast('已复制选中元素', 'info', 1400);
  }

  function syncPropBar() {
    const item = findSelectedItem();
    const label = $('ed-prop-label');
    const show = (id, on, mode = 'flex') => { const el = $(id); if (el) el.style.display = on ? mode : 'none'; };
    show('ed-prop-color-wrap', false);
    show('ed-prop-text-wrap', false);
    show('ed-prop-size-wrap', false);
    show('ed-prop-stroke-wrap', false);
    show('ed-prop-blur-wrap', false);
    show('ed-prop-spot-wrap', false);
    show('ed-prop-zoom-wrap', false);
    show('ed-prop-time-wrap', false);
    show('ed-prop-clip-wrap', false);

    if (item) {
      const g = ed.selected.group;
      if (g === 'clip') {
        label.textContent = item.deleted ? '已选中：被剪除的视频片段（可一键恢复）' : '已选中：视频分段（支持单独快进/静音/剪除）';
        show('ed-prop-clip-wrap', true);
        $('ed-prop-clip-range').textContent = `${fmtClock(item.start)} ~ ${fmtClock(item.end)}`;
        document.querySelectorAll('#ed-clip-speed-btns [data-clip-spd]').forEach(b => {
          b.classList.toggle('active', Math.abs(parseFloat(b.dataset.clipSpd) - (item.speed || 1)) < 0.05);
        });
        $('ed-clip-mute').checked = !!item.muted;
        const delBtn = $('ed-clip-toggle-del');
        delBtn.textContent = item.deleted ? '↩ 恢复此片段' : '🗑 剪除此片段 (Delete)';
        delBtn.className = item.deleted ? 'vkd-btn vkd-btn-primary vkd-btn-xs' : 'vkd-btn vkd-btn-danger vkd-btn-xs';
        return;
      }

      const names = { cut: '选中：红色删减区间', blur: '选中：隐私打码区域', spot: '选中：聚光灯焦点区', zoom: '选中：局部放大取景框', ann: '选中：画面标注元素' };
      label.textContent = names[g] || '已选中对象';
      show('ed-prop-time-wrap', true);
      $('ed-prop-start').value = item.start.toFixed(1);
      $('ed-prop-end').value = item.end.toFixed(1);
      if (g === 'blur') {
        show('ed-prop-blur-wrap', true);
        $('ed-prop-blur-style').value = item.style || 'blur';
        $('ed-prop-blur-strength').value = item.strength || 65;
      } else if (g === 'spot') {
        show('ed-prop-spot-wrap', true);
        const pct = Math.round((item.dim ?? 0.62) * 100);
        $('ed-prop-spot-dim').value = String(pct);
        $('ed-prop-spot-val').textContent = `${pct}%`;
      } else if (g === 'zoom') {
        show('ed-prop-zoom-wrap', true);
        $('ed-prop-zoom-scale').value = item.scale || 1.8;
        $('ed-prop-zoom-val').textContent = `${Number(item.scale || 1.8).toFixed(1)}x`;
      } else if (g === 'ann') {
        if (item.kind !== 'keystroke') {
          show('ed-prop-color-wrap', true);
          $('ed-prop-color').value = item.color || '#ef4444';
        }
        if (['arrow', 'rect', 'ellipse', 'pen'].includes(item.kind)) {
          show('ed-prop-stroke-wrap', true);
          $('ed-prop-stroke').value = String(item.strokeWidth || 4.5);
          $('ed-prop-stroke-val').textContent = String(item.strokeWidth || 4.5);
        }
        if (['text', 'watermark', 'callout', 'keystroke'].includes(item.kind)) {
          show('ed-prop-text-wrap', true);
          show('ed-prop-size-wrap', true);
          $('ed-prop-text').value = item.text || '';
          $('ed-prop-fontsize').value = item.fontSize || 28;
        } else if (item.kind === 'step') {
          show('ed-prop-size-wrap', true);
          $('ed-prop-fontsize').value = item.fontSize || 24;
        }
      }
      return;
    }

    const tips = {
      select: '选择模式：单击选中画布元素即浮出就近工具条，拖圆点缩放，双击文字原地修改，方向键 1px 微调；底部点 Ctrl+B 可一刀分割片段。',
      crop: '比例裁剪：支持 16:9 / 9:16 / 1:1 等比例框选，点「应用裁剪」后画布直接切换为裁切后画幅，打码与标注坐标 100% 精准对齐。',
      blur: '模糊/马赛克打码：在敏感信息上拖框即可实时打码（画完自动回到选择态微调；双击左侧按钮可锁定连续打码 📌）。',
      spotlight: '聚光灯聚焦：拖框照亮重点区域，四周自动柔和压暗。',
      zoom: '局部放大镜：在重点位置点击或拖框，生成 16:9 放大取景框，拖四角可直接调整放大倍率。',
      arrow: '流线型指示箭头：拖拽绘制现代锥形箭头，松手后拖中间黄菱形即可掰弯成优雅的弧线箭头！',
      callout: '指向气泡框：点击画面直接原地打字，拖动黄菱形尾巴尖端可指向任意按钮。',
      text: '原地文字：点击画面任意位置光标直接闪烁打字（支持回车换行，Ctrl+Enter 完成）。',
      rect: '圆角高亮方框：拖拽框出重点区域，可在悬浮条一键开启半透填充底色。',
      ellipse: '平滑椭圆圈：拖拽圈出重点内容。',
      pen: '防抖自由画笔：按住鼠标自由圈画，自动贝塞尔平滑去锯齿。',
      highlight: '荧光马克笔：拖拽划出半透明荧光高亮带。',
      step: `步骤圆标：连续点击画面依次标出 ① ② ③（下一个序号：${ed.stepCounter}，按 Esc 回到选择）。`,
      keystroke: '3D 快捷键贴纸：点击画面后直接按下组合键（如 Ctrl+C），自动生成立体机械键帽贴纸。',
      watermark: '角标水印：点击画面原地输入全片半透明水印。',
    };
    label.textContent = tips[ed.tool] || '';
    if (ed.tool === 'blur') show('ed-prop-blur-wrap', true);
    else if (ed.tool === 'spotlight') show('ed-prop-spot-wrap', true);
    else if (ed.tool === 'zoom') show('ed-prop-zoom-wrap', true);
    else if (['text', 'callout', 'arrow', 'rect', 'ellipse', 'pen', 'highlight', 'step', 'keystroke', 'watermark'].includes(ed.tool)) {
      if (ed.tool !== 'keystroke') show('ed-prop-color-wrap', true);
      if (['arrow', 'rect', 'ellipse', 'pen'].includes(ed.tool)) show('ed-prop-stroke-wrap', true);
      if (['text', 'callout', 'watermark'].includes(ed.tool)) show('ed-prop-size-wrap', true);
    }
  }

  function buildAnnotationPngLayers() {
    if (!ed.anns.length || !ed.meta) return [];
    const hasCrop = ed.crop && (ed.crop.w < 0.995 || ed.crop.h < 0.995);
    const W = Math.max(320, hasCrop ? Math.round(ed.crop.w * ed.meta.width) : (ed.meta.width || 1280));
    const H = Math.max(240, hasCrop ? Math.round(ed.crop.h * ed.meta.height) : (ed.meta.height || 720));
    const groups = new Map();
    for (const a of ed.anns) {
      const key = `${a.start.toFixed(2)}_${a.end.toFixed(2)}`;
      if (!groups.has(key)) groups.set(key, { start: a.start, end: a.end, items: [] });
      groups.get(key).items.push(a);
    }
    const layers = [];
    const savedInline = ed.inlineEditingId;
    ed.inlineEditingId = '';
    try {
      for (const g of groups.values()) {
        const c = document.createElement('canvas');
        c.width = W;
        c.height = H;
        const ctx = c.getContext('2d');
        for (const item of g.items) drawAnnotationItem(ctx, item, W, H, false, false);
        layers.push({ start: g.start, end: g.end, pngDataUrl: c.toDataURL('image/png') });
      }
    } finally {
      ed.inlineEditingId = savedInline;
    }
    return layers;
  }

  function buildTitlePagePayload() {
    if (!$('ed-title-enable').checked || !ed.meta) return null;
    const isVert = ed.outputPreset === 'vertical_9_16' && ed.exportMode !== 'gif';
    const W = isVert ? 1080 : Math.max(640, ed.meta.width || 1280);
    const H = isVert ? 1920 : Math.max(360, ed.meta.height || 720);
    const theme = $('ed-title-theme').value || 'tech';
    const mainTxt = ($('ed-title-main').value || '操作演示教程').trim();
    const subTxt = ($('ed-title-sub').value || '').trim();
    const dur = clamp(parseFloat($('ed-title-dur').value) || 2.5, 1, 10);

    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const ctx = c.getContext('2d');
    const grad = ctx.createLinearGradient(0, 0, W, H);
    if (theme === 'light') { grad.addColorStop(0, '#f8fafc'); grad.addColorStop(1, '#dbeafe'); }
    else if (theme === 'dark') { grad.addColorStop(0, '#090d16'); grad.addColorStop(1, '#1e293b'); }
    else { grad.addColorStop(0, '#0f172a'); grad.addColorStop(0.55, '#1e3a8a'); grad.addColorStop(1, '#4c1d95'); }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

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

    return { enabled: true, position: $('ed-title-pos').value === 'end' ? 'end' : 'start', duration: dur, pngDataUrl: c.toDataURL('image/png') };
  }

  // 修复原截图漏打码/漏裁剪问题：完整合成「裁剪后原画 + 隐私模糊/马赛克 + 聚光灯 + 矢量标注」
  async function saveCurrentFrameSnapshot() {
    const vid = $('ed-video');
    if (!vid || !ed.filepath || !vid.videoWidth) { toast('请先加载视频再截图', 'warning'); return; }
    closeInlineTextEditor(true);
    try {
      const vw = vid.videoWidth;
      const vh = vid.videoHeight;
      const cv = (ed.crop && (ed.crop.w < 0.995 || ed.crop.h < 0.995)) ? ed.crop : { x: 0, y: 0, w: 1, h: 1 };
      const outW = Math.max(64, Math.round(vw * cv.w));
      const outH = Math.max(64, Math.round(vh * cv.h));

      const c = document.createElement('canvas');
      c.width = outW;
      c.height = outH;
      const ctx = c.getContext('2d');
      ctx.drawImage(vid, cv.x * vw, cv.y * vh, cv.w * vw, cv.h * vh, 0, 0, outW, outH);

      const t = vid.currentTime || 0;
      for (const b of ed.blurs) {
        if (t >= b.start && t <= b.end) renderBlurToContext(ctx, vid, b, outW, outH, cv, false);
      }
      for (const sp of ed.spotlights) {
        if (t >= sp.start && t <= sp.end) renderSpotlightToContext(ctx, sp, outW, outH, false);
      }
      for (const a of ed.anns) {
        if (t >= a.start && t <= a.end) drawAnnotationItem(ctx, a, outW, outH, false, false);
      }

      const res = await api('video/editor-snapshot', {
        pngDataUrl: c.toDataURL('image/png'),
        inputPath: ed.filepath,
        outputDir: recState.outputDir || '',
      });
      toast(`✅ 高清截图已保存（含打码与标注）：${window.electronAPI?.pathBasename?.(res.filepath) || ''}`, 'success');
    } catch (err) {
      toast('截图失败：' + (err?.message || err), 'error');
    }
  }

  async function runExport() {
    if (!ed.filepath) { toast('请先加载一个视频', 'warning'); return; }
    if (ed.exportJobId) return;
    closeInlineTextEditor(true);
    switchInspectorTab('export');
    refreshLosslessHint();

    const jobId = uid('ed');
    ed.exportJobId = jobId;
    $('ed-btn-export').disabled = true;
    $('ed-btn-top-export').disabled = true;
    $('ed-btn-stop-export').style.display = '';
    $('ed-btn-play-out').style.display = 'none';
    $('ed-btn-reveal-out').style.display = 'none';
    $('ed-btn-send-compress').style.display = 'none';
    $('ed-export-fill').style.width = '4%';
    const wantLossless = !!$('ed-lossless-copy')?.checked && isPureLosslessEligibleNow();
    $('ed-export-status').textContent = wantLossless ? '⚡ 正在执行无损流拷贝极速秒导…' : '正在合成图层并启动 FFmpeg 硬件加速渲染…';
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
        clips: ed.clips.map(c => ({ start: c.start, end: c.end, speed: c.speed || 1, muted: !!c.muted, deleted: !!c.deleted })),
        cutSegments: ed.cuts.map(c => ({ start: c.start, end: c.end })),
        allowLosslessCopy: wantLossless,
        blurs: ed.blurs.map(b => ({ x: b.x, y: b.y, w: b.w, h: b.h, start: b.start, end: b.end, style: b.style, strength: b.strength })),
        spotlights: ed.spotlights.map(s => ({ x: s.x, y: s.y, w: s.w, h: s.h, start: s.start, end: s.end, dim: s.dim })),
        zooms: ed.zooms.map(z => ({ cx: z.cx, cy: z.cy, scale: z.scale, ease: z.ease, start: z.start, end: z.end })),
        crop: ed.crop,
        playbackSpeed: ed.playbackSpeed,
        audioVolume: ed.audioVolume,
        muteAudio: ed.muteAudio,
        audioFadeIn: ed.audioFadeIn,
        audioFadeOut: ed.audioFadeOut,
        voicePreset: ed.voicePreset,
        voiceOrigin: ed.voiceOrigin || 'male',
        bgmPath: ed.bgmPath,
        bgmVolume: ed.bgmVolume,
        outputPreset: ed.outputPreset,
        annotationLayers,
        titlePage,
        gifFps: parseInt($('ed-gif-fps').value, 10) || 12,
        gifWidth: parseInt($('ed-gif-width').value, 10) || 640,
        useGpu: true,
        jobId,
      });

      ed.lastExportPath = res.filepath;
      $('ed-export-fill').style.width = '100%';
      const tag = res.lossless ? '⚡ 无损极速秒导完成' : '✅ 导出成功';
      $('ed-export-status').textContent = `${tag}：${window.electronAPI?.pathBasename?.(res.filepath) || res.filepath}（${formatBytes(res.filesize || 0)}）`;
      $('ed-btn-play-out').style.display = '';
      $('ed-btn-reveal-out').style.display = '';
      if (ed.exportMode !== 'mp3' && ed.exportMode !== 'gif') $('ed-btn-send-compress').style.display = '';
      toast(res.lossless ? '⚡ 无损秒导完成！' : '视频导出完成！', 'success');
    } catch (err) {
      $('ed-export-status').textContent = `❌ ${err?.message || '导出失败'}`;
      toast('导出失败：' + (err?.message || err), 'error');
    } finally {
      ed.exportJobId = '';
      $('ed-btn-export').disabled = false;
      $('ed-btn-top-export').disabled = false;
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
      if (dir) { recState.outputDir = dir; $('rec-output-dir').value = dir; }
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

    // 实时变声 UI 联动（记住「我的原声」与上次选择的音色）
    const VOICE_PREF_KEY = 'vkd_voice_prefs_v2';
    try {
      const saved = JSON.parse(localStorage.getItem(VOICE_PREF_KEY) || '{}');
      if (saved.origin === 'female' || saved.origin === 'male') $('rec-voice-origin').value = saved.origin;
      if (saved.preset && $('rec-voice-preset').querySelector(`option[value="${saved.preset}"]`)) $('rec-voice-preset').value = saved.preset;
      if (Number.isFinite(saved.semi)) $('rec-voice-semitones').value = String(saved.semi);
      if (Number.isFinite(saved.formant)) $('rec-voice-formant').value = String(saved.formant);
    } catch { }
    const saveVoicePrefs = () => {
      try {
        localStorage.setItem(VOICE_PREF_KEY, JSON.stringify({
          origin: $('rec-voice-origin').value,
          preset: $('rec-voice-preset').value,
          semi: parseFloat($('rec-voice-semitones').value) || 0,
          formant: parseFloat($('rec-voice-formant').value) || 0,
        }));
      } catch { }
    };
    const syncVoiceUi = () => {
      const v = $('rec-voice-preset').value;
      const active = v !== 'none';
      $('rec-voice-origin-wrap').style.display = active && v !== 'custom' ? 'inline-flex' : 'none';
      $('rec-voice-custom-wrap').style.display = v === 'custom' ? 'flex' : 'none';
      $('rec-voice-target').style.display = active ? '' : 'none';
      $('rec-voice-preview-btn').style.display = active ? '' : 'none';
      const s = parseFloat($('rec-voice-semitones').value) || 0;
      $('rec-voice-semi-val').textContent = `${s > 0 ? '+' : ''}${s} 半音`;
      const f = parseFloat($('rec-voice-formant').value) || 0;
      $('rec-voice-formant-val').textContent = f === 0 ? '原音色' : `${f > 0 ? '清亮 +' : '厚重 '}${f}%`;
    };
    ['rec-voice-preset', 'rec-voice-origin'].forEach(id => $(id).addEventListener('change', () => { syncVoiceUi(); saveVoicePrefs(); }));
    ['rec-voice-semitones', 'rec-voice-formant'].forEach(id => $(id).addEventListener('input', () => { syncVoiceUi(); saveVoicePrefs(); }));
    syncVoiceUi();
    $('rec-voice-preview-btn').addEventListener('click', previewVoiceChanger);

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
      for (const s of recState.recoverable) await api('video/recorder-discard', { sessionId: s.sessionId }).catch(() => { });
      await loadRecoverableAndHistory();
      toast('已清理旧录屏缓存', 'info');
    });

    window.electronAPI?.onRecorderUiEvent?.((ev) => {
      if (!ev) return;
      if (ev.type === 'stop') stopRecording();
      else if (ev.type === 'pause-toggle') { if (!!ev.paused !== recState.paused) togglePauseRecording(true); }
      else if (ev.type === 'zoom-toggle') recState.zoomActive = !!ev.active;
    });
    window.electronAPI?.onRecorderCursor?.((pt) => { if (pt) recState.cursor = pt; });
    window.electronAPI?.onVideoEditorProgress?.((p) => {
      if (!p || p.jobId !== ed.exportJobId) return;
      if (typeof p.percent === 'number') $('ed-export-fill').style.width = `${clamp(p.percent, 0, 100)}%`;
      if (p.message) $('ed-export-status').textContent = `${p.message}${p.speed ? ` (${p.speed})` : ''} ${Math.round(p.percent || 0)}%`;
    });
  }

  function applyResizeBox(init, handle, dx, dy) {
    let x = init.x, y = init.y, w = init.w, h = init.h;
    if (handle.includes('e')) w = clamp(init.w + dx, 0.03, 1 - init.x);
    if (handle.includes('s')) h = clamp(init.h + dy, 0.03, 1 - init.y);
    if (handle.includes('w')) {
      const nx = clamp(init.x + dx, 0, init.x + init.w - 0.03);
      w = init.x + init.w - nx;
      x = nx;
    }
    if (handle.includes('n')) {
      const ny = clamp(init.y + dy, 0, init.y + init.h - 0.03);
      h = init.y + init.h - ny;
      y = ny;
    }
    return { x, y, w, h };
  }

  // 画布平移智能磁吸居中与边缘参考线
  function computeCanvasSnap(nx, ny, wNorm, hNorm, excludeId, bypass) {
    ed.snapGuides.x = null;
    ed.snapGuides.y = null;
    if (bypass) return { x: nx, y: ny };
    const cx = nx + wNorm / 2;
    const cy = ny + hNorm / 2;
    const tol = 0.014;
    let outX = nx, outY = ny;
    if (Math.abs(cx - 0.5) <= tol) {
      outX = 0.5 - wNorm / 2;
      ed.snapGuides.x = 0.5;
    }
    if (Math.abs(cy - 0.5) <= tol) {
      outY = 0.5 - hNorm / 2;
      ed.snapGuides.y = 0.5;
    }
    const t = $('ed-video')?.currentTime || 0;
    const W = ed.stageW || 640, H = ed.stageH || 360;
    const ctx = $('ed-canvas').getContext('2d');
    for (const a of ed.anns) {
      if (a.id === excludeId || t < a.start || t > a.end) continue;
      const bb = getAnnotationBox(a, W, H, ctx);
      const ax = bb.x / W, ay = bb.y / H, acx = (bb.x + bb.w / 2) / W, acy = (bb.y + bb.h / 2) / H;
      if (ed.snapGuides.x === null && Math.abs(nx - ax) <= tol * 0.8) { outX = ax; ed.snapGuides.x = ax; }
      else if (ed.snapGuides.x === null && Math.abs(cx - acx) <= tol * 0.8) { outX = acx - wNorm / 2; ed.snapGuides.x = acx; }
      if (ed.snapGuides.y === null && Math.abs(ny - ay) <= tol * 0.8) { outY = ay; ed.snapGuides.y = ay; }
      else if (ed.snapGuides.y === null && Math.abs(cy - acy) <= tol * 0.8) { outY = acy - hNorm / 2; ed.snapGuides.y = acy; }
    }
    return { x: outX, y: outY };
  }

  function bindEditorEvents() {
    const vid = $('ed-video');
    const canvas = $('ed-canvas');
    const ruler = $('ed-ruler');
    const tlScroll = $('ed-tl-scroll');

    const tick = () => {
      if (!vid.paused && !vid.ended) {
        updateClockAndPlayhead();
        ed.rafId = requestAnimationFrame(tick);
      }
    };
    vid.addEventListener('play', () => { $('ed-btn-play').textContent = '⏸ 暂停'; cancelAnimationFrame(ed.rafId); ed.rafId = requestAnimationFrame(tick); });
    vid.addEventListener('pause', () => { ed.shuttleRate = 0; $('ed-btn-play').textContent = '▶ 播放'; cancelAnimationFrame(ed.rafId); updateClockAndPlayhead(); });
    vid.addEventListener('timeupdate', updateClockAndPlayhead);
    vid.addEventListener('seeked', () => {
      ed.seekInFlight = false;
      if (ed.pendingSeekSec !== null) {
        const next = ed.pendingSeekSec;
        ed.pendingSeekSec = null;
        requestSmoothSeek(next);
      } else {
        updateClockAndPlayhead();
      }
    });

    if (typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        syncEditorCanvasSize();
        renderWaveformCanvas();
      }).observe($('ed-stage-wrap'));
    }

    // 原地文字框键盘提交与失焦提交
    const inlineTa = $('ed-inline-text');
    inlineTa?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) {
        e.preventDefault();
        closeInlineTextEditor(true);
      }
    });
    inlineTa?.addEventListener('blur', () => {
      if (ed.inlineEditingId) closeInlineTextEditor(true);
    });

    // 3D 快捷键捕获弹窗事件
    const keyInp = $('ed-keycap-input');
    keyInp?.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        e.preventDefault();
        commitKeycapPopover();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeKeycapPopover();
        return;
      }
      const mods = [];
      if (e.ctrlKey) mods.push('Ctrl');
      if (e.altKey) mods.push('Alt');
      if (e.shiftKey) mods.push('Shift');
      if (e.metaKey) mods.push('Win');
      const ignore = ['Control', 'Alt', 'Shift', 'Meta'];
      if (mods.length || /^F\d{1,2}$|^Tab$|^Space$/i.test(e.code)) {
        e.preventDefault();
        let mainKey = ignore.includes(e.key) ? '' : (e.code === 'Space' ? 'Space' : (e.key.length === 1 ? e.key.toUpperCase() : e.key));
        const parts = [...mods, ...(mainKey ? [mainKey] : [])];
        if (parts.length) keyInp.value = parts.join(' + ');
      }
    });
    $('ed-keycap-ok')?.addEventListener('click', commitKeycapPopover);
    $('ed-keycap-cancel')?.addEventListener('click', closeKeycapPopover);

    // 悬浮快捷工具条交互（零内联 onclick）
    $('ed-float-bar')?.addEventListener('mousedown', (e) => e.stopPropagation());
    $('ed-float-bar')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const item = findSelectedItem();
      if (!item || !ed.selected) return;
      const colDot = e.target.closest('[data-fb-color]');
      if (colDot && ed.selected.group === 'ann') {
        pushUndo();
        item.color = colDot.dataset.fbColor;
        ed.defaultColor = item.color;
        if ($('ed-prop-color')) $('ed-prop-color').value = item.color;
        renderEditorCanvas(); updateFloatBar();
        return;
      }
      const lwBtn = e.target.closest('[data-fb-lw]');
      if (lwBtn && ed.selected.group === 'ann') {
        pushUndo();
        item.strokeWidth = parseFloat(lwBtn.dataset.fbLw);
        ed.defaultStroke = item.strokeWidth;
        syncPropBar(); renderEditorCanvas(); updateFloatBar();
        return;
      }
      const actBtn = e.target.closest('[data-fb-act]');
      if (actBtn) {
        const act = actBtn.dataset.fbAct;
        pushUndo();
        if (act === 'blur-gauss') { item.style = 'blur'; }
        else if (act === 'blur-mosaic') { item.style = 'mosaic'; }
        else if (act.startsWith('zoom-')) { item.scale = parseFloat(act.slice(5)) || 2.0; }
        else if (act === 'arrow-curve') {
          const W = ed.stageW || 640, H = ed.stageH || 360;
          const cp = getArrowControlPoint(item, W, H);
          if (cp.isCurved) { delete item.cx; delete item.cy; }
          else {
            const dx = item.x2 - item.x, dy = item.y2 - item.y;
            item.cx = clamp((item.x + item.x2) / 2 - dy * 0.24, 0.02, 0.98);
            item.cy = clamp((item.y + item.y2) / 2 + dx * 0.24, 0.02, 0.98);
          }
        } else if (act === 'rect-fill') { item.filled = !item.filled; }
        else if (act === 'font-dec') { item.fontSize = clamp((item.fontSize || 26) - 4, 14, 96); }
        else if (act === 'font-inc') { item.fontSize = clamp((item.fontSize || 26) + 4, 14, 96); }
        else if (act.startsWith('tstyle-')) { item.textStyle = act.slice(7); }
        else if (act === 'text-edit') { openInlineTextEditor(item, false); return; }
        else if (act === 'key-edit') { openKeycapPopover(null, item); return; }
        syncPropBar(); renderTimeline(); renderEditorCanvas(); updateFloatBar();
      }
    });
    $('ed-fb-dup')?.addEventListener('click', duplicateSelectedItem);
    $('ed-fb-full')?.addEventListener('click', () => $('ed-prop-full-dur')?.click());
    $('ed-fb-del')?.addEventListener('click', () => $('ed-prop-delete')?.click());

    // 检视器 Tab
    document.querySelectorAll('.vkd-ins-tab').forEach(btn => {
      btn.addEventListener('click', () => switchInspectorTab(btn.dataset.insTab));
    });

    // 播控、逐帧步进与速度/音量同步
    $('ed-btn-play').addEventListener('click', () => {
      if (!ed.filepath) return;
      closeInlineTextEditor(true);
      if (vid.paused) {
        if (vid.currentTime < ed.trimStart || vid.currentTime >= ed.trimEnd - 0.05) vid.currentTime = ed.trimStart;
        const c = findActiveClipAt(vid.currentTime);
        if (c && c.deleted) {
          const nv = ed.clips.find(x => !x.deleted && x.end > ed.trimStart + 0.02);
          if (nv) vid.currentTime = Math.max(ed.trimStart, nv.start);
        }
        vid.play().catch(() => { });
      } else vid.pause();
    });
    const stepBySec = (delta) => {
      if (!ed.filepath) return;
      vid.pause();
      requestSmoothSeek(clamp((vid.currentTime || 0) + delta, 0, ed.duration));
    };
    const frameStep = () => 1 / Math.max(15, Math.min(60, Math.round(ed.meta?.fps || 30)));
    $('ed-btn-frame-prev')?.addEventListener('click', () => stepBySec(-frameStep()));
    $('ed-btn-frame-next')?.addEventListener('click', () => stepBySec(frameStep()));
    $('ed-btn-step-back').addEventListener('click', () => stepBySec(-1));
    $('ed-btn-step-fwd').addEventListener('click', () => stepBySec(1));

    const setSpeed = (val) => {
      ed.playbackSpeed = clamp(val, 0.5, 4.0);
      vid.playbackRate = ed.playbackSpeed;
      $('ed-speed-quick').value = String(ed.playbackSpeed);
      $('ed-speed-range').value = String(ed.playbackSpeed);
      $('ed-speed-val').textContent = `${ed.playbackSpeed}×`;
      renderTimeline();
      refreshLosslessHint();
    };
    $('ed-speed-quick').addEventListener('change', () => setSpeed(parseFloat($('ed-speed-quick').value)));
    $('ed-speed-range').addEventListener('input', () => setSpeed(parseFloat($('ed-speed-range').value)));

    const setVolume = (pct) => {
      const clamped = clamp(pct, 0, 200);
      ed.audioVolume = clamped / 100;
      vid.volume = Math.min(1, ed.audioVolume);
      $('ed-audio-vol').value = String(clamped);
      $('ed-vol-quick').value = String(Math.min(1, ed.audioVolume));
      $('ed-vol-val').textContent = `${Math.round(clamped)}%`;
      refreshLosslessHint();
    };
    $('ed-audio-vol').addEventListener('input', () => setVolume(parseFloat($('ed-audio-vol').value)));
    $('ed-vol-quick').addEventListener('input', () => setVolume(parseFloat($('ed-vol-quick').value) * 100));
    const setMute = (m) => {
      ed.muteAudio = !!m;
      vid.muted = ed.muteAudio;
      $('ed-mute-audio').checked = ed.muteAudio;
      $('ed-btn-mute-quick').textContent = ed.muteAudio ? '🔇' : '🔊';
      renderWaveformCanvas();
      refreshLosslessHint();
    };
    $('ed-mute-audio').addEventListener('change', () => setMute($('ed-mute-audio').checked));
    $('ed-btn-mute-quick').addEventListener('click', () => setMute(!ed.muteAudio));
    $('ed-fade-in').addEventListener('change', () => { ed.audioFadeIn = clamp(parseFloat($('ed-fade-in').value) || 0, 0, 10); refreshLosslessHint(); });
    $('ed-fade-out').addEventListener('change', () => { ed.audioFadeOut = clamp(parseFloat($('ed-fade-out').value) || 0, 0, 10); refreshLosslessHint(); });
    $('ed-output-preset').addEventListener('change', () => { ed.outputPreset = $('ed-output-preset').value; refreshLosslessHint(); });
    $('ed-voice-preset').addEventListener('change', () => { ed.voicePreset = $('ed-voice-preset').value; refreshLosslessHint(); });
    $('ed-voice-origin')?.addEventListener('change', () => { ed.voiceOrigin = $('ed-voice-origin').value; });

    $('ed-btn-pick-bgm').addEventListener('click', async () => {
      const files = await window.electronAPI?.selectFiles?.({
        title: '选择背景音乐文件',
        multiple: false,
        filters: [{ name: '音频文件', extensions: ['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg'] }],
      });
      if (files && files[0]) {
        ed.bgmPath = files[0];
        $('ed-bgm-name').textContent = window.electronAPI?.pathBasename?.(files[0]) || files[0];
        $('ed-btn-clear-bgm').style.display = '';
        $('ed-bgm-vol-wrap').style.display = 'flex';
        refreshLosslessHint();
      }
    });
    $('ed-btn-clear-bgm').addEventListener('click', () => {
      ed.bgmPath = '';
      $('ed-bgm-name').textContent = '未添加背景音乐';
      $('ed-btn-clear-bgm').style.display = 'none';
      $('ed-bgm-vol-wrap').style.display = 'none';
      refreshLosslessHint();
    });
    $('ed-bgm-vol').addEventListener('input', () => { ed.bgmVolume = clamp(parseFloat($('ed-bgm-vol').value) / 100, 0.05, 1.5); });

    // 起点 / 分割 / 删片段 / 终点
    $('ed-btn-set-in').addEventListener('click', () => { pushUndo(); ed.trimStart = clamp(vid.currentTime || 0, 0, Math.max(0, ed.trimEnd - 0.2)); renderTimeline(); renderWaveformCanvas(); });
    $('ed-btn-set-out').addEventListener('click', () => { pushUndo(); ed.trimEnd = clamp(vid.currentTime || 0, Math.min(ed.duration, ed.trimStart + 0.2), ed.duration); renderTimeline(); renderWaveformCanvas(); });
    $('ed-btn-split')?.addEventListener('click', splitClipAtPlayhead);
    $('ed-btn-add-cut').addEventListener('click', deleteOrSmartCutAction);

    // 片段独立变速 / 静音 / 剪除（右侧属性卡 + 时间轴顶栏快捷条双联动）
    const applyClipSpeed = (spd) => {
      if (ed.selected?.group !== 'clip') return;
      const c = ed.clips.find(x => x.id === ed.selected.id);
      if (!c) return;
      pushUndo();
      c.deleted = false;
      c.speed = clamp(spd, 0.25, 8);
      syncPropBar(); renderTimeline(); refreshLosslessHint();
    };
    document.querySelectorAll('#ed-clip-speed-btns [data-clip-spd]').forEach(btn => {
      btn.addEventListener('click', () => applyClipSpeed(parseFloat(btn.dataset.clipSpd)));
    });
    document.querySelectorAll('#ed-tl-clip-quick [data-tl-spd]').forEach(btn => {
      btn.addEventListener('click', () => applyClipSpeed(parseFloat(btn.dataset.tlSpd)));
    });
    $('ed-clip-mute')?.addEventListener('change', () => {
      if (ed.selected?.group !== 'clip') return;
      const c = ed.clips.find(x => x.id === ed.selected.id);
      if (!c) return;
      pushUndo(); c.muted = $('ed-clip-mute').checked;
      syncPropBar(); renderTimeline(); renderWaveformCanvas(); refreshLosslessHint();
    });
    $('ed-tl-clip-mute')?.addEventListener('click', () => {
      if (ed.selected?.group !== 'clip') return;
      const c = ed.clips.find(x => x.id === ed.selected.id);
      if (!c) return;
      pushUndo(); c.muted = !c.muted;
      syncPropBar(); renderTimeline(); renderWaveformCanvas(); refreshLosslessHint();
    });
    $('ed-clip-toggle-del')?.addEventListener('click', deleteOrSmartCutAction);
    $('ed-tl-clip-del')?.addEventListener('click', deleteOrSmartCutAction);

    // 时间轴缩放与磁吸
    $('ed-tl-snap')?.addEventListener('change', () => { ed.tlSnap = $('ed-tl-snap').checked; });
    $('ed-tl-zoom')?.addEventListener('input', () => applyTimelineZoom(parseFloat($('ed-tl-zoom').value)));
    $('ed-tl-zoom-in')?.addEventListener('click', () => applyTimelineZoom((ed.tlZoom || 1) * 1.35));
    $('ed-tl-zoom-out')?.addEventListener('click', () => applyTimelineZoom((ed.tlZoom || 1) / 1.35));
    $('ed-tl-zoom-fit')?.addEventListener('click', () => applyTimelineZoom(1));
    tlScroll?.addEventListener('wheel', (e) => {
      if (!ed.duration) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.22 : (1 / 1.22);
        applyTimelineZoom((ed.tlZoom || 1) * factor, e.clientX);
      } else if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && ed.tlZoom > 1.02) {
        tlScroll.scrollLeft += e.deltaY;
      }
    }, { passive: false });

    $('ed-btn-undo').addEventListener('click', popUndo);
    $('ed-btn-redo').addEventListener('click', popRedo);
    $('ed-btn-snapshot').addEventListener('click', saveCurrentFrameSnapshot);
    $('ed-btn-fullscreen').addEventListener('click', () => {
      document.body.classList.toggle('editor-fullscreen');
      setTimeout(() => { syncEditorCanvasSize(); renderWaveformCanvas(); }, 80);
    });
    $('ed-btn-top-export').addEventListener('click', runExport);
    $('ed-btn-reset-all').addEventListener('click', () => {
      if (!ed.filepath) return;
      pushUndo();
      ed.trimStart = 0; ed.trimEnd = ed.duration;
      ed.clips = [{ id: uid('clip'), start: 0, end: ed.duration, speed: 1, muted: false, deleted: false }];
      ed.cuts = []; ed.blurs = []; ed.spotlights = []; ed.zooms = []; ed.anns = []; ed.crop = null; ed.cropDraft = null;
      ed.stepCounter = 1; ed.selected = null;
      syncEditorCanvasSize(); renderTimeline(); renderWaveformCanvas(); syncPropBar(); renderEditorCanvas(); updateFloatBar(); refreshLosslessHint();
    });

    // 比例裁剪应用与恢复（自动将已有标注坐标换算至新视口）
    document.querySelectorAll('#ed-crop-ratios [data-crop-ratio]').forEach(btn => {
      btn.addEventListener('click', () => applyCropAspectRatio(btn.dataset.cropRatio));
    });
    $('ed-btn-crop-apply').addEventListener('click', () => {
      if (!ed.cropDraft) return;
      pushUndo();
      const prevCrop = ed.crop;
      const nextCrop = (ed.cropDraft.w >= 0.996 && ed.cropDraft.h >= 0.996) ? null : { ...ed.cropDraft };
      remapAllCoordsBetweenCrops(prevCrop, nextCrop);
      ed.crop = nextCrop;
      setActiveTool('select');
      syncEditorCanvasSize();
      renderTimeline();
      refreshLosslessHint();
      toast('✓ 已切换为裁切后画幅预览，所有打码与标注均与导出 100% 对齐', 'success');
    });
    $('ed-btn-crop-reset').addEventListener('click', () => {
      pushUndo();
      const prevCrop = ed.crop;
      remapAllCoordsBetweenCrops(prevCrop, null);
      ed.crop = null;
      ed.cropDraft = { x: 0, y: 0, w: 1, h: 1 };
      ed.cropRatio = 'free';
      applyCropAspectRatio('free');
      syncEditorCanvasSize();
      renderTimeline();
      refreshLosslessHint();
    });

    // 左工具轨（单击选中工具，画完自动回选择；双击可锁定连续绘制 📌）
    document.querySelectorAll('#ed-tool-ribbon .vkd-rail-btn[data-ed-tool]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tl = btn.dataset.edTool;
        if (ed.pinnedTool && ed.pinnedTool !== tl) ed.pinnedTool = '';
        setActiveTool(tl);
      });
      btn.addEventListener('dblclick', () => {
        const tl = btn.dataset.edTool;
        if (tl === 'select' || tl === 'crop') return;
        ed.pinnedTool = ed.pinnedTool === tl ? '' : tl;
        setActiveTool(tl);
        if (ed.pinnedTool) toast('📌 已锁定连续绘制模式（按 Esc 或点「选择」退出）', 'info', 2000);
      });
    });
    $('ed-btn-title-toggle').addEventListener('click', () => {
      switchInspectorTab('props');
      const panel = $('ed-title-panel');
      const show = panel.style.display === 'none';
      panel.style.display = show ? 'flex' : 'none';
      $('ed-btn-title-toggle').classList.toggle('active', show);
    });
    $('ed-title-enable').addEventListener('change', () => { renderTimeline(); refreshLosslessHint(); });
    $('ed-title-dur').addEventListener('input', renderTimeline);

    // 颜色快捷色板与属性绑定
    document.querySelectorAll('[data-ed-swatch]').forEach(sw => {
      sw.addEventListener('click', () => {
        const col = sw.dataset.edSwatch;
        ed.defaultColor = col;
        $('ed-prop-color').value = col;
        const it = findSelectedItem();
        if (it && ed.selected?.group === 'ann') { pushUndo(); it.color = col; renderEditorCanvas(); updateFloatBar(); }
      });
    });
    $('ed-prop-color').addEventListener('input', () => {
      ed.defaultColor = $('ed-prop-color').value;
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.color = ed.defaultColor; renderEditorCanvas(); updateFloatBar(); }
    });
    $('ed-prop-stroke')?.addEventListener('input', () => {
      const lw = parseFloat($('ed-prop-stroke').value) || 4.5;
      ed.defaultStroke = lw;
      $('ed-prop-stroke-val').textContent = String(lw);
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.strokeWidth = lw; renderEditorCanvas(); updateFloatBar(); }
    });
    $('ed-prop-text').addEventListener('input', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.text = $('ed-prop-text').value; renderTimeline(); renderEditorCanvas(); updateFloatBar(); }
    });
    $('ed-prop-fontsize').addEventListener('input', () => {
      const fs = clamp(parseInt($('ed-prop-fontsize').value, 10) || 28, 12, 96);
      ed.defaultFontSize = fs;
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'ann') { it.fontSize = fs; renderEditorCanvas(); updateFloatBar(); }
    });
    $('ed-prop-blur-style').addEventListener('change', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'blur') { it.style = $('ed-prop-blur-style').value; renderTimeline(); renderEditorCanvas(); updateFloatBar(); }
    });
    $('ed-prop-blur-strength').addEventListener('input', () => {
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'blur') { it.strength = parseInt($('ed-prop-blur-strength').value, 10) || 65; renderEditorCanvas(); }
    });
    $('ed-prop-spot-dim').addEventListener('input', () => {
      const pct = parseInt($('ed-prop-spot-dim').value, 10) || 62;
      $('ed-prop-spot-val').textContent = `${pct}%`;
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'spot') { it.dim = pct / 100; renderEditorCanvas(); }
    });
    $('ed-prop-zoom-scale').addEventListener('input', () => {
      const val = parseFloat($('ed-prop-zoom-scale').value) || 1.8;
      $('ed-prop-zoom-val').textContent = `${val.toFixed(1)}x`;
      const it = findSelectedItem();
      if (it && ed.selected?.group === 'zoom') { it.scale = val; renderTimeline(); renderEditorCanvas(); updateFloatBar(); }
    });
    const onTimeEdit = () => {
      const it = findSelectedItem();
      if (!it) return;
      const s = clamp(parseFloat($('ed-prop-start').value), 0, Math.max(0, ed.duration - 0.1));
      const e = clamp(parseFloat($('ed-prop-end').value), s + 0.1, ed.duration);
      it.start = s; it.end = e;
      renderTimeline(); renderEditorCanvas();
    };
    $('ed-prop-start').addEventListener('change', onTimeEdit);
    $('ed-prop-end').addEventListener('change', onTimeEdit);
    $('ed-prop-full-dur').addEventListener('click', () => {
      const it = findSelectedItem();
      if (!it) return;
      pushUndo();
      it.start = ed.trimStart;
      it.end = ed.trimEnd;
      syncPropBar(); renderTimeline(); renderEditorCanvas();
    });
    $('ed-prop-delete').addEventListener('click', () => {
      if (!ed.selected) return;
      if (ed.selected.group === 'clip') { deleteOrSmartCutAction(); return; }
      pushUndo();
      const { group, id } = ed.selected;
      if (group === 'cut') ed.cuts = ed.cuts.filter(x => x.id !== id);
      else if (group === 'blur') ed.blurs = ed.blurs.filter(x => x.id !== id);
      else if (group === 'spot') ed.spotlights = ed.spotlights.filter(x => x.id !== id);
      else if (group === 'zoom') ed.zooms = ed.zooms.filter(x => x.id !== id);
      else if (group === 'ann') ed.anns = ed.anns.filter(x => x.id !== id);
      ed.selected = null;
      syncPropBar(); renderTimeline(); renderWaveformCanvas(); renderEditorCanvas(); updateFloatBar(); refreshLosslessHint();
    });

    // ==================== 画布鼠标精准命中、光标反馈、原地编辑与磁吸拖拽 ====================
    const getNorm = (e) => {
      const rect = canvas.getBoundingClientRect();
      return { nx: clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1), ny: clamp((e.clientY - rect.top) / Math.max(1, rect.height), 0, 1) };
    };
    const hitHandleObj = (px, py, pts) => pts.find(p => Math.hypot(px - p.x, py - p.y) <= 9.5) || null;

    // 命中测试辅助（供点击选择与悬停光标共用）
    function hitTestCanvasAt(nx, ny) {
      const W = ed.stageW || 640, H = ed.stageH || 360;
      const px = nx * W, py = ny * H;
      const t = vid.currentTime || 0;
      const ctx = canvas.getContext('2d');

      if (ed.selected) {
        const sel = findSelectedItem();
        if (sel && t >= (sel.start ?? 0) && t <= (sel.end ?? ed.duration)) {
          if (ed.selected.group === 'ann' && sel.kind === 'arrow') {
            const cp = getArrowControlPoint(sel, W, H);
            const h = hitHandleObj(px, py, [
              { key: 'p1', x: sel.x * W, y: sel.y * H, cur: 'crosshair' },
              { key: 'mid', x: cp.x, y: cp.y, cur: 'grab' },
              { key: 'p2', x: sel.x2 * W, y: sel.y2 * H, cur: 'crosshair' },
            ]);
            if (h) return { type: 'arrow-handle', handle: h.key, cursor: h.cur, item: sel };
          } else if (ed.selected.group === 'ann' && ['rect', 'ellipse', 'highlight'].includes(sel.kind)) {
            const rx = Math.min(sel.x, sel.x2), ry = Math.min(sel.y, sel.y2);
            const rw = Math.abs(sel.x2 - sel.x), rh = Math.abs(sel.y2 - sel.y);
            const h = hitHandleObj(px, py, getResizeHandlesForRect(rx * W, ry * H, rw * W, rh * H));
            if (h) return { type: 'ann-resize', handle: h.key, cursor: h.cur, item: sel, init: { x: rx, y: ry, w: rw, h: rh } };
          } else if (ed.selected.group === 'ann' && sel.kind === 'callout') {
            const bb = getAnnotationBox(sel, W, H, ctx);
            const tx = (typeof sel.tx === 'number' ? sel.tx : clamp(sel.x - 0.04, 0.02, 0.98)) * W;
            const ty = (typeof sel.ty === 'number' ? sel.ty : clamp(sel.y + 0.14, 0.02, 0.98)) * H;
            const h = hitHandleObj(px, py, [
              { key: 'tail', x: tx, y: ty, cur: 'crosshair' },
              { key: 'se-scale', x: bb.x + bb.w + 3, y: bb.y + bb.h + 3, cur: 'nwse-resize' },
            ]);
            if (h) return { type: h.key === 'tail' ? 'callout-tail' : 'font-scale', cursor: h.cur, item: sel };
          } else if (ed.selected.group === 'ann' && ['text', 'watermark', 'keystroke', 'step'].includes(sel.kind)) {
            const bb = getAnnotationBox(sel, W, H, ctx);
            const h = hitHandleObj(px, py, [{ key: 'se-scale', x: bb.x + bb.w + 3, y: bb.y + bb.h + 3, cur: 'nwse-resize' }]);
            if (h) return { type: 'font-scale', cursor: h.cur, item: sel };
          } else if (ed.selected.group === 'blur' || ed.selected.group === 'spot') {
            const h = hitHandleObj(px, py, getResizeHandlesForRect(sel.x * W, sel.y * H, sel.w * W, sel.h * H));
            if (h) return { type: 'box-resize', handle: h.key, cursor: h.cur, item: sel };
          } else if (ed.selected.group === 'zoom') {
            const zb = getZoomBoxRect(sel, W, H);
            const h = hitHandleObj(px, py, [
              { key: 'nw', x: zb.x, y: zb.y, cur: 'nwse-resize' },
              { key: 'ne', x: zb.x + zb.w, y: zb.y, cur: 'nesw-resize' },
              { key: 'se', x: zb.x + zb.w, y: zb.y + zb.h, cur: 'nwse-resize' },
              { key: 'sw', x: zb.x, y: zb.y + zb.h, cur: 'nesw-resize' },
            ]);
            if (h) return { type: 'zoom-scale', handle: h.key, cursor: h.cur, item: sel };
            if (px >= zb.x && px <= zb.x + zb.w && py >= zb.y && py <= zb.y + zb.h) {
              return { type: 'zoom-move', group: 'zoom', item: sel, cursor: 'move' };
            }
          }
        }
      }

      for (let i = ed.anns.length - 1; i >= 0; i--) {
        const a = ed.anns[i];
        if (t < a.start || t > a.end) continue;
        const bb = getAnnotationBox(a, W, H, ctx);
        if (px >= bb.x - 7 && px <= bb.x + bb.w + 7 && py >= bb.y - 7 && py <= bb.y + bb.h + 7) {
          return { type: 'item', group: 'ann', item: a, cursor: 'move', box: bb };
        }
      }
      for (let i = ed.spotlights.length - 1; i >= 0; i--) {
        const s = ed.spotlights[i];
        if (t < s.start || t > s.end) continue;
        if (nx >= s.x && nx <= s.x + s.w && ny >= s.y && ny <= s.y + s.h) {
          return { type: 'item', group: 'spot', item: s, cursor: 'move' };
        }
      }
      for (let i = ed.blurs.length - 1; i >= 0; i--) {
        const b = ed.blurs[i];
        if (t < b.start || t > b.end) continue;
        if (nx >= b.x && nx <= b.x + b.w && ny >= b.y && ny <= b.y + b.h) {
          return { type: 'item', group: 'blur', item: b, cursor: 'move' };
        }
      }
      return null;
    }

    canvas.addEventListener('mousemove', (e) => {
      if (ed.dragging || !ed.filepath) return;
      const { nx, ny } = getNorm(e);
      const W = ed.stageW || 640, H = ed.stageH || 360;
      if (ed.tool === 'crop') {
        const c = ed.cropDraft || { x: 0.06, y: 0.06, w: 0.88, h: 0.88 };
        const h = hitHandleObj(nx * W, ny * H, getResizeHandlesForRect(c.x * W, c.y * H, c.w * W, c.h * H));
        if (h) canvas.style.cursor = h.cur;
        else if (nx >= c.x && nx <= c.x + c.w && ny >= c.y && ny <= c.y + c.h) canvas.style.cursor = 'move';
        else canvas.style.cursor = 'crosshair';
        return;
      }
      if (ed.tool !== 'select') {
        canvas.style.cursor = ['text', 'callout', 'watermark'].includes(ed.tool) ? 'text' : 'crosshair';
        return;
      }
      const hit = hitTestCanvasAt(nx, ny);
      canvas.style.cursor = hit ? hit.cursor : 'default';
      const nextHov = (hit && hit.group) ? { group: hit.group, id: hit.item.id } : null;
      if (JSON.stringify(nextHov) !== JSON.stringify(ed.hovered)) {
        ed.hovered = nextHov;
        renderEditorCanvas();
      }
    });
    canvas.addEventListener('mouseleave', () => {
      if (ed.hovered) { ed.hovered = null; renderEditorCanvas(); }
    });

    canvas.addEventListener('dblclick', (e) => {
      if (!ed.filepath) return;
      const { nx, ny } = getNorm(e);
      const hit = hitTestCanvasAt(nx, ny);
      if (hit && hit.group === 'ann') {
        const a = hit.item;
        selectItem('ann', a.id, false);
        if (['text', 'watermark', 'callout'].includes(a.kind)) {
          pushUndo();
          openInlineTextEditor(a, false);
        } else if (a.kind === 'keystroke') {
          openKeycapPopover(null, a);
        }
      }
    });

    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !ed.filepath) return;
      if (ed.inlineEditingId) { closeInlineTextEditor(true); return; }
      const { nx, ny } = getNorm(e);
      const W = ed.stageW || 640, H = ed.stageH || 360;
      const px = nx * W, py = ny * H;
      const t = vid.currentTime || 0;
      const defStart = clamp(t, 0, Math.max(0, ed.duration - 0.2));
      const defEnd = clamp(defStart + Math.min(4.0, Math.max(1, ed.duration - defStart)), defStart + 0.2, ed.duration);

      if (ed.tool === 'crop') {
        const c = ed.cropDraft || { x: 0.06, y: 0.06, w: 0.88, h: 0.88 };
        ed.cropDraft = c;
        const h = hitHandleObj(px, py, getResizeHandlesForRect(c.x * W, c.y * H, c.w * W, c.h * H));
        if (h) { ed.dragging = { mode: 'crop-resize', handle: h.key, ox: nx, oy: ny, init: { ...c } }; return; }
        if (nx >= c.x && nx <= c.x + c.w && ny >= c.y && ny <= c.y + c.h) {
          ed.dragging = { mode: 'crop-move', ox: nx, oy: ny, init: { ...c } };
          return;
        }
        ed.dragging = { mode: 'crop-draw', sx: nx, sy: ny };
        return;
      }

      if (ed.tool === 'select') {
        const hit = hitTestCanvasAt(nx, ny);
        if (hit) {
          if (hit.type === 'arrow-handle') { pushUndo(); ed.dragging = { mode: 'arrow-end', item: hit.item, end: hit.handle }; updateFloatBar(); return; }
          if (hit.type === 'ann-resize') { pushUndo(); ed.dragging = { mode: 'ann-resize', item: hit.item, handle: hit.handle, ox: nx, oy: ny, init: hit.init }; updateFloatBar(); return; }
          if (hit.type === 'callout-tail') { pushUndo(); ed.dragging = { mode: 'callout-tail', item: hit.item }; updateFloatBar(); return; }
          if (hit.type === 'font-scale') { pushUndo(); ed.dragging = { mode: 'font-scale', item: hit.item, oy: ny, initSize: hit.item.fontSize || 26 }; updateFloatBar(); return; }
          if (hit.type === 'box-resize') { pushUndo(); ed.dragging = { mode: 'box-resize', item: hit.item, handle: hit.handle, ox: nx, oy: ny, init: { x: hit.item.x, y: hit.item.y, w: hit.item.w, h: hit.item.h } }; updateFloatBar(); return; }
          if (hit.type === 'zoom-scale') { pushUndo(); ed.dragging = { mode: 'zoom-scale', item: hit.item, ox: nx, oy: ny, initScale: hit.item.scale || 1.8 }; updateFloatBar(); return; }
          if (hit.type === 'zoom-move') { pushUndo(); ed.dragging = { mode: 'zoom-move', item: hit.item, ox: nx, oy: ny, initCx: hit.item.cx, initCy: hit.item.cy }; updateFloatBar(); return; }
          if (hit.type === 'item') {
            pushUndo();
            selectItem(hit.group, hit.item.id, false);
            if (hit.group === 'ann') {
              const ctx = canvas.getContext('2d');
              const bb = getAnnotationBox(hit.item, W, H, ctx);
              ed.dragging = { mode: 'move-ann', item: hit.item, ox: nx, oy: ny, wNorm: bb.w / W, hNorm: bb.h / H, init: JSON.parse(JSON.stringify(hit.item)) };
            } else {
              ed.dragging = { mode: 'move-box', item: hit.item, ox: nx, oy: ny, init: { ...hit.item } };
            }
            updateFloatBar();
            return;
          }
        }
        ed.selected = null; syncPropBar(); renderTimeline(); renderEditorCanvas(); updateFloatBar();
        return;
      }

      // 创建各类元素
      if (ed.tool === 'zoom') {
        vid.pause();
        pushUndo();
        const z = { id: uid('zm'), cx: clamp(nx, 0.1, 0.9), cy: clamp(ny, 0.1, 0.9), scale: parseFloat($('ed-prop-zoom-scale').value) || 1.8, ease: 0.35, start: defStart, end: defEnd };
        ed.zooms.push(z);
        autoReturnToSelectAfterCreate('zoom', z.id);
        return;
      }
      if (ed.tool === 'text' || ed.tool === 'watermark' || ed.tool === 'callout') {
        vid.pause();
        pushUndo();
        const isWm = ed.tool === 'watermark';
        const ann = {
          id: uid('ann'),
          kind: ed.tool,
          x: clamp(nx, 0.02, 0.86),
          y: clamp(ny, 0.02, 0.88),
          ...(ed.tool === 'callout' ? { tx: clamp(nx - 0.05, 0.02, 0.96), ty: clamp(ny + 0.15, 0.02, 0.96) } : {}),
          text: isWm ? '视频工具箱' : '输入说明文字',
          textStyle: 'dark',
          color: isWm ? '#ffffff' : (ed.defaultColor || '#ef4444'),
          fontSize: isWm ? 22 : (ed.defaultFontSize || 28),
          start: isWm ? ed.trimStart : defStart,
          end: isWm ? ed.trimEnd : defEnd,
        };
        ed.anns.push(ann);
        autoReturnToSelectAfterCreate('ann', ann.id);
        openInlineTextEditor(ann, true);
        return;
      }
      if (ed.tool === 'keystroke') {
        vid.pause();
        openKeycapPopover({ nx, ny, start: defStart, end: defEnd }, null);
        return;
      }
      if (ed.tool === 'step') {
        pushUndo();
        const ann = { id: uid('ann'), kind: 'step', x: nx, y: ny, stepNum: ed.stepCounter++, color: ed.defaultColor || '#ef4444', fontSize: 24, start: defStart, end: defEnd };
        ed.anns.push(ann);
        autoReturnToSelectAfterCreate('ann', ann.id);
        return;
      }
      if (ed.tool === 'pen') {
        ed.dragging = {
          mode: 'draw-pen',
          draft: { group: 'ann', id: uid('ann'), kind: 'pen', pts: [[nx, ny]], color: ed.defaultColor || '#ef4444', strokeWidth: ed.defaultStroke || 4.5, start: defStart, end: defEnd },
        };
        return;
      }
      if (ed.tool === 'blur' || ed.tool === 'spotlight') {
        const isSpot = ed.tool === 'spotlight';
        ed.dragging = {
          mode: isSpot ? 'draw-spot' : 'draw-blur', sx: nx, sy: ny,
          draft: {
            group: isSpot ? 'spot' : 'blur', x: nx, y: ny, w: 0.01, h: 0.01,
            ...(isSpot ? { dim: (parseInt($('ed-prop-spot-dim').value, 10) || 62) / 100 } : { style: $('ed-prop-blur-style').value || 'blur', strength: parseInt($('ed-prop-blur-strength').value, 10) || 65 }),
            start: defStart, end: Math.min(ed.duration, defStart + 6),
          },
        };
        return;
      }
      ed.dragging = {
        mode: 'draw-ann',
        draft: { group: 'ann', id: uid('ann'), kind: ed.tool, x: nx, y: ny, x2: nx, y2: ny, color: ed.defaultColor || '#ef4444', strokeWidth: ed.defaultStroke || 4.5, start: defStart, end: defEnd },
      };
    });

    window.addEventListener('mousemove', (e) => {
      if (!ed.dragging) return;
      const d = ed.dragging;
      if (d.mode === 'trim-in' || d.mode === 'trim-out' || d.mode === 'scrub') {
        const rr = ruler.getBoundingClientRect();
        const rawSec = clamp((e.clientX - rr.left) / Math.max(1, rr.width), 0, 1) * ed.duration;
        if (d.mode === 'trim-in') {
          const sec = snapTimelineSec(rawSec, 'trim-in', e.altKey);
          ed.trimStart = clamp(sec, 0, Math.max(0, ed.trimEnd - 0.2));
          requestSmoothSeek(ed.trimStart);
          renderTimeline(); renderWaveformCanvas();
        } else if (d.mode === 'trim-out') {
          const sec = snapTimelineSec(rawSec, 'trim-out', e.altKey);
          ed.trimEnd = clamp(sec, Math.min(ed.duration, ed.trimStart + 0.2), ed.duration);
          requestSmoothSeek(ed.trimEnd);
          renderTimeline(); renderWaveformCanvas();
        } else {
          requestSmoothSeek(rawSec);
        }
        return;
      }
      if (d.mode === 'seg-move' || d.mode === 'seg-resize-l' || d.mode === 'seg-resize-r') {
        const rr = ruler.getBoundingClientRect();
        const dt = ((e.clientX - d.startX) / Math.max(1, rr.width)) * ed.duration;
        const dur = d.origEnd - d.origStart;
        if (d.mode === 'seg-move') {
          const candStart = clamp(d.origStart + dt, 0, Math.max(0, ed.duration - dur));
          const snappedS = snapTimelineSec(candStart, d.item.id, e.altKey);
          if (Math.abs(snappedS - candStart) > 1e-4) {
            d.item.start = clamp(snappedS, 0, Math.max(0, ed.duration - dur));
          } else {
            const snappedE = snapTimelineSec(candStart + dur, d.item.id, e.altKey);
            d.item.start = clamp(snappedE - dur, 0, Math.max(0, ed.duration - dur));
          }
          d.item.end = d.item.start + dur;
        } else if (d.mode === 'seg-resize-l') {
          const s = snapTimelineSec(clamp(d.origStart + dt, 0, d.origEnd - 0.15), d.item.id, e.altKey);
          d.item.start = clamp(s, 0, d.origEnd - 0.15);
        } else {
          const endS = snapTimelineSec(clamp(d.origEnd + dt, d.origStart + 0.15, ed.duration), d.item.id, e.altKey);
          d.item.end = clamp(endS, d.origStart + 0.15, ed.duration);
        }
        renderTimeline(); syncPropBar(); renderEditorCanvas();
        return;
      }

      const { nx, ny } = getNorm(e);
      if (d.mode === 'crop-resize') {
        ed.cropDraft = applyResizeBox(d.init, d.handle, nx - d.ox, ny - d.oy);
        if (ed.cropRatio !== 'free') applyCropAspectRatio(ed.cropRatio);
        else { updateCropReadout(); renderEditorCanvas(); }
      } else if (d.mode === 'crop-move') {
        ed.cropDraft = { ...d.init, x: clamp(d.init.x + (nx - d.ox), 0, 1 - d.init.w), y: clamp(d.init.y + (ny - d.oy), 0, 1 - d.init.h) };
        updateCropReadout(); renderEditorCanvas();
      } else if (d.mode === 'crop-draw') {
        ed.cropDraft = { x: Math.min(d.sx, nx), y: Math.min(d.sy, ny), w: Math.max(0.05, Math.abs(nx - d.sx)), h: Math.max(0.05, Math.abs(ny - d.sy)) };
        if (ed.cropRatio !== 'free') applyCropAspectRatio(ed.cropRatio);
        else { updateCropReadout(); renderEditorCanvas(); }
      } else if (d.mode === 'arrow-end') {
        if (d.end === 'p1') { d.item.x = nx; d.item.y = ny; }
        else if (d.end === 'mid') { d.item.cx = nx; d.item.cy = ny; }
        else { d.item.x2 = nx; d.item.y2 = ny; }
        renderEditorCanvas();
      } else if (d.mode === 'callout-tail') {
        d.item.tx = nx; d.item.ty = ny;
        renderEditorCanvas();
      } else if (d.mode === 'font-scale') {
        d.item.fontSize = clamp(Math.round(d.initSize + (ny - d.oy) * 140), 14, 96);
        if ($('ed-prop-fontsize')) $('ed-prop-fontsize').value = d.item.fontSize;
        renderEditorCanvas();
      } else if (d.mode === 'zoom-move') {
        d.item.cx = clamp(d.initCx + (nx - d.ox), 0.06, 0.94);
        d.item.cy = clamp(d.initCy + (ny - d.oy), 0.06, 0.94);
        renderEditorCanvas();
      } else if (d.mode === 'zoom-scale') {
        const delta = (d.ox - nx) + (d.oy - ny);
        d.item.scale = clamp(Number((d.initScale + delta * 2.2).toFixed(2)), 1.2, 3.0);
        syncPropBar(); renderTimeline(); renderEditorCanvas();
      } else if (d.mode === 'ann-resize') {
        const b = applyResizeBox(d.init, d.handle, nx - d.ox, ny - d.oy);
        d.item.x = b.x; d.item.y = b.y; d.item.x2 = b.x + b.w; d.item.y2 = b.y + b.h;
        renderEditorCanvas();
      } else if (d.mode === 'box-resize') {
        Object.assign(d.item, applyResizeBox(d.init, d.handle, nx - d.ox, ny - d.oy));
        renderEditorCanvas();
      } else if (d.mode === 'move-ann') {
        let dx = nx - d.ox, dy = ny - d.oy;
        if (d.init.kind === 'pen' && Array.isArray(d.init.pts)) {
          d.item.pts = d.init.pts.map(p => [clamp(p[0] + dx, 0, 1), clamp(p[1] + dy, 0, 1)]);
        } else {
          const baseX = typeof d.init.x2 === 'number' ? Math.min(d.init.x, d.init.x2) : d.init.x;
          const baseY = typeof d.init.y2 === 'number' ? Math.min(d.init.y, d.init.y2) : d.init.y;
          const snapped = computeCanvasSnap(baseX + dx, baseY + dy, d.wNorm || 0.1, d.hNorm || 0.06, d.item.id, e.altKey);
          dx = snapped.x - baseX;
          dy = snapped.y - baseY;
          d.item.x = clamp(d.init.x + dx, 0, 0.99);
          d.item.y = clamp(d.init.y + dy, 0, 0.99);
          if (typeof d.init.x2 === 'number') { d.item.x2 = clamp(d.init.x2 + dx, 0, 0.995); d.item.y2 = clamp(d.init.y2 + dy, 0, 0.995); }
          if (typeof d.init.cx === 'number') { d.item.cx = clamp(d.init.cx + dx, -0.1, 1.1); d.item.cy = clamp(d.init.cy + dy, -0.1, 1.1); }
          if (typeof d.init.tx === 'number') { d.item.tx = clamp(d.init.tx + dx, 0, 1); d.item.ty = clamp(d.init.ty + dy, 0, 1); }
        }
        renderEditorCanvas();
      } else if (d.mode === 'move-box') {
        const candX = clamp(d.init.x + (nx - d.ox), 0, Math.max(0, 1 - d.item.w));
        const candY = clamp(d.init.y + (ny - d.oy), 0, Math.max(0, 1 - d.item.h));
        const snapped = computeCanvasSnap(candX, candY, d.item.w, d.item.h, d.item.id, e.altKey);
        d.item.x = clamp(snapped.x, 0, Math.max(0, 1 - d.item.w));
        d.item.y = clamp(snapped.y, 0, Math.max(0, 1 - d.item.h));
        renderEditorCanvas();
      } else if (d.mode === 'draw-pen') {
        const pts = d.draft.pts;
        const last = pts[pts.length - 1];
        if (!last || Math.hypot(nx - last[0], ny - last[1]) >= 0.004) {
          pts.push([nx, ny]);
          renderEditorCanvas();
        }
      } else if (d.mode === 'draw-blur' || d.mode === 'draw-spot') {
        d.draft.x = Math.min(d.sx, nx); d.draft.y = Math.min(d.sy, ny);
        d.draft.w = Math.max(0.02, Math.abs(nx - d.sx)); d.draft.h = Math.max(0.02, Math.abs(ny - d.sy));
        renderEditorCanvas();
      } else if (d.mode === 'draw-ann') {
        d.draft.x2 = nx; d.draft.y2 = ny; renderEditorCanvas();
      }
    });

    window.addEventListener('mouseup', () => {
      if (!ed.dragging) return;
      const d = ed.dragging;
      ed.dragging = null;
      ed.snapGuides.x = null;
      ed.snapGuides.y = null;
      const snapLine = $('ed-tl-snap-line');
      if (snapLine) snapLine.style.display = 'none';

      if (d.mode === 'draw-blur' && d.draft.w >= 0.02 && d.draft.h >= 0.02) {
        pushUndo();
        const b = { id: uid('bl'), x: d.draft.x, y: d.draft.y, w: d.draft.w, h: d.draft.h, style: d.draft.style, strength: d.draft.strength, start: d.draft.start, end: d.draft.end };
        ed.blurs.push(b);
        autoReturnToSelectAfterCreate('blur', b.id);
        return;
      } else if (d.mode === 'draw-spot' && d.draft.w >= 0.03 && d.draft.h >= 0.03) {
        pushUndo();
        const s = { id: uid('sp'), x: d.draft.x, y: d.draft.y, w: d.draft.w, h: d.draft.h, dim: d.draft.dim, start: d.draft.start, end: d.draft.end };
        ed.spotlights.push(s);
        autoReturnToSelectAfterCreate('spot', s.id);
        return;
      } else if (d.mode === 'draw-pen') {
        if (d.draft.pts.length >= 3) {
          pushUndo();
          const { group: _g, ...ann } = d.draft;
          ed.anns.push(ann);
          autoReturnToSelectAfterCreate('ann', ann.id);
          return;
        }
      } else if (d.mode === 'draw-ann') {
        if (Math.hypot(d.draft.x2 - d.draft.x, d.draft.y2 - d.draft.y) >= 0.015) {
          pushUndo();
          const { group: _g, ...ann } = d.draft;
          ed.anns.push(ann);
          autoReturnToSelectAfterCreate('ann', ann.id);
          return;
        }
      }
      renderEditorCanvas();
      updateFloatBar();
    });

    // 时间轴悬停指示与拖拽
    const hoverEl = $('ed-hover-time');
    ruler.addEventListener('mousemove', (e) => {
      if (!ed.duration || !hoverEl) return;
      const rr = ruler.getBoundingClientRect();
      const ratio = clamp((e.clientX - rr.left) / Math.max(1, rr.width), 0, 1);
      hoverEl.style.display = 'block';
      hoverEl.style.left = `${(ratio * 100).toFixed(3)}%`;
      hoverEl.textContent = fmtClock(ratio * ed.duration);
    });
    ruler.addEventListener('mouseleave', () => { if (hoverEl) hoverEl.style.display = 'none'; });
    $('ed-handle-in').addEventListener('mousedown', (e) => { e.stopPropagation(); pushUndo(); ed.dragging = { mode: 'trim-in' }; });
    $('ed-handle-out').addEventListener('mousedown', (e) => { e.stopPropagation(); pushUndo(); ed.dragging = { mode: 'trim-out' }; });
    ruler.addEventListener('mousedown', (e) => {
      if (e.target.closest('.vkd-ed-seg') || e.target.closest('.vkd-ed-trim-handle')) return;
      const rr = ruler.getBoundingClientRect();
      requestSmoothSeek(clamp((e.clientX - rr.left) / Math.max(1, rr.width), 0, 1) * ed.duration);
      ed.dragging = { mode: 'scrub' };
    });

    // 导出模式
    document.querySelectorAll('#ed-export-mode-group .vkd-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        ed.exportMode = btn.dataset.expMode;
        document.querySelectorAll('#ed-export-mode-group .vkd-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
        $('ed-gif-opts').style.display = ed.exportMode === 'gif' ? 'flex' : 'none';
        refreshLosslessHint();
      });
    });
    $('ed-btn-export').addEventListener('click', runExport);
    $('ed-btn-stop-export').addEventListener('click', async () => { if (ed.exportJobId) await api('video/editor-cancel', { jobId: ed.exportJobId }).catch(() => { }); });
    $('ed-btn-play-out').addEventListener('click', () => { if (ed.lastExportPath) window.electronAPI?.openPath?.(ed.lastExportPath); });
    $('ed-btn-reveal-out').addEventListener('click', () => { if (ed.lastExportPath) window.electronAPI?.showItemInFolder?.(ed.lastExportPath); });
    $('ed-btn-send-compress').addEventListener('click', () => {
      if (!ed.lastExportPath) return;
      B.switchMainPanel('compress'); B.enqueueCompressFiles?.([ed.lastExportPath]);
    });

    // 商业级全套快捷键（剪映 + Premiere + Figma 习惯兼容）
    window.addEventListener('keydown', (e) => {
      if (B.state.panel !== 'recorder' || recState.view !== 'editor' || !ed.filepath) return;
      if (ed.inlineEditingId || $('ed-keycap-pop')?.style.display === 'flex') return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();

      if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); popUndo(); }
      else if ((mod && k === 'y') || (mod && e.shiftKey && k === 'z')) { e.preventDefault(); popRedo(); }
      else if (mod && k === 'b') { e.preventDefault(); splitClipAtPlayhead(); }
      else if (mod && k === 'd') { e.preventDefault(); duplicateSelectedItem(); }
      else if (e.code === 'Space' || (!mod && k === 'k')) { e.preventDefault(); $('ed-btn-play').click(); }
      else if (!mod && k === 'l') {
        e.preventDefault();
        const nextRates = [1.5, 2, 4];
        const curIdx = nextRates.indexOf(ed.shuttleRate);
        ed.shuttleRate = nextRates[(curIdx + 1) % nextRates.length];
        vid.playbackRate = ed.shuttleRate;
        if (vid.paused) $('ed-btn-play').click();
        toast(`⏩ 穿梭预览 ${ed.shuttleRate}×`, 'info', 1100);
      } else if (!mod && k === 'j') {
        e.preventDefault();
        stepBySec(-2);
      } else if (!mod && e.key === ',') {
        e.preventDefault();
        stepBySec(-frameStep());
      } else if (!mod && e.key === '.') {
        e.preventDefault();
        stepBySec(frameStep());
      } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
        // 选中画布元素时方向键 1px 微调位置（Shift 10px）；未选中画布元素时左右键步进时间
        if (ed.selected && ['ann', 'blur', 'spot', 'zoom'].includes(ed.selected.group)) {
          e.preventDefault();
          const it = findSelectedItem();
          if (!it) return;
          pushUndo();
          const stepPx = e.shiftKey ? 10 : 1;
          const dx = (e.key === 'ArrowLeft' ? -stepPx : (e.key === 'ArrowRight' ? stepPx : 0)) / Math.max(1, ed.stageW);
          const dy = (e.key === 'ArrowUp' ? -stepPx : (e.key === 'ArrowDown' ? stepPx : 0)) / Math.max(1, ed.stageH);
          if (ed.selected.group === 'zoom') {
            it.cx = clamp(it.cx + dx, 0.05, 0.95); it.cy = clamp(it.cy + dy, 0.05, 0.95);
          } else if (ed.selected.group === 'ann' && it.kind === 'pen') {
            it.pts = (it.pts || []).map(p => [clamp(p[0] + dx, 0, 1), clamp(p[1] + dy, 0, 1)]);
          } else {
            it.x = clamp((it.x || 0) + dx, 0, 0.98); it.y = clamp((it.y || 0) + dy, 0, 0.98);
            if (typeof it.x2 === 'number') { it.x2 = clamp(it.x2 + dx, 0, 0.995); it.y2 = clamp(it.y2 + dy, 0, 0.995); }
            if (typeof it.cx === 'number') { it.cx = clamp(it.cx + dx, -0.1, 1.1); it.cy = clamp(it.cy + dy, -0.1, 1.1); }
            if (typeof it.tx === 'number') { it.tx = clamp(it.tx + dx, 0, 1); it.ty = clamp(it.ty + dy, 0, 1); }
          }
          renderEditorCanvas(); updateFloatBar();
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault(); stepBySec(e.shiftKey ? -1 : -0.2);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault(); stepBySec(e.shiftKey ? 1 : 0.2);
        }
      } else if (!mod && k === 'c') { splitClipAtPlayhead(); }
      else if (!mod && k === 's') { deleteOrSmartCutAction(); }
      else if (!mod && k === 'i') { $('ed-btn-set-in').click(); }
      else if (!mod && k === 'o') { $('ed-btn-set-out').click(); }
      else if (!mod && k === 'v') { setActiveTool('select'); }
      else if (!mod && k === 't') { setActiveTool('text'); }
      else if (!mod && k === 'a') { setActiveTool('arrow'); }
      else if (!mod && k === 'r') { setActiveTool('rect'); }
      else if (!mod && k === 'b') { setActiveTool('blur'); }
      else if (!mod && k === 'z') { setActiveTool('zoom'); }
      else if (!mod && k === 'p') { setActiveTool('pen'); }
      else if (!mod && k === 'x') { setActiveTool('crop'); }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && ed.selected) { e.preventDefault(); $('ed-prop-delete').click(); }
      else if (e.key === 'F11') { e.preventDefault(); $('ed-btn-fullscreen').click(); }
      else if (e.key === 'Escape') {
        if (document.body.classList.contains('editor-fullscreen')) { document.body.classList.remove('editor-fullscreen'); setTimeout(syncEditorCanvasSize, 80); }
        else if (ed.tool !== 'select' || ed.pinnedTool) { ed.pinnedTool = ''; setActiveTool('select'); }
        else if (ed.selected) { ed.selected = null; syncPropBar(); renderTimeline(); renderEditorCanvas(); updateFloatBar(); }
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
      stageHeight: $('ed-stage')?.clientHeight || 0,
      filmstripCount: $('ed-filmstrip')?.querySelectorAll('img').length || 0,
      waveformCount: ed.waveformPeaks.length,
      clipCount: ed.clips.length,
      tlZoom: ed.tlZoom,
    }),
    runExport,
    setExportMode: (m) => { ed.exportMode = m; refreshLosslessHint(); },
    setSpeed: (s) => { ed.playbackSpeed = s; refreshLosslessHint(); },
    setOutputPreset: (p) => { ed.outputPreset = p; refreshLosslessHint(); },
    splitAt: (sec) => {
      const vid = $('ed-video');
      if (vid) vid.currentTime = sec;
      splitClipAtPlayhead();
    },
    setClipSpeedAt: (clipIndex, spd) => {
      if (ed.clips[clipIndex]) {
        ed.clips[clipIndex].speed = spd;
        renderTimeline();
        refreshLosslessHint();
      }
    },
    setTimelineZoom: (z) => applyTimelineZoom(z),
    addTestEdits: () => {
      ed.blurs.push({ id: uid('bl'), x: 0.08, y: 0.1, w: 0.22, h: 0.16, style: 'mosaic', strength: 65, start: 0, end: ed.duration });
      ed.spotlights.push({ id: uid('sp'), x: 0.36, y: 0.22, w: 0.48, h: 0.52, dim: 0.46, start: 0, end: ed.duration });
      ed.anns.push({ id: uid('ann'), kind: 'arrow', x: 0.18, y: 0.68, cx: 0.26, cy: 0.45, x2: 0.39, y2: 0.38, color: '#facc15', strokeWidth: 5, start: 0, end: ed.duration });
      ed.anns.push({ id: uid('ann'), kind: 'step', x: 0.41, y: 0.32, stepNum: 1, color: '#ef4444', fontSize: 24, start: 0, end: ed.duration });
      ed.anns.push({ id: uid('ann'), kind: 'callout', x: 0.46, y: 0.18, tx: 0.42, ty: 0.32, text: '商业级丝滑快编实测', textStyle: 'dark', color: '#38bdf8', fontSize: 26, start: 0, end: ed.duration });
      ed.anns.push({ id: uid('ann'), kind: 'keystroke', x: 0.46, y: 0.76, text: 'Ctrl + B', color: '#38bdf8', fontSize: 22, start: 0, end: ed.duration });
      ed.selected = { group: 'ann', id: ed.anns[ed.anns.length - 2].id };
      renderTimeline();
      syncPropBar();
      renderEditorCanvas();
      updateFloatBar();
      refreshLosslessHint();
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
