'use strict';
/**
 * 视频工具箱 · 内置影院级在线流媒体播放器（YouTube / Facebook / Instagram 链接直放）
 * - 零外网直连依赖、零内联事件（完全符合严格 CSP script-src 'self'）
 * - 仅接收主进程 stream-media:// 随机 Token 流，不接触任何 Cookie 或签名原址
 * - 支持单流直放 + 高清音画分离双轨无感同步（通过微调画面速率 ±4% 对齐音频，人声零变调）
 * - 支持画质无缝切换、多语种音轨切换、VTT 字幕、官方章节跳转、倍速、画中画、全屏、播放列表持久化与一键转下载
 */
(function () {
  const PLAYLIST_STORAGE_KEY = 'vkd_player_list_v1';
  const PLAYER_PREFS_KEY = 'vkd_player_prefs_v1';
  const MAX_PLAYLIST_ITEMS = 120;

  const $ = (id) => document.getElementById(id);

  function boot() {
    const B = window._vkdBridge;
    if (!B) return;

    const videoEl = $('pl-video');
    const audioEl = $('pl-audio');
    const stageEl = $('pl-stage');
    const workspaceEl = $('pl-workspace');
    if (!videoEl || !audioEl || !stageEl) return;

    const PLATFORM_LABELS = {
      youtube: 'YouTube',
      facebook: 'Facebook',
      instagram: 'Instagram',
      tiktok: 'TikTok',
      bilibili: 'Bilibili',
      x: 'X',
      xiaohongshu: '小红书',
      threads: 'Threads',
      reddit: 'Reddit',
      vimeo: 'Vimeo',
      twitch: 'Twitch',
      local: '本地视频',
      other: '网页视频',
    };

    const pState = {
      list: [], // { id, url, localPath, title, uploader, platform, duration, thumbnail, status, error, routeLabel }
      currentId: '',
      sessionToken: '',
      baseVideoUrl: '',
      hlsTimeOffset: 0,
      mode: 'single', // 'single' | 'dual' | 'hls_remux' | 'local'
      meta: null,
      subtitles: [],
      chapters: [],
      availableQualities: [],
      activeQuality: 'auto',
      activeAudioFormatId: '',
      activeSubId: '',
      activeCues: [],
      lastCueText: '',
      subReqGen: 0,
      wantPlaying: false,
      isDraggingSeek: false,
      loading: false,
      gen: 0,
      autoRefreshTried: false,
      prefs: {
        volume: 0.85,
        muted: false,
        speed: 1,
        quality: 'auto',
        loopMode: 'seq', // 'seq' | 'one' | 'all'
        theater: false,
      },
    };

    let hideControlsTimer = null;
    let osdTimer = null;
    let syncTimer = null;
    let waitDebounceTimer = null;
    let seekPending = false;

    // ==================== 持久化与通用辅助 ====================

    function uid() {
      return crypto.randomUUID ? crypto.randomUUID() : `pl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    }

    function detectPlat(url, isLocal = false) {
      if (isLocal) return 'local';
      try {
        const h = new URL(String(url || '')).hostname.toLowerCase();
        if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(h)) return 'youtube';
        if (/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/.test(h)) return 'facebook';
        if (/(^|\.)(instagram\.com|instagr\.am)$/.test(h)) return 'instagram';
        if (/(^|\.)(tiktok\.com|douyin\.com)$/.test(h)) return 'tiktok';
        if (/(^|\.)(bilibili\.com|b23\.tv)$/.test(h)) return 'bilibili';
        if (/(^|\.)(x\.com|twitter\.com)$/.test(h)) return 'x';
        if (/(^|\.)(vimeo\.com)$/.test(h)) return 'vimeo';
        if (/(^|\.)(twitch\.tv)$/.test(h)) return 'twitch';
      } catch { }
      return 'other';
    }

    const sanitizeThumb = B.sanitizeThumbUrl;

    function fmtTime(sec) {
      const s = Math.max(0, Math.floor(Number(sec) || 0));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = s % 60;
      if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
      return `${m}:${String(r).padStart(2, '0')}`;
    }

    function loadPersisted() {
      try {
        const rawPrefs = JSON.parse(localStorage.getItem(PLAYER_PREFS_KEY) || 'null');
        if (rawPrefs && typeof rawPrefs === 'object') {
          if (Number.isFinite(rawPrefs.volume)) pState.prefs.volume = Math.max(0, Math.min(1, Number(rawPrefs.volume)));
          pState.prefs.muted = !!rawPrefs.muted;
          if ([0.5, 0.75, 1, 1.25, 1.5, 2].includes(Number(rawPrefs.speed))) pState.prefs.speed = Number(rawPrefs.speed);
          if (typeof rawPrefs.quality === 'string') pState.prefs.quality = rawPrefs.quality;
          if (['seq', 'one', 'all'].includes(rawPrefs.loopMode)) pState.prefs.loopMode = rawPrefs.loopMode;
          pState.prefs.theater = !!rawPrefs.theater;
        }
      } catch { }
      try {
        const savedList = JSON.parse(localStorage.getItem(PLAYLIST_STORAGE_KEY) || '[]');
        if (Array.isArray(savedList)) {
          pState.list = savedList.slice(0, MAX_PLAYLIST_ITEMS).filter(it => it && (it.url || it.localPath)).map(it => ({
            id: String(it.id || uid()),
            url: String(it.url || ''),
            localPath: String(it.localPath || ''),
            title: String(it.title || it.url || it.localPath || '未命名视频'),
            uploader: String(it.uploader || ''),
            platform: String(it.platform || detectPlat(it.url, !!it.localPath)),
            duration: Number(it.duration) || 0,
            thumbnail: sanitizeThumb(it.thumbnail),
            status: 'idle',
            error: '',
            routeLabel: '',
          }));
        }
      } catch { }
    }

    function savePrefs() {
      try { localStorage.setItem(PLAYER_PREFS_KEY, JSON.stringify(pState.prefs)); } catch { }
    }

    function saveList() {
      try {
        const compact = pState.list.slice(0, MAX_PLAYLIST_ITEMS).map(it => ({
          id: it.id,
          url: it.url,
          localPath: it.localPath,
          title: it.title,
          uploader: it.uploader,
          platform: it.platform,
          duration: it.duration,
          thumbnail: it.thumbnail,
        }));
        localStorage.setItem(PLAYLIST_STORAGE_KEY, JSON.stringify(compact));
      } catch { }
    }

    function showOsd(text) {
      const el = $('pl-osd');
      if (!el) return;
      el.textContent = text;
      el.style.display = 'block';
      clearTimeout(osdTimer);
      osdTimer = setTimeout(() => { el.style.display = 'none'; }, 900);
    }

    function setLoading(show, text = '正在解析高清视频流…') {
      pState.loading = !!show;
      const ov = $('pl-loading-overlay');
      const tx = $('pl-loading-text');
      if (tx && text) tx.textContent = text;
      if (ov) ov.style.display = show ? 'flex' : 'none';
    }

    function setError(message = '', item = null) {
      const ov = $('pl-error-overlay');
      const tx = $('pl-error-text');
      const loginBtn = $('pl-err-login');
      const proxyBtn = $('pl-err-proxy');
      if (!ov || !tx) return;
      if (!message) {
        ov.style.display = 'none';
        return;
      }
      tx.textContent = message;
      const siteAlreadyLoggedIn = !!(item?.platform && B.state?.net?.site_login?.[item.platform]);
      const needLogin = !siteAlreadyLoggedIn
        && !/未返回可供播放器解码的视频流/.test(message)
        && /要求登录|需要.*登录|Cookie|Sign in|401|被作者设为私密|年龄限制|会员专属/i.test(message);
      const needProxy = /代理|VPN|连不上|超时|无法连接/i.test(message);
      if (loginBtn) {
        loginBtn.style.display = needLogin ? '' : 'none';
        loginBtn.dataset.site = item?.platform || '';
      }
      if (proxyBtn) proxyBtn.style.display = needProxy ? '' : 'none';
      ov.style.display = 'flex';
    }

    function showEmptyOverlay(show) {
      const ov = $('pl-empty-overlay');
      if (ov) ov.style.display = show ? 'flex' : 'none';
    }

    function isDualMode() {
      return pState.mode === 'dual' || (pState.mode === 'dash_segments' && !!pState.baseAudioUrl);
    }

    function isOffsetStreamMode() {
      return pState.mode === 'hls_remux' || pState.mode === 'dash_segments';
    }

    function getDuration() {
      const mDur = Number(pState.meta?.duration);
      if (isOffsetStreamMode() && Number.isFinite(mDur) && mDur > 0) return mDur;
      const vDur = Number(videoEl.duration);
      if (Number.isFinite(vDur) && vDur > 0) return vDur;
      return Number.isFinite(mDur) && mDur > 0 ? mDur : 0;
    }

    function getCurrentPlayTime() {
      const raw = Number(videoEl.currentTime) || 0;
      return isOffsetStreamMode() ? (Number(pState.hlsTimeOffset) || 0) + raw : raw;
    }

    // ==================== 音频/视频双轨同步与播放控制 ====================

    function applyVolumeAndSpeed() {
      const vol = Math.max(0, Math.min(1, pState.prefs.volume));
      const muted = !!pState.prefs.muted;
      const spd = pState.prefs.speed || 1;

      if (isDualMode()) {
        videoEl.muted = true;
        audioEl.muted = muted;
        audioEl.volume = vol;
        audioEl.playbackRate = spd;
        videoEl.playbackRate = spd;
      } else {
        audioEl.muted = true;
        videoEl.muted = muted;
        videoEl.volume = vol;
        videoEl.playbackRate = spd;
      }

      const volSlider = $('pl-ctl-vol');
      if (volSlider) volSlider.value = String(muted ? 0 : vol);
      const muteBtn = $('pl-ctl-mute');
      if (muteBtn) {
        const ic = (muted || vol === 0) ? '#ic-pl-mute' : '#ic-pl-vol';
        muteBtn.innerHTML = `<svg class="vkd-ic"><use href="${ic}"/></svg>`;
      }
      const spdSel = $('pl-ctl-speed');
      if (spdSel) spdSel.value = String(spd);
    }

    function updatePlayButtonUi() {
      const btn = $('pl-ctl-play');
      if (!btn) return;
      const playing = pState.wantPlaying && !videoEl.paused;
      const ic = playing ? '#ic-pl-pause' : '#ic-pl-play';
      btn.innerHTML = `<svg class="vkd-ic"><use href="${ic}"/></svg>`;
    }

    function updateLoopUi() {
      const btn = $('pl-ctl-loop');
      if (!btn) return;
      const map = {
        seq: { badge: '', tip: '播放模式：顺序连播（点击切换列表循环）', active: false },
        all: { badge: '', tip: '播放模式：列表循环（点击切换单曲循环）', active: true },
        one: { badge: '1', tip: '播放模式：单曲循环（点击切回顺序连播）', active: true },
      };
      const cfg = map[pState.prefs.loopMode] || map.seq;
      btn.innerHTML = cfg.badge
        ? '<svg class="vkd-ic"><use href="#ic-repeat"/></svg><span style="font-size:9px;font-weight:800;margin-left:-3px;">1</span>'
        : '<svg class="vkd-ic"><use href="#ic-repeat"/></svg>';
      btn.title = cfg.tip;
      btn.classList.toggle('active', cfg.active);
    }

    function applyTheaterUi() {
      if (workspaceEl) workspaceEl.classList.toggle('theater', !!pState.prefs.theater);
      const btn = $('pl-ctl-theater');
      if (btn) btn.classList.toggle('active', !!pState.prefs.theater);
    }

    function canDirectSeekAudioTo(targetTime) {
      if (pState.mode !== 'dash_segments') return true;
      const ranges = audioEl.seekable && audioEl.seekable.length ? audioEl.seekable : audioEl.buffered;
      if (!ranges || !ranges.length) return false;
      for (let i = 0; i < ranges.length; i++) {
        if (targetTime >= ranges.start(i) - 0.05 && targetTime <= ranges.end(i) + 0.05) return true;
      }
      return false;
    }

    async function playSynced() {
      if (!videoEl.getAttribute('src')) return;
      pState.wantPlaying = true;
      setError('');
      applyVolumeAndSpeed();
      if (isDualMode()) {
        if (Number.isFinite(videoEl.currentTime) && Math.abs(audioEl.currentTime - videoEl.currentTime) > 0.15 && canDirectSeekAudioTo(videoEl.currentTime)) {
          try { audioEl.currentTime = videoEl.currentTime; } catch { }
        }
        await Promise.allSettled([videoEl.play(), audioEl.play()]);
      } else {
        await videoEl.play().catch(() => {});
      }
      updatePlayButtonUi();
      bumpControlsHideTimer();
    }

    function pauseSynced() {
      pState.wantPlaying = false;
      try { videoEl.pause(); } catch { }
      if (isDualMode()) {
        try { audioEl.pause(); } catch { }
      }
      updatePlayButtonUi();
      showControlsBar();
    }

    function togglePlayPause() {
      if (!videoEl.getAttribute('src')) {
        if (pState.list.length) playItemById(pState.currentId || pState.list[0].id);
        return;
      }
      if (pState.wantPlaying && !videoEl.paused) {
        pauseSynced();
        showOsd('⏸ 暂停');
      } else {
        playSynced();
        showOsd('▶ 播放');
      }
    }

    function seekTo(targetSec, { showTip = false } = {}) {
      const dur = getDuration();
      if (!(dur > 0)) return;
      const t = Math.max(0, Math.min(dur - 0.05, Number(targetSec) || 0));
      const wasPlaying = pState.wantPlaying;
      seekPending = true;
      const myGen = pState.gen;

      // HLS 实时无损封装流 / post_live DASH 分片流：按分片对齐 ?start=秒数 重新拉流定位
      if (isOffsetStreamMode() && pState.baseVideoUrl) {
        const fragDur = pState.mode === 'dash_segments' && pState.fragDuration > 0 ? pState.fragDuration : 0;
        const aligned = fragDur > 0 ? Math.floor(t / fragDur) * fragDur : t;
        pState.hlsTimeOffset = aligned;
        updateProgressUi(aligned);
        if (showTip) showOsd(`⏩ ${fmtTime(aligned)}`);
        if (isDualMode()) {
          try { videoEl.pause(); } catch { }
          try { audioEl.pause(); } catch { }
        }
        const buildOffsetUrl = (base) => {
          const sep = base.includes('?') ? '&' : '?';
          return aligned > 0.1 ? `${base}${sep}start=${aligned.toFixed(2)}` : base;
        };
        videoEl.src = buildOffsetUrl(pState.baseVideoUrl);
        videoEl.load();
        if (isDualMode() && pState.baseAudioUrl) {
          audioEl.src = buildOffsetUrl(pState.baseAudioUrl);
          audioEl.load();
        }
        applyVolumeAndSpeed();
        const waitMeta = (el) => new Promise(r => {
          if (el.readyState >= 1) return r();
          el.addEventListener('loadedmetadata', r, { once: true });
        });
        const readyWaiters = (isDualMode() && pState.baseAudioUrl) ? [waitMeta(videoEl), waitMeta(audioEl)] : [waitMeta(videoEl)];
        let settled = false;
        const onReady = () => {
          if (settled || pState.gen !== myGen) return;
          settled = true;
          seekPending = false;
          if (wasPlaying && pState.wantPlaying) playSynced();
        };
        Promise.all(readyWaiters).then(onReady);
        setTimeout(() => { if (pState.gen === myGen && seekPending) onReady(); }, 4000);
        return;
      }

      if (isDualMode()) {
        try { videoEl.pause(); } catch { }
        try { audioEl.pause(); } catch { }
      }
      try { videoEl.currentTime = t; } catch { }
      if (isDualMode()) {
        try { audioEl.currentTime = t; } catch { }
      }
      updateProgressUi(t);
      if (showTip) showOsd(`⏩ ${fmtTime(t)}`);

      const waitSeeked = (el) => new Promise(resolve => {
        if (!el.seeking) return resolve();
        let done = false;
        const finish = () => { if (!done) { done = true; clearTimeout(to); el.removeEventListener('seeked', finish); resolve(); } };
        const to = setTimeout(finish, 1800);
        el.addEventListener('seeked', finish, { once: true });
      });

      const waiters = isDualMode() ? [waitSeeked(videoEl), waitSeeked(audioEl)] : [waitSeeked(videoEl)];
      Promise.all(waiters).then(() => {
        if (pState.gen !== myGen) return;
        seekPending = false;
        if (wasPlaying && pState.wantPlaying) playSynced();
      });
    }

    function checkReadyAndResumeIfNeeded() {
      if (!pState.wantPlaying || seekPending || !videoEl.getAttribute('src')) return;
      const vReady = videoEl.readyState >= 2 && !videoEl.seeking;
      const aReady = !isDualMode() || (audioEl.readyState >= 2 && !audioEl.seeking);
      if (vReady && aReady) {
        clearTimeout(waitDebounceTimer);
        if (pState.loading) setLoading(false);
        if (videoEl.paused || (isDualMode() && audioEl.paused)) {
          playSynced();
        }
      }
    }

    function renderActiveSubtitleCue(overrideTime = null) {
      const ov = $('pl-sub-overlay');
      const box = $('pl-sub-text');
      if (!ov || !box) return;
      const cues = pState.activeCues;
      if (!pState.activeSubId || !Array.isArray(cues) || !cues.length) {
        if (pState.lastCueText !== '') {
          pState.lastCueText = '';
          box.textContent = '';
        }
        if (ov.style.display !== 'none') ov.style.display = 'none';
        return;
      }
      const t = overrideTime !== null ? overrideTime : getCurrentPlayTime();
      // 二分查找当前时间点命中的字幕块
      let lo = 0;
      let hi = cues.length - 1;
      let hit = '';
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = cues[mid];
        if (t < c.start) {
          hi = mid - 1;
        } else if (t > c.end) {
          lo = mid + 1;
        } else {
          hit = c.text || '';
          break;
        }
      }
      if (hit !== pState.lastCueText) {
        pState.lastCueText = hit;
        box.textContent = hit;
      }
      const wantShow = hit ? 'flex' : 'none';
      if (ov.style.display !== wantShow) ov.style.display = wantShow;
    }

    function startSyncMonitor() {
      if (syncTimer) clearInterval(syncTimer);
      syncTimer = setInterval(() => {
        if (pState.activeSubId && pState.activeCues.length && !pState.isDraggingSeek) {
          renderActiveSubtitleCue();
        }
        if (!pState.wantPlaying || seekPending) return;
        checkReadyAndResumeIfNeeded();
        if (!isDualMode() || videoEl.paused) return;
        if (videoEl.readyState < 2 || audioEl.readyState < 2) return;
        const drift = audioEl.currentTime - videoEl.currentTime;
        const baseSpeed = pState.prefs.speed || 1;
        if (Math.abs(drift) > 0.28 && canDirectSeekAudioTo(videoEl.currentTime)) {
          // 明显漂移（如卡顿恢复后）：对齐音频到视频当前帧
          try { audioEl.currentTime = videoEl.currentTime; } catch { }
          videoEl.playbackRate = baseSpeed;
          audioEl.playbackRate = baseSpeed;
        } else if (Math.abs(drift) > 0.045) {
          // 轻微漂移：仅微调视频帧率 ±4% 追平音频，保持声音音调 100% 纯净无爆音
          const nudge = drift > 0 ? 1.04 : 0.96;
          videoEl.playbackRate = Math.max(0.25, Math.min(4, baseSpeed * nudge));
          audioEl.playbackRate = baseSpeed;
        } else if (Math.abs(videoEl.playbackRate - baseSpeed) > 0.005) {
          videoEl.playbackRate = baseSpeed;
        }
      }, 250);
    }

    // ==================== 控制条自动显隐、进度与章节 ====================

    function showControlsBar() {
      stageEl.classList.remove('controls-hidden');
      clearTimeout(hideControlsTimer);
    }

    function bumpControlsHideTimer() {
      showControlsBar();
      if (!pState.wantPlaying || videoEl.paused) return;
      hideControlsTimer = setTimeout(() => {
        if (pState.wantPlaying && !videoEl.paused && !pState.isDraggingSeek) {
          const pop = $('pl-chapters-popover');
          if (pop && pop.style.display !== 'none') return;
          stageEl.classList.add('controls-hidden');
        }
      }, 2800);
    }

    function findChapterAt(sec) {
      if (!pState.chapters.length) return null;
      for (const ch of pState.chapters) {
        if (sec >= ch.start && sec < ch.end) return ch;
      }
      return null;
    }

    function renderChapterTicks() {
      const ticksEl = $('pl-chapter-ticks');
      const pill = $('pl-ctl-chapter');
      const listEl = $('pl-chapters-list');
      const dur = getDuration();
      if (!ticksEl || !pill || !listEl) return;
      if (!pState.chapters.length || !(dur > 0)) {
        ticksEl.innerHTML = '';
        pill.style.display = 'none';
        if ($('pl-chapters-popover')) $('pl-chapters-popover').style.display = 'none';
        return;
      }
      ticksEl.innerHTML = pState.chapters
        .filter(c => c.start > 0 && c.start < dur)
        .map(c => `<span class="vkd-player-chapter-tick" style="left:${((c.start / dur) * 100).toFixed(3)}%"></span>`)
        .join('');
      pill.style.display = '';
      listEl.innerHTML = pState.chapters.map((c, idx) => `
        <button type="button" class="vkd-pl-chapter-row" data-ch-start="${Number.isFinite(Number(c.start)) ? Number(c.start) : 0}">
          <span class="vkd-pl-chapter-row-title">${idx + 1}. ${B.escapeHtml(c.title)}</span>
          <span class="vkd-pl-chapter-row-time">${B.escapeHtml(fmtTime(c.start))}</span>
        </button>
      `).join('');
    }

    function updateProgressUi(overrideTime = null) {
      const dur = getDuration();
      const cur = overrideTime !== null ? overrideTime : getCurrentPlayTime();
      const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      const playedBar = $('pl-played-bar');
      const thumb = $('pl-scrub-thumb');
      const timeEl = $('pl-ctl-time');
      if (playedBar) playedBar.style.width = `${pct.toFixed(3)}%`;
      if (thumb) thumb.style.left = `${pct.toFixed(3)}%`;
      if (timeEl) timeEl.textContent = `${fmtTime(cur)} / ${dur > 0 ? fmtTime(dur) : '--:--'}`;

      // 缓冲条
      const bufBar = $('pl-buf-bar');
      if (bufBar && dur > 0 && videoEl.buffered && videoEl.buffered.length > 0) {
        const offset = isOffsetStreamMode() ? (Number(pState.hlsTimeOffset) || 0) : 0;
        let bufEnd = 0;
        for (let i = 0; i < videoEl.buffered.length; i++) {
          if (offset + videoEl.buffered.start(i) <= cur + 1) {
            bufEnd = Math.max(bufEnd, offset + videoEl.buffered.end(i));
          }
        }
        bufBar.style.width = `${Math.max(0, Math.min(100, (bufEnd / dur) * 100)).toFixed(2)}%`;
      }

      // 当前章节名称
      if (pState.chapters.length) {
        const ch = findChapterAt(cur);
        const pill = $('pl-ctl-chapter');
        if (pill) pill.textContent = ch ? `📑 ${ch.title}` : `📑 ${pState.chapters.length} 章节`;
      }

      if (pState.activeSubId && pState.activeCues.length) {
        renderActiveSubtitleCue(cur);
      }
    }

    // ==================== 清理、加载与切换画质/音轨/字幕 ====================

    function releaseCurrentSession() {
      const oldToken = pState.sessionToken;
      pState.sessionToken = '';
      if (oldToken) {
        B.api('video/player-close', { token: oldToken }).catch(() => {});
      }
    }

    function clearMediaElements() {
      try { videoEl.pause(); } catch { }
      try { audioEl.pause(); } catch { }
      videoEl.querySelectorAll('track').forEach(tr => tr.remove());
      videoEl.removeAttribute('src');
      videoEl.load();
      audioEl.removeAttribute('src');
      audioEl.load();
      pState.wantPlaying = false;
      renderActiveSubtitleCue(0);
      updatePlayButtonUi();
      updateProgressUi(0);
    }

    function populateSelectors(payload) {
      // 画质下拉框
      const qSel = $('pl-ctl-quality');
      if (qSel) {
        const qs = Array.isArray(payload?.available_qualities) ? payload.available_qualities : [];
        pState.availableQualities = qs;
        if (qs.length > 1) {
          const opts = [
            `<option value="auto" ${pState.activeQuality === 'auto' ? 'selected' : ''}>自动 (${B.escapeHtml(payload.quality || '高清')})</option>`,
            ...qs.map(q => `<option value="${B.escapeHtml(q)}" ${pState.activeQuality === q ? 'selected' : ''}>${q === '2160p' ? '4K (2160p)' : q === '1440p' ? '2K (1440p)' : B.escapeHtml(q)}</option>`),
          ];
          qSel.innerHTML = opts.join('');
          qSel.style.display = '';
        } else if (payload?.quality) {
          qSel.innerHTML = `<option value="auto" selected>${B.escapeHtml(payload.quality)}</option>`;
          qSel.style.display = '';
        } else {
          qSel.style.display = 'none';
        }
      }

      // 多语种音轨下拉框
      const aSel = $('pl-ctl-audio');
      if (aSel) {
        const tracks = Array.isArray(payload?.meta?.audio_tracks) ? payload.meta.audio_tracks : [];
        if (tracks.length > 1) {
          const opts = [
            `<option value="" ${!pState.activeAudioFormatId ? 'selected' : ''}>🎙️ 原声优先</option>`,
            ...tracks.map(t => `<option value="${B.escapeHtml(t.format_id)}" ${pState.activeAudioFormatId === t.format_id ? 'selected' : ''}>🎙️ ${B.escapeHtml(t.label)}</option>`),
          ];
          aSel.innerHTML = opts.join('');
          aSel.style.display = '';
        } else {
          aSel.style.display = 'none';
        }
      }

      // 字幕下拉框
      const sSel = $('pl-ctl-sub');
      if (sSel) {
        const subs = Array.isArray(payload?.subtitles) ? payload.subtitles : [];
        pState.subtitles = subs;
        if (subs.length > 0) {
          const opts = [
            `<option value="">CC 字幕: 关</option>`,
            ...subs.map(s => `<option value="${B.escapeHtml(s.id)}" ${pState.activeSubId === s.id ? 'selected' : ''}>CC ${B.escapeHtml(s.label)}</option>`),
          ];
          sSel.innerHTML = opts.join('');
          sSel.style.display = '';
        } else {
          sSel.style.display = 'none';
        }
      }
    }

    async function applySubtitleTrack(subId, { silent = false } = {}) {
      const reqId = String(subId || '');
      const mySubGen = ++pState.subReqGen;
      pState.activeSubId = reqId;
      videoEl.querySelectorAll('track').forEach(tr => tr.remove());

      if (!reqId) {
        pState.activeCues = [];
        renderActiveSubtitleCue();
        if (!silent) showOsd('CC 字幕已关闭');
        return;
      }

      const found = pState.subtitles.find(s => s.id === reqId);
      if (!found || !pState.sessionToken) {
        pState.activeSubId = '';
        pState.activeCues = [];
        renderActiveSubtitleCue();
        return;
      }

      if (!silent) showOsd(`CC 正在加载 ${found.label}…`);
      try {
        const res = await B.api('video/player-subtitle', {
          token: pState.sessionToken,
          sub_id: reqId,
        });
        if (pState.subReqGen !== mySubGen) return;
        const resolvedId = String(res?.id || reqId);
        pState.activeSubId = resolvedId;
        pState.activeCues = Array.isArray(res?.cues) ? res.cues : [];
        const sSel = $('pl-ctl-sub');
        if (sSel && resolvedId !== reqId && pState.subtitles.some(s => s.id === resolvedId)) {
          sSel.value = resolvedId;
        }
        renderActiveSubtitleCue();
        if (res?.fallback_notice) {
          B.toast(`💡 ${res.fallback_notice}`, 'info', 4200);
        }
        if (!silent) showOsd(`CC ${res?.label || found.label}`);
      } catch (err) {
        if (pState.subReqGen !== mySubGen) return;
        pState.activeSubId = '';
        pState.activeCues = [];
        const sSel = $('pl-ctl-sub');
        if (sSel) sSel.value = '';
        renderActiveSubtitleCue();
        B.toast(`字幕加载失败：${err.message || err}`, 'warning', 4800);
      }
    }

    function updateInfoBar(item, payload = null) {
      const platEl = $('pl-info-platform');
      const titleEl = $('pl-info-title');
      const subEl = $('pl-info-sub');
      const btnRefresh = $('pl-act-refresh');
      const btnCopy = $('pl-act-copy');
      const btnDown = $('pl-act-download');

      if (!item) {
        if (platEl) platEl.style.display = 'none';
        if (titleEl) titleEl.textContent = '尚未播放视频';
        if (subEl) subEl.textContent = '支持 YouTube / Facebook / Instagram 链接直放，也可以把本地视频拖进来播放';
        if (btnRefresh) btnRefresh.disabled = true;
        if (btnCopy) btnCopy.disabled = true;
        if (btnDown) btnDown.disabled = true;
        return;
      }

      if (platEl) {
        platEl.textContent = PLATFORM_LABELS[item.platform] || '视频';
        platEl.style.display = '';
      }
      if (titleEl) titleEl.textContent = item.title || item.url || '正在加载…';
      const parts = [];
      if (item.uploader) parts.push(item.uploader);
      if (payload?.meta?.is_live) parts.push('🔴 正在直播');
      if (payload?.quality) parts.push(payload.quality);
      if (payload?.mode === 'dual') parts.push('高清音画双轨');
      else if (payload?.mode === 'dash_segments') parts.push('高清直播回放分片');
      else if (payload?.mode === 'hls_remux') parts.push('实时流封装');
      else if (item.localPath) parts.push('本地文件直放');
      if (payload?.meta?.route_label) parts.push(payload.meta.route_label);
      if (subEl) subEl.textContent = parts.join(' · ') || item.url || item.localPath;

      const isOnline = !!item.url && !item.localPath;
      if (btnRefresh) btnRefresh.disabled = !isOnline;
      if (btnCopy) btnCopy.disabled = !isOnline;
      if (btnDown) btnDown.disabled = !isOnline;
    }

    async function mountStreamPayload(item, payload, { resumeTime = 0, autoPlay = true, preserveLoadedCues = false } = {}) {
      const myGen = pState.gen;
      releaseCurrentSession();
      pState.sessionToken = payload.token || '';
      pState.baseVideoUrl = payload.video_url || '';
      pState.baseAudioUrl = payload.audio_url || '';
      pState.fragDuration = Number(payload.frag_duration) || 0;
      pState.mode = payload.mode || 'single';
      const isOffset = payload.mode === 'hls_remux' || payload.mode === 'dash_segments';
      const alignedResume = (payload.mode === 'dash_segments' && pState.fragDuration > 0 && resumeTime > 0.5)
        ? Math.floor(resumeTime / pState.fragDuration) * pState.fragDuration
        : resumeTime;
      pState.hlsTimeOffset = (isOffset && alignedResume > 0.5) ? alignedResume : 0;
      pState.meta = payload.meta || null;
      pState.chapters = Array.isArray(payload.meta?.chapters) ? payload.meta.chapters : [];

      if (payload.meta) {
        if (payload.meta.title) item.title = payload.meta.title;
        if (payload.meta.uploader) item.uploader = payload.meta.uploader;
        if (payload.meta.duration > 0) item.duration = payload.meta.duration;
        if (payload.meta.thumbnail) item.thumbnail = sanitizeThumb(payload.meta.thumbnail);
        if (payload.meta.platform) item.platform = payload.meta.platform;
        item.routeLabel = payload.meta.route_label || '';
        item.status = 'playing';
        item.error = '';
        saveList();
      }

      showEmptyOverlay(false);
      setError('');
      updateInfoBar(item, payload);
      populateSelectors(payload);
      renderPlaylist();
      renderChapterTicks();

      videoEl.querySelectorAll('track').forEach(tr => tr.remove());
      const buildInitUrl = (base) => {
        if (!base) return '';
        if (isOffset && alignedResume > 0.5) {
          const sep = base.includes('?') ? '&' : '?';
          return `${base}${sep}start=${alignedResume.toFixed(2)}`;
        }
        return base;
      };
      videoEl.src = buildInitUrl(payload.video_url);
      videoEl.load();

      if ((payload.mode === 'dual' || payload.mode === 'dash_segments') && payload.audio_url) {
        audioEl.src = buildInitUrl(payload.audio_url);
        audioEl.load();
      } else {
        audioEl.removeAttribute('src');
        audioEl.load();
      }

      if (pState.activeSubId && pState.subtitles.some(s => s.id === pState.activeSubId)) {
        if (preserveLoadedCues && pState.activeCues.length > 0) {
          renderActiveSubtitleCue();
        } else {
          applySubtitleTrack(pState.activeSubId, { silent: true });
        }
      } else {
        pState.activeSubId = '';
        pState.activeCues = [];
        renderActiveSubtitleCue();
      }

      applyVolumeAndSpeed();
      setLoading(true, '正在缓冲媒体流…');

      const waitReady = (el) => new Promise((resolve, reject) => {
        if (el.readyState >= 2) return resolve();
        const onOk = () => { cleanup(); resolve(); };
        const onErr = () => { cleanup(); reject(new Error('媒体流解码或连接失败')); };
        const to = setTimeout(() => { cleanup(); resolve(); }, 15000);
        const cleanup = () => {
          clearTimeout(to);
          el.removeEventListener('loadedmetadata', onOk);
          el.removeEventListener('canplay', onOk);
          el.removeEventListener('error', onErr);
        };
        el.addEventListener('loadedmetadata', onOk);
        el.addEventListener('canplay', onOk);
        el.addEventListener('error', onErr);
      });

      try {
        if ((payload.mode === 'dual' || payload.mode === 'dash_segments') && payload.audio_url) {
          await Promise.all([waitReady(videoEl), waitReady(audioEl)]);
        } else {
          await waitReady(videoEl);
        }
      } catch (err) {
        if (pState.gen !== myGen) return;
        throw err;
      }

      if (pState.gen !== myGen) return;
      renderChapterTicks();
      if (resumeTime > 0.5 && !isOffset) {
        try { videoEl.currentTime = resumeTime; } catch { }
        if (isDualMode()) {
          try { audioEl.currentTime = resumeTime; } catch { }
        }
      }
      setLoading(false);
      updateProgressUi();
      if (autoPlay) await playSynced();
    }

    async function playItemById(id, { forceRefresh = false, resumeTime = 0 } = {}) {
      const item = pState.list.find(x => x.id === id);
      if (!item) return;

      const myGen = ++pState.gen;
      pState.currentId = item.id;
      pState.autoRefreshTried = !!forceRefresh;
      pState.activeQuality = pState.prefs.quality || 'auto';
      pState.activeAudioFormatId = '';
      if (!resumeTime) {
        pState.activeSubId = '';
        pState.activeCues = [];
        renderActiveSubtitleCue(0);
      }

      showEmptyOverlay(false);
      setError('');
      renderPlaylist();

      // 本地视频直放分支
      if (item.localPath && !item.url) {
        releaseCurrentSession();
        clearMediaElements();
        pState.mode = 'local';
        pState.meta = { title: item.title, duration: item.duration, platform: 'local' };
        pState.chapters = [];
        pState.subtitles = [];
        item.status = 'playing';
        item.error = '';
        updateInfoBar(item, null);
        populateSelectors({ available_qualities: [], meta: { audio_tracks: [] }, subtitles: [] });
        renderChapterTicks();
        renderPlaylist();
        const fileUrl = window.electronAPI?.toFileUrl?.(item.localPath);
        if (!fileUrl) {
          setError('无法读取本地视频文件', item);
          return;
        }
        videoEl.src = fileUrl;
        videoEl.load();
        applyVolumeAndSpeed();
        if (resumeTime > 0.5) {
          videoEl.addEventListener('loadedmetadata', () => {
            if (pState.gen === myGen) { try { videoEl.currentTime = resumeTime; } catch { } }
          }, { once: true });
        }
        await playSynced();
        return;
      }

      // 在线流解析分支
      clearMediaElements();
      item.status = 'loading';
      item.error = '';
      updateInfoBar(item, null);
      renderPlaylist();
      setLoading(true, `正在解析 ${PLATFORM_LABELS[item.platform] || '视频'} 高清流…`);

      try {
        const res = await B.api('video/player-resolve', {
          url: item.url,
          quality: pState.activeQuality,
          audio_lang: B.state?.prefs?.audioLang || 'original',
          single_only: true,
          force_refresh: !!forceRefresh,
          force_ipv4: !!B.state?.prefs?.forceIpv4,
          referer: B.state?.prefs?.customReferer || '',
        });
        if (pState.gen !== myGen) {
          if (res?.token) B.api('video/player-close', { token: res.token }).catch(() => {});
          return;
        }
        if (res.is_playlist && Array.isArray(res.entries) && res.entries.length) {
          // 遇到合集链接自动展开替换到播放列表并播放首条
          expandPlaylistEntries(item.id, res.entries);
          return;
        }
        await mountStreamPayload(item, res, { resumeTime, autoPlay: true });
      } catch (err) {
        if (pState.gen !== myGen) return;
        const msg = String(err?.message || err || '解析视频流失败');
        // 首帧缓冲遇到上游 CDN 节点偶发拒绝或断流时，无需用户再点一次，自动强制刷新换流重连一次
        if (!forceRefresh && !pState.autoRefreshTried && /媒体流解码或连接失败|播放中断/.test(msg)) {
          pState.autoRefreshTried = true;
          setLoading(true, '正在自动切换备用高清流节点…');
          return await playItemById(id, { forceRefresh: true, resumeTime });
        }
        item.status = 'error';
        item.error = msg;
        setLoading(false);
        setError(msg, item);
        renderPlaylist();
      }
    }

    async function switchVariant({ quality, audioFormatId } = {}) {
      const item = pState.list.find(x => x.id === pState.currentId);
      if (!item || !item.url) return;
      const curTime = getCurrentPlayTime();
      const wasPlaying = pState.wantPlaying || !videoEl.paused;
      const myGen = ++pState.gen;

      if (quality !== undefined) {
        pState.activeQuality = quality;
        pState.prefs.quality = quality;
        savePrefs();
      }
      if (audioFormatId !== undefined) {
        pState.activeAudioFormatId = audioFormatId;
      }

      setLoading(true, '正在无缝切换清晰度/音轨…');
      try {
        const res = await B.api('video/player-switch', {
          token: pState.sessionToken,
          url: item.url,
          quality: pState.activeQuality,
          audio_format_id: pState.activeAudioFormatId,
          audio_lang: B.state?.prefs?.audioLang || 'original',
        });
        if (pState.gen !== myGen) {
          if (res?.token) B.api('video/player-close', { token: res.token }).catch(() => {});
          return;
        }
        await mountStreamPayload(item, res, { resumeTime: curTime, autoPlay: wasPlaying, preserveLoadedCues: true });
        showOsd(`✨ 已切换：${res.quality || pState.activeQuality}`);
      } catch (err) {
        if (pState.gen !== myGen) return;
        setLoading(false);
        B.toast(`切换失败：${err.message}`, 'error', 4500);
      }
    }

    // ==================== 播放列表管理 ====================

    function expandPlaylistEntries(replaceId, entries) {
      const idx = pState.list.findIndex(x => x.id === replaceId);
      const created = entries.slice(0, MAX_PLAYLIST_ITEMS).map(e => {
        const u = e.webpage_url || e.url || '';
        return {
          id: uid(),
          url: u,
          localPath: '',
          title: e.title || u,
          uploader: e.uploader || '',
          platform: e.platform || detectPlat(u),
          duration: Number(e.duration) || 0,
          thumbnail: sanitizeThumb(e.thumbnail),
          status: 'idle',
          error: '',
          routeLabel: '',
        };
      }).filter(x => x.url);
      if (!created.length) return;
      if (idx >= 0) pState.list.splice(idx, 1, ...created);
      else pState.list.push(...created);
      pState.list = pState.list.slice(0, MAX_PLAYLIST_ITEMS);
      saveList();
      renderPlaylist();
      B.toast(`📋 已自动展开播放列表（共 ${created.length} 条），开始连播`, 'success', 3800);
      playItemById(created[0].id);
    }

    async function addUrlsToPlaylist(rawUrls, { playFirst = false, metaHint = null } = {}) {
      const urls = (Array.isArray(rawUrls) ? rawUrls : B.extractUrls(String(rawUrls || '')))
        .map(u => String(u || '').trim())
        .filter(u => /^https?:\/\//i.test(u));
      if (!urls.length) {
        B.toast('请粘贴有效的 YouTube / Facebook / Instagram 视频链接', 'warning');
        return;
      }

      let firstTargetId = '';
      let addedCount = 0;

      // 若是单条疑似播放列表链接且立刻播放，先展开播放列表
      if (urls.length === 1 && playFirst && /[?&]list=/i.test(urls[0]) && !/[?&]v=/i.test(urls[0])) {
        setLoading(true, '正在读取播放列表…');
        showEmptyOverlay(false);
        try {
          const res = await B.api('video/player-resolve', { url: urls[0], single_only: false, max_entries: 50 });
          setLoading(false);
          if (res.is_playlist && Array.isArray(res.entries) && res.entries.length) {
            const placeholderId = uid();
            pState.list.push({ id: placeholderId, url: urls[0], title: res.title || urls[0], platform: detectPlat(urls[0]), status: 'idle' });
            expandPlaylistEntries(placeholderId, res.entries);
            return;
          }
        } catch (err) {
          setLoading(false);
          B.toast(`读取播放列表失败：${err.message}`, 'error', 5000);
          return;
        }
      }

      for (const u of urls) {
        const existing = pState.list.find(x => x.url === u);
        if (existing) {
          if (!firstTargetId) firstTargetId = existing.id;
          continue;
        }
        const item = {
          id: uid(),
          url: u,
          localPath: '',
          title: (metaHint && urls.length === 1 && metaHint.title) ? metaHint.title : u,
          uploader: (metaHint && urls.length === 1 && metaHint.uploader) ? metaHint.uploader : '',
          platform: (metaHint && urls.length === 1 && metaHint.platform) ? metaHint.platform : detectPlat(u),
          duration: (metaHint && urls.length === 1 && Number(metaHint.duration)) ? Number(metaHint.duration) : 0,
          thumbnail: (metaHint && urls.length === 1 && metaHint.thumbnail) ? sanitizeThumb(metaHint.thumbnail) : '',
          status: 'idle',
          error: '',
          routeLabel: '',
        };
        pState.list.push(item);
        addedCount++;
        if (!firstTargetId) firstTargetId = item.id;
      }

      if (pState.list.length > MAX_PLAYLIST_ITEMS) {
        pState.list = pState.list.slice(-MAX_PLAYLIST_ITEMS);
      }
      saveList();
      renderPlaylist();

      if (playFirst && firstTargetId) {
        return await playItemById(firstTargetId);
      } else if (!pState.currentId && firstTargetId) {
        return await playItemById(firstTargetId);
      } else if (addedCount > 0) {
        B.toast(`➕ 已加入播放列表（+${addedCount} 条）`, 'success', 2600);
      } else {
        B.toast('该链接已在播放列表中', 'info', 2200);
      }
    }

    function addLocalVideosToPlaylist(filePaths, { playFirst = true } = {}) {
      const valid = (Array.isArray(filePaths) ? filePaths : []).filter(p => typeof p === 'string' && p.trim() && window.electronAPI?.fsExists?.(p));
      if (!valid.length) return;
      let firstId = '';
      for (const fp of valid) {
        const existing = pState.list.find(x => x.localPath === fp);
        if (existing) {
          if (!firstId) firstId = existing.id;
          continue;
        }
        const name = fp.split(/[\\/]/).pop() || fp;
        const item = {
          id: uid(),
          url: '',
          localPath: fp,
          title: name,
          uploader: '本地文件',
          platform: 'local',
          duration: 0,
          thumbnail: '',
          status: 'idle',
          error: '',
          routeLabel: '',
        };
        pState.list.push(item);
        if (!firstId) firstId = item.id;
      }
      saveList();
      renderPlaylist();
      if (playFirst && firstId) playItemById(firstId);
    }

    function playAdjacent(step) {
      if (!pState.list.length) return;
      const idx = pState.list.findIndex(x => x.id === pState.currentId);
      if (idx < 0) {
        playItemById(pState.list[0].id);
        return;
      }
      let nextIdx = idx + step;
      if (nextIdx >= pState.list.length) {
        if (pState.prefs.loopMode === 'all') nextIdx = 0;
        else { B.toast('已播放到列表最后一条', 'info', 2200); return; }
      } else if (nextIdx < 0) {
        if (pState.prefs.loopMode === 'all') nextIdx = pState.list.length - 1;
        else nextIdx = 0;
      }
      playItemById(pState.list[nextIdx].id);
    }

    function sendItemToDownloadQueue(item, { switchPanel = true, startNow = true } = {}) {
      if (!item || !item.url) {
        B.toast('本地文件无需下载', 'info');
        return;
      }
      if (!B.hasActiveUrlInQueue?.(item.url)) {
        const task = B.createTaskFromEntry({
          url: item.url,
          webpage_url: item.url,
          title: item.title || item.url,
          uploader: item.uploader || '',
          duration: item.duration || 0,
          thumbnail: item.thumbnail || '',
          platform: item.platform || detectPlat(item.url),
        });
        B.state.queue.unshift(task);
        B.renderQueue();
        if (startNow) B.pumpQueue();
        B.toast(`⬇ 已将「${(item.title || '视频').slice(0, 26)}」送入下载队列`, 'success', 3200);
      } else {
        B.toast('该视频已在下载队列中', 'info', 2400);
      }
      if (switchPanel) {
        B.switchMainPanel('download');
        B.switchView('queue');
      }
    }

    function renderPlaylist() {
      const listEl = $('pl-playlist-items');
      const emptyEl = $('pl-playlist-empty');
      const countEl = $('pl-list-count');
      const navBadge = $('pl-nav-badge');
      const dlAllBtn = $('pl-list-download-all');
      if (!listEl || !emptyEl) return;

      const total = pState.list.length;
      if (countEl) countEl.textContent = String(total);
      if (navBadge) {
        navBadge.textContent = String(total);
        navBadge.style.display = total > 0 ? '' : 'none';
      }
      const onlineCount = pState.list.filter(x => !!x.url).length;
      if (dlAllBtn) dlAllBtn.disabled = onlineCount === 0;

      if (!total) {
        listEl.innerHTML = '';
        emptyEl.style.display = 'flex';
        return;
      }
      emptyEl.style.display = 'none';

      listEl.innerHTML = pState.list.map((it, idx) => {
        const active = it.id === pState.currentId;
        const safeId = B.escapeHtml(it.id);
        const dur = it.duration > 0 ? B.formatDuration(it.duration) : '';
        const platLabel = Object.hasOwn(PLATFORM_LABELS, it.platform) ? PLATFORM_LABELS[it.platform] : '视频';
        const safeItemThumb = sanitizeThumb(it.thumbnail);
        const thumb = safeItemThumb
          ? `<img src="${B.escapeHtml(safeItemThumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
          : `<span>${it.platform === 'local' ? '🎞️' : '▶'}</span>`;
        const metaText = it.status === 'error'
          ? `失败：${it.error || '无法播放'}`
          : it.status === 'loading'
            ? '正在解析高清流…'
            : [platLabel, it.uploader].filter(Boolean).join(' · ');

        return `
          <div class="vkd-pl-item ${active ? 'active' : ''} ${it.status === 'error' ? 'is-error' : ''}" data-pl-item-id="${safeId}">
            <div class="vkd-pl-item-thumb">
              ${thumb}
              ${active ? `<span class="vkd-pl-item-now">${it.status === 'loading' ? '加载中' : '播放中'}</span>` : ''}
              ${dur ? `<span class="vkd-pl-item-dur">${B.escapeHtml(dur)}</span>` : ''}
            </div>
            <div class="vkd-pl-item-info">
              <div class="vkd-pl-item-title" title="${B.escapeHtml(it.title)}">${idx + 1}. ${B.escapeHtml(it.title)}</div>
              <div class="vkd-pl-item-meta ${it.status === 'error' ? 'err' : ''}" title="${B.escapeHtml(metaText)}">${B.escapeHtml(metaText)}</div>
            </div>
            <div class="vkd-pl-item-ops">
              ${it.url ? `<button type="button" class="vkd-pl-item-op" data-pl-op="download" data-id="${safeId}" title="送入下载队列">⬇</button>` : ''}
              <button type="button" class="vkd-pl-item-op del" data-pl-op="remove" data-id="${safeId}" title="从播放列表移除">✕</button>
            </div>
          </div>
        `;
      }).join('');
    }

    // ==================== 媒体事件绑定 ====================

    videoEl.addEventListener('timeupdate', () => {
      if (!pState.isDraggingSeek) updateProgressUi();
    });
    videoEl.addEventListener('progress', () => updateProgressUi());
    videoEl.addEventListener('durationchange', () => {
      updateProgressUi();
      renderChapterTicks();
    });
    videoEl.addEventListener('play', () => {
      updatePlayButtonUi();
      bumpControlsHideTimer();
    });
    videoEl.addEventListener('pause', () => {
      updatePlayButtonUi();
      if (!pState.wantPlaying) showControlsBar();
    });
    function scheduleBufferPause(which) {
      if (!pState.wantPlaying || seekPending) return;
      clearTimeout(waitDebounceTimer);
      const myGen = pState.gen;
      waitDebounceTimer = setTimeout(() => {
        if (pState.gen !== myGen || !pState.wantPlaying || seekPending) return;
        const stillWaiting = which === 'audio'
          ? (isDualMode() && audioEl.readyState < 3)
          : (videoEl.readyState < 3);
        if (!stillWaiting) return;
        setLoading(true, which === 'audio' ? '正在缓冲音轨…' : '正在缓冲…');
        if (isDualMode()) {
          if (which === 'video' && !audioEl.paused) { try { audioEl.pause(); } catch { } }
          if (which === 'audio' && !videoEl.paused) { try { videoEl.pause(); } catch { } }
        }
      }, 150);
    }

    videoEl.addEventListener('waiting', () => scheduleBufferPause('video'));
    videoEl.addEventListener('playing', () => {
      clearTimeout(waitDebounceTimer);
      if (!isDualMode() || audioEl.readyState >= 2) setLoading(false);
      if (isDualMode() && pState.wantPlaying && audioEl.paused && !seekPending) {
        if (Math.abs(audioEl.currentTime - videoEl.currentTime) > 0.15) {
          try { audioEl.currentTime = videoEl.currentTime; } catch { }
        }
        audioEl.play().catch(() => {});
      }
      updatePlayButtonUi();
    });
    videoEl.addEventListener('canplay', checkReadyAndResumeIfNeeded);
    videoEl.addEventListener('canplaythrough', checkReadyAndResumeIfNeeded);
    videoEl.addEventListener('seeked', checkReadyAndResumeIfNeeded);
    audioEl.addEventListener('waiting', () => {
      if (isDualMode()) scheduleBufferPause('audio');
    });
    audioEl.addEventListener('canplay', checkReadyAndResumeIfNeeded);
    audioEl.addEventListener('canplaythrough', checkReadyAndResumeIfNeeded);
    audioEl.addEventListener('seeked', checkReadyAndResumeIfNeeded);

    videoEl.addEventListener('ended', () => {
      if (isDualMode()) { try { audioEl.pause(); } catch { } }
      pState.wantPlaying = false;
      updatePlayButtonUi();
      if (pState.prefs.loopMode === 'one') {
        seekTo(0);
        playSynced();
        return;
      }
      const idx = pState.list.findIndex(x => x.id === pState.currentId);
      if (idx >= 0 && (idx + 1 < pState.list.length || pState.prefs.loopMode === 'all')) {
        playAdjacent(1);
      } else {
        showControlsBar();
      }
    });

    const handleMediaStreamError = () => {
      if (!videoEl.getAttribute('src') || pState.loading) return;
      const item = pState.list.find(x => x.id === pState.currentId);
      if (!item) return;
      // 在线流如果因临时签名过期出错，自动无感刷新重连一次
      if (item.url && !item.localPath && !pState.autoRefreshTried) {
        const resumeAt = Number(videoEl.currentTime) || 0;
        B.toast('🔄 媒体流连接中断，正在自动刷新续播…', 'info', 3000);
        playItemById(item.id, { forceRefresh: true, resumeTime: resumeAt });
        return;
      }
      setLoading(false);
      pState.wantPlaying = false;
      updatePlayButtonUi();
      setError('媒体流播放中断或链接已失效，请点击「重试播放」重新拉流。', item);
    };
    videoEl.addEventListener('error', handleMediaStreamError);
    audioEl.addEventListener('error', () => {
      if (isDualMode() && audioEl.getAttribute('src')) handleMediaStreamError();
    });

    // ==================== UI 控件交互绑定 ====================

    const urlInput = $('pl-url-input');
    const submitInput = (playFirst) => {
      const val = (urlInput?.value || '').trim();
      if (!val) {
        B.toast('请先在上方粘贴 YouTube / Facebook / Instagram 视频链接', 'warning');
        urlInput?.focus();
        return;
      }
      urlInput.value = '';
      addUrlsToPlaylist(val, { playFirst });
    };

    urlInput?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitInput(true);
      }
    });
    $('pl-btn-play-now')?.addEventListener('click', () => submitInput(true));
    $('pl-btn-add-list')?.addEventListener('click', () => submitInput(false));

    const pasteAndPlay = () => {
      const txt = window.electronAPI?.readClipboardText?.() || '';
      const urls = B.extractUrls(txt);
      if (!urls.length) {
        B.toast('剪贴板中没有检测到视频链接', 'warning');
        return;
      }
      addUrlsToPlaylist(urls, { playFirst: true });
    };
    $('pl-btn-paste-play')?.addEventListener('click', pasteAndPlay);
    $('pl-empty-paste-btn')?.addEventListener('click', pasteAndPlay);

    // 播放控制按钮
    $('pl-ctl-play')?.addEventListener('click', togglePlayPause);
    $('pl-ctl-prev')?.addEventListener('click', () => playAdjacent(-1));
    $('pl-ctl-next')?.addEventListener('click', () => playAdjacent(1));
    $('pl-ctl-mute')?.addEventListener('click', () => {
      pState.prefs.muted = !pState.prefs.muted;
      savePrefs();
      applyVolumeAndSpeed();
      showOsd(pState.prefs.muted ? '🔇 静音' : `🔊 ${Math.round(pState.prefs.volume * 100)}%`);
    });
    $('pl-ctl-vol')?.addEventListener('input', (e) => {
      const v = Math.max(0, Math.min(1, Number(e.target.value) || 0));
      pState.prefs.volume = v;
      pState.prefs.muted = v === 0;
      savePrefs();
      applyVolumeAndSpeed();
    });
    $('pl-ctl-quality')?.addEventListener('change', (e) => {
      switchVariant({ quality: e.target.value });
    });
    $('pl-ctl-audio')?.addEventListener('change', (e) => {
      switchVariant({ audioFormatId: e.target.value });
    });
    $('pl-ctl-sub')?.addEventListener('change', (e) => {
      applySubtitleTrack(e.target.value);
    });
    $('pl-ctl-speed')?.addEventListener('change', (e) => {
      const spd = Number(e.target.value) || 1;
      pState.prefs.speed = spd;
      savePrefs();
      applyVolumeAndSpeed();
      showOsd(`⚡ ${spd}× 倍速`);
    });
    $('pl-ctl-loop')?.addEventListener('click', () => {
      const order = ['seq', 'all', 'one'];
      const curIdx = order.indexOf(pState.prefs.loopMode);
      pState.prefs.loopMode = order[(curIdx + 1) % order.length];
      savePrefs();
      updateLoopUi();
      const names = { seq: '顺序连播', all: '列表循环', one: '单曲循环' };
      showOsd(names[pState.prefs.loopMode]);
    });
    $('pl-ctl-pip')?.addEventListener('click', async () => {
      if (!videoEl.getAttribute('src')) return;
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else if (document.pictureInPictureEnabled && typeof videoEl.requestPictureInPicture === 'function') {
          await videoEl.requestPictureInPicture();
        } else {
          B.toast('当前环境暂不支持画中画模式', 'warning');
        }
      } catch (err) {
        B.toast(`切换画中画失败：${err.message}`, 'warning');
      }
    });
    $('pl-ctl-theater')?.addEventListener('click', () => {
      pState.prefs.theater = !pState.prefs.theater;
      savePrefs();
      applyTheaterUi();
    });
    let usedWinFsFallback = false;
    const isPlayerFullscreen = () =>
      document.fullscreenElement === stageEl || stageEl.classList.contains('is-web-fullscreen');

    const syncFullscreenUi = () => {
      const fsOn = isPlayerFullscreen();
      const btn = $('pl-ctl-fs');
      if (btn) {
        btn.classList.toggle('active', fsOn);
        btn.title = fsOn ? '退出全屏 (Esc / F)' : '全屏播放 (F)';
        const useEl = btn.querySelector('use');
        if (useEl) useEl.setAttribute('href', fsOn ? '#ic-pl-fs-exit' : '#ic-pl-fs');
      }
      if (!document.fullscreenElement && !stageEl.classList.contains('is-web-fullscreen') && usedWinFsFallback) {
        usedWinFsFallback = false;
        window.electronAPI?.setWindowFullscreen?.(false);
      }
    };

    const exitPlayerFullscreen = async () => {
      if (stageEl.classList.contains('is-web-fullscreen')) {
        stageEl.classList.remove('is-web-fullscreen');
        document.body.classList.remove('player-web-fullscreen');
      }
      if (document.fullscreenElement) {
        try {
          await Promise.race([
            document.exitFullscreen(),
            new Promise(r => setTimeout(r, 1200)),
          ]);
        } catch { }
      }
      syncFullscreenUi();
      if (usedWinFsFallback) {
        usedWinFsFallback = false;
        await window.electronAPI?.setWindowFullscreen?.(false);
      }
      syncFullscreenUi();
    };

    const toggleFullscreen = async () => {
      if (isPlayerFullscreen()) {
        await exitPlayerFullscreen();
        return;
      }
      let html5Ok = false;
      if (typeof stageEl.requestFullscreen === 'function') {
        try {
          await Promise.race([
            stageEl.requestFullscreen(),
            new Promise(r => setTimeout(r, 1200)),
          ]);
          html5Ok = document.fullscreenElement === stageEl;
        } catch {
          html5Ok = false;
        }
      }
      if (!html5Ok) {
        stageEl.classList.add('is-web-fullscreen');
        document.body.classList.add('player-web-fullscreen');
        syncFullscreenUi();
        const res = await window.electronAPI?.setWindowFullscreen?.(true);
        usedWinFsFallback = !!(res && res.ok);
      }
      syncFullscreenUi();
      stageEl.focus?.();
    };

    document.addEventListener('fullscreenchange', syncFullscreenUi);
    $('pl-ctl-fs')?.addEventListener('click', toggleFullscreen);

    // 画面点击播放/暂停 & 舞台双击全屏（含尚未加载视频的空舞台状态）
    let clickTimer = null;
    videoEl.addEventListener('click', () => {
      if ($('pl-chapters-popover')) $('pl-chapters-popover').style.display = 'none';
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => togglePlayPause(), 190);
    });
    stageEl.addEventListener('dblclick', (e) => {
      if (e.target.closest('button, input, select, a, .vkd-player-controls, .vkd-player-chapters-pop')) return;
      clearTimeout(clickTimer);
      toggleFullscreen();
    });

    stageEl.addEventListener('mousemove', bumpControlsHideTimer);
    stageEl.addEventListener('mouseleave', () => {
      if (pState.wantPlaying && !videoEl.paused && !pState.isDraggingSeek) {
        stageEl.classList.add('controls-hidden');
      }
    });

    // 进度条拖拽与悬停预览（含章节标题提示）
    const progWrap = $('pl-progress-wrap');
    const hoverTip = $('pl-hover-tip');
    const ratioFromClientX = (clientX) => {
      const rect = progWrap.getBoundingClientRect();
      if (!(rect.width > 0)) return 0;
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };

    const updateHoverTip = (clientX) => {
      const dur = getDuration();
      if (!hoverTip || !(dur > 0)) return;
      const ratio = ratioFromClientX(clientX);
      const sec = ratio * dur;
      const ch = findChapterAt(sec);
      hoverTip.textContent = ch ? `${fmtTime(sec)} · ${ch.title}` : fmtTime(sec);
      hoverTip.style.left = `${(ratio * 100).toFixed(2)}%`;
      hoverTip.style.display = 'block';
    };

    progWrap?.addEventListener('mousemove', (e) => updateHoverTip(e.clientX));
    progWrap?.addEventListener('mouseleave', () => {
      if (!pState.isDraggingSeek && hoverTip) hoverTip.style.display = 'none';
    });
    progWrap?.addEventListener('pointerdown', (e) => {
      const dur = getDuration();
      if (!(dur > 0)) return;
      e.preventDefault();
      pState.isDraggingSeek = true;
      progWrap.classList.add('dragging');
      progWrap.setPointerCapture?.(e.pointerId);
      const preview = ratioFromClientX(e.clientX) * dur;
      updateProgressUi(preview);
      updateHoverTip(e.clientX);

      const onMove = (ev) => {
        const t = ratioFromClientX(ev.clientX) * dur;
        updateProgressUi(t);
        updateHoverTip(ev.clientX);
      };
      const onUp = (ev) => {
        pState.isDraggingSeek = false;
        progWrap.classList.remove('dragging');
        if (hoverTip) hoverTip.style.display = 'none';
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        seekTo(ratioFromClientX(ev.clientX) * dur);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // 章节弹层
    $('pl-ctl-chapter')?.addEventListener('click', (e) => {
      e.stopPropagation();
      const pop = $('pl-chapters-popover');
      if (!pop) return;
      const opening = pop.style.display === 'none';
      pop.style.display = opening ? 'flex' : 'none';
      if (opening) showControlsBar();
    });
    $('pl-chapters-close')?.addEventListener('click', () => {
      if ($('pl-chapters-popover')) $('pl-chapters-popover').style.display = 'none';
    });
    $('pl-chapters-list')?.addEventListener('click', (e) => {
      const row = e.target.closest('[data-ch-start]');
      if (!row) return;
      const startSec = Number(row.dataset.chStart);
      if (Number.isFinite(startSec)) seekTo(startSec, { showTip: true });
      if ($('pl-chapters-popover')) $('pl-chapters-popover').style.display = 'none';
    });

    // 错误覆盖层按钮
    $('pl-err-retry')?.addEventListener('click', () => {
      if (pState.currentId) playItemById(pState.currentId, { forceRefresh: true });
    });
    $('pl-err-login')?.addEventListener('click', () => B.openDrawer?.('btn-login-youtube'));
    $('pl-err-proxy')?.addEventListener('click', () => B.openDrawer?.('set-proxy-mode'));

    // 视频信息条联动按钮
    $('pl-act-refresh')?.addEventListener('click', () => {
      if (!pState.currentId) return;
      const resumeAt = Number(videoEl.currentTime) || 0;
      playItemById(pState.currentId, { forceRefresh: true, resumeTime: resumeAt });
    });
    $('pl-act-copy')?.addEventListener('click', () => {
      const item = pState.list.find(x => x.id === pState.currentId);
      if (!item?.url) return;
      window.electronAPI?.writeClipboardText?.(item.url);
      B.toast('🔗 已复制视频链接到剪贴板', 'success', 2400);
    });
    $('pl-act-download')?.addEventListener('click', () => {
      const item = pState.list.find(x => x.id === pState.currentId);
      if (item) sendItemToDownloadQueue(item, { switchPanel: true, startNow: true });
    });

    // 右侧播放列表交互
    $('pl-playlist-items')?.addEventListener('click', (e) => {
      const opBtn = e.target.closest('[data-pl-op]');
      if (opBtn) {
        e.stopPropagation();
        const op = opBtn.dataset.plOp;
        const id = opBtn.dataset.id;
        const item = pState.list.find(x => x.id === id);
        if (!item) return;
        if (op === 'download') {
          sendItemToDownloadQueue(item, { switchPanel: false, startNow: true });
        } else if (op === 'remove') {
          const wasCurrent = pState.currentId === id;
          pState.list = pState.list.filter(x => x.id !== id);
          saveList();
          if (wasCurrent) {
            releaseCurrentSession();
            clearMediaElements();
            pState.currentId = '';
            updateInfoBar(null);
            showEmptyOverlay(true);
            setError('');
            setLoading(false);
          }
          renderPlaylist();
        }
        return;
      }
      const row = e.target.closest('[data-pl-item-id]');
      if (row) {
        playItemById(row.dataset.plItemId);
      }
    });

    $('pl-list-download-all')?.addEventListener('click', () => {
      const online = pState.list.filter(x => !!x.url);
      if (!online.length) return;
      let added = 0;
      for (let i = online.length - 1; i >= 0; i--) {
        const it = online[i];
        if (B.hasActiveUrlInQueue?.(it.url)) continue;
        B.state.queue.unshift(B.createTaskFromEntry({
          url: it.url,
          webpage_url: it.url,
          title: it.title || it.url,
          uploader: it.uploader || '',
          duration: it.duration || 0,
          thumbnail: it.thumbnail || '',
          platform: it.platform || detectPlat(it.url),
        }));
        added++;
      }
      B.switchMainPanel('download');
      B.switchView('queue');
      B.renderQueue();
      if (added > 0) {
        B.pumpQueue();
        B.toast(`⬇ 已将 ${added} 个视频全部送入下载队列`, 'success', 3800);
      } else {
        B.toast('列表中的视频均已在下载队列中', 'info', 2500);
      }
    });

    $('pl-list-clear')?.addEventListener('click', () => {
      if (!pState.list.length) return;
      releaseCurrentSession();
      clearMediaElements();
      pState.list = [];
      pState.currentId = '';
      pState.chapters = [];
      pState.subtitles = [];
      saveList();
      updateInfoBar(null);
      showEmptyOverlay(true);
      setError('');
      setLoading(false);
      renderPlaylist();
      B.toast('已清空播放列表', 'info', 2000);
    });

    // 播放器专属快捷键（仅在「在线播放」面板且焦点不在输入控件时生效）
    document.addEventListener('keydown', (e) => {
      if (B.state.panel !== 'player') return;
      const tag = (document.activeElement?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const key = e.key;
      if (key === 'Escape' && isPlayerFullscreen()) {
        e.preventDefault();
        exitPlayerFullscreen();
      } else if (key === ' ' || key === 'k' || key === 'K') {
        e.preventDefault();
        togglePlayPause();
      } else if (key === 'ArrowLeft') {
        e.preventDefault();
        seekTo((Number(videoEl.currentTime) || 0) - 5, { showTip: true });
      } else if (key === 'ArrowRight') {
        e.preventDefault();
        seekTo((Number(videoEl.currentTime) || 0) + 5, { showTip: true });
      } else if (key === 'ArrowUp') {
        e.preventDefault();
        pState.prefs.volume = Math.min(1, Number((pState.prefs.volume + 0.1).toFixed(2)));
        pState.prefs.muted = false;
        savePrefs();
        applyVolumeAndSpeed();
        showOsd(`🔊 ${Math.round(pState.prefs.volume * 100)}%`);
      } else if (key === 'ArrowDown') {
        e.preventDefault();
        pState.prefs.volume = Math.max(0, Number((pState.prefs.volume - 0.1).toFixed(2)));
        pState.prefs.muted = pState.prefs.volume === 0;
        savePrefs();
        applyVolumeAndSpeed();
        showOsd(pState.prefs.muted ? '🔇 静音' : `🔊 ${Math.round(pState.prefs.volume * 100)}%`);
      } else if (key === 'm' || key === 'M') {
        e.preventDefault();
        $('pl-ctl-mute')?.click();
      } else if (key === 'f' || key === 'F') {
        e.preventDefault();
        toggleFullscreen();
      } else if (key === 'n' || key === 'N') {
        e.preventDefault();
        playAdjacent(1);
      } else if (key === 'p' || key === 'P') {
        e.preventDefault();
        playAdjacent(-1);
      } else if (key === '[' || key === ']') {
        e.preventDefault();
        const speeds = [0.5, 0.75, 1, 1.25, 1.5, 2];
        const idx = speeds.indexOf(pState.prefs.speed);
        const nextIdx = Math.max(0, Math.min(speeds.length - 1, (idx < 0 ? 2 : idx) + (key === ']' ? 1 : -1)));
        pState.prefs.speed = speeds[nextIdx];
        savePrefs();
        applyVolumeAndSpeed();
        showOsd(`⚡ ${pState.prefs.speed}× 倍速`);
      }
    });

    window.addEventListener('beforeunload', () => {
      releaseCurrentSession();
    });

    // 初始化
    loadPersisted();
    applyVolumeAndSpeed();
    updateLoopUi();
    applyTheaterUi();
    renderPlaylist();
    updateInfoBar(null);
    startSyncMonitor();

    // 对外暴露桥接接口（供下载页「▶ 播放」、剪贴板浮条、拖放与冒烟测试调用）
    window._vkdPlayer = {
      playUrl: (url, metaHint = null) => {
        B.switchMainPanel('player');
        return addUrlsToPlaylist([url], { playFirst: true, metaHint });
      },
      addUrls: (urls, opts = {}) => {
        B.switchMainPanel('player');
        return addUrlsToPlaylist(urls, opts);
      },
      playLocalFiles: (files) => {
        B.switchMainPanel('player');
        addLocalVideosToPlaylist(files, { playFirst: true });
      },
      seekTo: (sec) => seekTo(sec),
      toggleFullscreen: () => toggleFullscreen(),
      isFullscreen: () => isPlayerFullscreen(),
      getState: () => ({
        listCount: pState.list.length,
        currentId: pState.currentId,
        mode: pState.mode,
        playing: pState.wantPlaying && !videoEl.paused,
        hasSession: !!pState.sessionToken,
        fullscreen: isPlayerFullscreen(),
        activeSubId: pState.activeSubId,
        cueCount: pState.activeCues.length,
        currentCueText: pState.lastCueText,
      }),
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
