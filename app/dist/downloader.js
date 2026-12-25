'use strict';
(function () {
  const PREFS_KEY = 'vkd_prefs_v1';
  const HISTORY_KEY = 'vkd_history_v1';
  const QUEUE_KEY = 'vkd_queue_v1';
  const CMP_QUEUE_KEY = 'vkd_cmp_queue_v1';
  const MAX_HISTORY = 120;

  const state = {
    panel: 'download', // 'download' | 'compress' | 'tools'
    view: 'queue',
    mode: 'video', // 'video' | 'audio'
    queue: [],
    history: [],
    activeJobs: new Map(), // jobId -> item
    compressQueue: [],
    activeCompressJob: null,
    activeToolBusy: false,
    activeToolPercent: 0,
    lastBusySent: false,
    lastTaskbarSent: -2,
    gpuInfo: null,
    prefs: {
      uiMode: 'simple', // 'simple'（默认给小白）| 'pro'（全部专业功能）
      maxEntries: 50,
      limitRate: '',
      quality: '1080p',
      format: 'mp4',
      audioFormat: 'mp3',
      audioBitrate: '320K',
      subtitles: false,
      embedSubs: false,
      subLang: 'zh-Hans,en',
      subOnlyLang: 'zh-Hans,en',
      subOnlyFormat: 'srt_txt',
      audioLang: 'original',
      codecPref: 'h264',
      sponsorBlock: '',
      autoUploaderDir: false,
      forceIpv4: false,
      customReferer: '',
      maxParallel: 3,
      threads: 16,
      outputDir: '',
      naming: 'title_id',
      autoParse: true,
      autoDownload: false,
      autoCompress: false,
      useArchive: false,
      useAria2: true,
      v29SpeedMigrated: true,
      clipWatch: false,
      clipMode: 'banner',
      cmpMode: 'compat',
      cmpQualityTier: 'balanced',
      cmpSmartVmaf: true,
      cmpTargetMb: 25,
      cmpMaxHeight: 0,
      cmpUseGpu: false,
      cmpOutputDir: '',
    },
    net: null,
    engine: null,
  };

  const $ = id => document.getElementById(id);

  // ==================== IPC 封装 ====================
  async function api(endpoint, payload = {}) {
    const res = await window.electronAPI.apiCall(endpoint, payload);
    if (!res || !res.success) {
      throw new Error(res?.error || `请求失败 (${endpoint})`);
    }
    return res.data;
  }

  // ==================== 工具函数 ====================
  function uid() {
    return (crypto.randomUUID ? crypto.randomUUID() : `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
  }

  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function isPrivateIpv4Octets(a, b, c = 0) {
    return a === 0 || a === 10 || a === 127
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 0 && (c === 0 || c === 2))
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 198 && b === 51 && c === 100)
      || (a === 203 && b === 0 && c === 113)
      || a >= 224;
  }

  function parseIpv6WordsBrowser(ip) {
    let s = String(ip || '').toLowerCase();
    const z = s.indexOf('%');
    if (z >= 0) s = s.slice(0, z);
    const v4Tail = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4Tail) {
      const octs = v4Tail.slice(2).map(Number);
      if (octs.some(o => o > 255)) return null;
      s = `${v4Tail[1]}${((octs[0] << 8) | octs[1]).toString(16)}:${((octs[2] << 8) | octs[3]).toString(16)}`;
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
    const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
    if (full.length !== 8) return null;
    const words = [];
    for (const part of full) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      words.push(parseInt(part, 16));
    }
    return words;
  }

  function isPrivateHostBrowser(rawHostname) {
    const h = String(rawHostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.includes('%')) return true;
    const m4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m4) {
      const [a, b, c, d] = m4.slice(1).map(Number);
      if (a > 255 || b > 255 || c > 255 || d > 255) return true;
      return isPrivateIpv4Octets(a, b, c);
    }
    if (h.includes(':')) {
      const w = parseIpv6WordsBrowser(h);
      if (!w) return true;
      const isZero = (n) => w.slice(0, n).every(x => x === 0);
      const isPrivPair = (hi, lo) => isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
      if (isZero(7) && (w[7] === 0 || w[7] === 1)) return true;
      if ((w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0 || (w[0] & 0xff00) === 0xff00) return true;
      if ((w[0] === 0x0100 && w.slice(1, 4).every(x => x === 0)) || (w[0] === 0x2001 && w[1] === 0x0db8)) return true;
      if (isZero(6) || (isZero(5) && w[5] === 0xffff) || (isZero(4) && w[4] === 0xffff && w[5] === 0)) return isPrivPair(w[6], w[7]);
      if (w[0] === 0x0064 && w[1] === 0xff9b && (w[2] === 0 || w[2] === 1)) return isPrivPair(w[6], w[7]);
      if (w[0] === 0x2002) return isPrivPair(w[1], w[2]);
      if (w[0] === 0x2001 && w[1] === 0x0000) return isPrivPair(w[6] ^ 0xffff, w[7] ^ 0xffff);
    }
    return false;
  }

  function sanitizeThumbUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if (u.protocol !== 'https:' || u.username || u.password) return '';
      if (isPrivateHostBrowser(u.hostname)) return '';
      return u.href;
    } catch {
      return '';
    }
  }

  function isSafePublicHttpUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return false;
      return !isPrivateHostBrowser(u.hostname);
    } catch {
      return false;
    }
  }

  function maskProxyDisplay(raw) {
    return String(raw || '').replace(/([a-zA-Z0-9+.-]+:\/\/)([^:@/\s]+(?::[^@/\s]+)?)@/g, '$1***@');
  }

  document.addEventListener('error', (e) => {
    const t = e.target;
    if (t && t.tagName === 'IMG' && t.closest('.vkd-thumb-wrap')) {
      t.style.display = 'none';
    }
  }, true);

  function formatDuration(sec) {
    const s = Math.round(Number(sec) || 0);
    if (s <= 0) return '';
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    return h > 0
      ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
      : `${m}:${String(r).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    const b = Number(bytes) || 0;
    if (b <= 0) return '';
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function parseSpeedToBytes(speedStr) {
    const m = String(speedStr || '').match(/([\d.]+)\s*(B|KB|KiB|MB|MiB|GB|GiB)\/s/i);
    if (!m) return 0;
    const val = parseFloat(m[1]) || 0;
    const unit = m[2].toUpperCase();
    if (unit.startsWith('G')) return val * 1024 * 1024 * 1024;
    if (unit.startsWith('M')) return val * 1024 * 1024;
    if (unit.startsWith('K')) return val * 1024;
    return val;
  }

  function detectPlatform(url) {
    try {
      const h = new URL(String(url || '')).hostname.toLowerCase();
      if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(h)) return 'youtube';
      if (/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/.test(h)) return 'facebook';
      if (/(^|\.)(instagram\.com|instagr\.am)$/.test(h)) return 'instagram';
      if (/(^|\.)(tiktok\.com|douyin\.com)$/.test(h)) return 'tiktok';
      if (/(^|\.)(bilibili\.com|b23\.tv)$/.test(h)) return 'bilibili';
      if (/(^|\.)(x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)$/.test(h)) return 'x';
      if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(h)) return 'xiaohongshu';
      if (/(^|\.)(threads\.net|threads\.com)$/.test(h)) return 'threads';
      if (/(^|\.)(reddit\.com|redd\.it)$/.test(h)) return 'reddit';
      if (/(^|\.)vimeo\.com$/.test(h)) return 'vimeo';
      if (/(^|\.)twitch\.tv$/.test(h)) return 'twitch';
      if (/(^|\.)(pinterest\.com|pin\.it)$/.test(h)) return 'pinterest';
    } catch { }
    return 'other';
  }

  const PLATFORM_META = {
    youtube: { label: 'YouTube', icon: '▶' },
    facebook: { label: 'Facebook', icon: '📘' },
    instagram: { label: 'Instagram', icon: '📷' },
    tiktok: { label: 'TikTok', icon: '🎵' },
    bilibili: { label: 'Bilibili', icon: '📺' },
    x: { label: 'X', icon: '𝕏' },
    xiaohongshu: { label: '小红书', icon: '📕' },
    threads: { label: 'Threads', icon: '🧵' },
    reddit: { label: 'Reddit', icon: '🤖' },
    vimeo: { label: 'Vimeo', icon: '🎞️' },
    twitch: { label: 'Twitch', icon: '🎮' },
    pinterest: { label: 'Pinterest', icon: '📌' },
    other: { label: '视频', icon: '🔗' },
  };

  const TRACKING_PARAMS = new Set([
    'fbclid', 'igsh', 'igshid', 'mibextid', 'si', 'pp', 'feature', 'rdid',
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
    'ref_src', 'ref_url', 'share_id',
  ]);

  function cleanSingleUrl(rawUrl) {
    let s = String(rawUrl || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    for (let hop = 0; hop < 2; hop++) {
      try {
        const u = new URL(s);
        if (!/^https?:$/.test(u.protocol)) break;
        const h = u.hostname.toLowerCase();
        if (/^(l|lm)\.facebook\.com$/i.test(h) && u.pathname === '/l.php' && u.searchParams.get('u')) {
          s = u.searchParams.get('u').trim();
          continue;
        }
        if (/(^|\.)youtube\.com$/i.test(h) && u.pathname === '/redirect' && u.searchParams.get('q')) {
          s = u.searchParams.get('q').trim();
          continue;
        }
        if (/(^|\.)youtube\.com$/i.test(h) && u.pathname === '/attribution_link' && u.searchParams.get('u')) {
          const inner = u.searchParams.get('u').trim();
          s = inner.startsWith('/') ? `https://www.youtube.com${inner}` : inner;
          continue;
        }
        if (/(^|\.)google\.[a-z.]+$/i.test(h) && u.pathname === '/url' && (u.searchParams.get('q') || u.searchParams.get('url'))) {
          s = (u.searchParams.get('q') || u.searchParams.get('url')).trim();
          continue;
        }
        if (/^(?:www\.)?(fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)$/i.test(h)) {
          u.hostname = 'x.com';
          s = u.href;
        }
        const cur = new URL(s);
        const isSocial = detectPlatform(cur.href) !== 'other';
        let changed = false;
        for (const k of [...cur.searchParams.keys()]) {
          const kl = k.toLowerCase();
          if (TRACKING_PARAMS.has(kl)) {
            if (kl === 'si' && !isSocial) continue;
            cur.searchParams.delete(k);
            changed = true;
          }
        }
        if (changed) s = cur.href;
        break;
      } catch {
        break;
      }
    }
    return s;
  }

  function extractUrls(text) {
    const raw = String(text || '');
    // 支持完整 https?:// 链接 + 无协议头主流视频短链/域名，且自动剥离中文分享文案与标点粘连
    const protoMatches = raw.match(/https?:\/\/[^\s"'<>，。！？、；：（）【】《》“”‘’\u4e00-\u9fff]+/gi) || [];
    const bareRe = /(?:^|[\s，。！？、；：（）【】《》“”‘’\u4e00-\u9fff])((?:www\.|m\.|vm\.|vt\.|v\.|web\.|mobile\.|music\.)?(?:youtube\.com|youtu\.be|facebook\.com|fb\.watch|fb\.com|instagram\.com|instagr\.am|tiktok\.com|douyin\.com|bilibili\.com|b23\.tv|x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|xiaohongshu\.com|xhslink\.com|threads\.net|threads\.com|vimeo\.com|reddit\.com|redd\.it|pinterest\.com|pin\.it|twitch\.tv)\/[^\s"'<>，。！？、；：（）【】《》“”‘’\u4e00-\u9fff]+)/gi;
    const bareMatches = [];
    let m;
    while ((m = bareRe.exec(raw)) !== null) {
      if (m[1]) bareMatches.push('https://' + m[1]);
    }
    const cleaned = [...protoMatches, ...bareMatches]
      .map(u => cleanSingleUrl(u.replace(/[),.;:!?\]}]+$/, '').trim()))
      .filter(u => isSafePublicHttpUrl(u));
    return [...new Set(cleaned)];
  }

  function canonicalVideoKey(url) {
    const clean = cleanSingleUrl(url);
    try {
      const u = new URL(clean);
      const h = u.hostname.toLowerCase();
      if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(h)) {
        const list = u.searchParams.get('list') || '';
        const isRealList = list && !/^(RD|LL|WL)/i.test(list);
        const vid = h === 'youtu.be'
          ? u.pathname.split('/')[1]
          : (u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1] || '');
        if (vid && /^[\w-]{11}$/.test(vid) && !isRealList) return `yt:${vid}`;
      }
      return `${u.origin}${u.pathname.replace(/\/+$/, '')}${u.search}`;
    } catch {
      return clean;
    }
  }

  function hasActiveUrlInQueue(url, { sectionStart = '', sectionEnd = '' } = {}) {
    const targetKey = canonicalVideoKey(url);
    if (!targetKey) return false;
    return state.queue.some(i =>
      canonicalVideoKey(i.url) === targetKey
      && String(i.sectionStart || '') === String(sectionStart || '')
      && String(i.sectionEnd || '') === String(sectionEnd || '')
      && (i.status === 'pending' || i.status === 'downloading' || i.status === 'merging' || i.status === 'retrying')
    );
  }

  function toast(message, type = 'info', duration = 3600) {
    const box = $('dl-toast-container');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `vkd-toast ${type}`;
    el.textContent = message;
    box.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.2s';
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  // ==================== 持久化 ====================
  function loadPrefs() {
    try {
      const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const key of Object.keys(state.prefs)) {
          if (Object.hasOwn(saved, key) && typeof saved[key] === typeof state.prefs[key]) {
            state.prefs[key] = saved[key];
          }
        }
      }
      // 升级到 v2.9 时为旧配置一次性开启默认满血 16 线程加速（之后用户可自由关闭并记住）
      if (!saved.v29SpeedMigrated) {
        state.prefs.useAria2 = true;
        if (!saved.threads || Number(saved.threads) < 16) state.prefs.threads = 16;
        if (!saved.maxParallel || Number(saved.maxParallel) < 3) state.prefs.maxParallel = 3;
        state.prefs.v29SpeedMigrated = true;
        savePrefs();
      }
    } catch { }
    try {
      const hist = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      if (Array.isArray(hist)) state.history = hist.slice(0, MAX_HISTORY);
    } catch { }
    // 恢复上次未完成的下载队列（重启断点续传）
    try {
      const savedQ = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      if (Array.isArray(savedQ)) {
        state.queue = savedQ.filter(i => i && i.url && i.status !== 'done').map(i => ({
          ...i,
          status: (i.status === 'downloading' || i.status === 'merging' || i.status === 'retrying') ? 'stopped' : (i.status || 'pending'),
          speed: '',
          speedBytes: 0,
          eta: '',
          message: (i.status === 'downloading' || i.status === 'merging' || i.status === 'retrying') ? '上次中断（点重试可断点续传）' : (i.message || '等待下载'),
        }));
      }
    } catch { }
    // 恢复上次未完成的压缩队列
    try {
      const savedC = JSON.parse(localStorage.getItem(CMP_QUEUE_KEY) || '[]');
      if (Array.isArray(savedC)) {
        state.compressQueue = savedC.filter(i => i && i.filepath && i.status !== 'done').map(i => ({
          ...i,
          status: (i.status === 'compressing' || i.status === 'analyzing') ? 'stopped' : (i.status || 'pending'),
          speed: '',
          eta: '',
          message: (i.status === 'compressing' || i.status === 'analyzing') ? '上次中断（可点重试）' : (i.message || '等待压缩'),
        }));
      }
    } catch { }
  }

  function saveQueues() {
    try {
      const dlKeep = state.queue.filter(i => i.status !== 'done').slice(0, 200).map(({ _retryTimer, _stopping, _autoRetried, ...rest }) => rest);
      localStorage.setItem(QUEUE_KEY, JSON.stringify(dlKeep));
      const cmpKeep = state.compressQueue.filter(i => i.status !== 'done').slice(0, 100).map(({ _stopping, previewing, previewResult, ...rest }) => rest);
      localStorage.setItem(CMP_QUEUE_KEY, JSON.stringify(cmpKeep));
    } catch { }
  }

  function savePrefs() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(state.prefs)); } catch { }
  }

  function saveHistory() {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(state.history.slice(0, MAX_HISTORY))); } catch { }
  }

  function applyUiMode(mode, { persist = false } = {}) {
    const next = mode === 'pro' ? 'pro' : 'simple';
    state.prefs.uiMode = next;
    const isPro = next === 'pro';
    document.body.classList.toggle('mode-simple', !isPro);
    const toggleBtn = $('dl-ui-mode-toggle');
    if (toggleBtn) {
      toggleBtn.innerHTML = isPro
        ? '<svg class="vkd-ic vkd-ic-sm"><use href="#ic-zap"/></svg><span>专业模式</span>'
        : '<svg class="vkd-ic vkd-ic-sm"><use href="#ic-sparkles"/></svg><span>简洁模式</span>';
      toggleBtn.classList.toggle('is-pro', isPro);
    }
    if (!isPro) {
      if (state.panel === 'tools') switchMainPanel('download');
      if (state.view === 'subs') switchView('queue');
      if (state.prefs.cmpMode !== 'compat' && state.prefs.cmpMode !== 'target_size') {
        state.prefs.cmpMode = 'compat';
        syncCompressControlsUI();
      }
    }
    if (persist) savePrefs();
    updateLiveIndicators();
  }

  function syncCompressControlsUI() {
    document.querySelectorAll('#cmp-mode-grid .vkd-mode-card').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cmode === state.prefs.cmpMode);
    });
    const isTarget = state.prefs.cmpMode === 'target_size';
    const isEditing = state.prefs.cmpMode === 'editing';
    $('cmp-quality-group').style.display = isTarget ? 'none' : 'flex';
    $('cmp-target-group').style.display = isTarget ? 'flex' : 'none';
    if ($('cmp-smart-vmaf-label')) $('cmp-smart-vmaf-label').style.display = isEditing ? 'none' : '';
    if ($('cmp-gpu-label')) $('cmp-gpu-label').style.display = isEditing ? 'none' : '';
    $('cmp-quality-tier').value = state.prefs.cmpQualityTier;
    $('cmp-smart-vmaf').checked = !!state.prefs.cmpSmartVmaf;
    $('cmp-target-mb').value = String(state.prefs.cmpTargetMb || 25);
    $('cmp-max-height').value = String(state.prefs.cmpMaxHeight || 0);
    $('cmp-use-gpu').checked = !!state.prefs.cmpUseGpu;
    $('cmp-output-dir').value = state.prefs.cmpOutputDir || '';
    $('cmp-btn-reset-dir').style.display = state.prefs.cmpOutputDir ? '' : 'none';
  }

  function syncPrefsToUI() {
    $('dl-quality').value = state.prefs.quality;
    $('dl-format').value = state.prefs.format;
    $('dl-audio-format').value = state.prefs.audioFormat;
    $('dl-audio-bitrate').value = state.prefs.audioBitrate;
    $('dl-subtitles').checked = !!state.prefs.subtitles;
    const subLangVal = state.prefs.subLang === 'auto' ? 'zh-Hans,en' : (state.prefs.subLang || 'zh-Hans,en');
    $('dl-sub-lang').value = subLangVal;
    $('dl-sub-lang').style.display = state.prefs.subtitles ? '' : 'none';
    if ($('dl-embed-subs')) $('dl-embed-subs').checked = !!state.prefs.embedSubs;
    if ($('dl-embed-subs-label')) $('dl-embed-subs-label').style.display = state.prefs.subtitles ? '' : 'none';
    if ($('dl-sub-only-lang')) $('dl-sub-only-lang').value = state.prefs.subOnlyLang || 'zh-Hans,en';
    if ($('dl-sub-only-format')) $('dl-sub-only-format').value = state.prefs.subOnlyFormat || 'srt_txt';
    $('dl-max-parallel').value = String(state.prefs.maxParallel);
    $('dl-threads').value = String(state.prefs.threads);
    $('dl-output-dir').value = state.prefs.outputDir || '';
    $('dl-auto-compress').checked = !!state.prefs.autoCompress;
    $('dl-use-aria2').checked = !!state.prefs.useAria2;
    $('dl-clip-watch').checked = !!state.prefs.clipWatch;
    if ($('dl-clip-mode')) {
      $('dl-clip-mode').value = state.prefs.clipMode || 'banner';
      $('dl-clip-mode').style.display = state.prefs.clipWatch ? '' : 'none';
    }
    if ($('set-clip-mode')) {
      $('set-clip-mode').value = state.prefs.clipWatch ? (state.prefs.clipMode || 'banner') : 'off';
    }
    $('set-naming').value = state.prefs.naming;
    if ($('set-audio-lang')) $('set-audio-lang').value = state.prefs.audioLang || 'original';
    if ($('set-codec-pref')) $('set-codec-pref').value = state.prefs.codecPref || 'h264';
    if ($('set-sponsorblock')) $('set-sponsorblock').value = state.prefs.sponsorBlock || '';
    if ($('set-auto-uploader-dir')) $('set-auto-uploader-dir').checked = !!state.prefs.autoUploaderDir;
    if ($('set-force-ipv4')) $('set-force-ipv4').checked = !!state.prefs.forceIpv4;
    if ($('set-custom-referer')) $('set-custom-referer').value = state.prefs.customReferer || '';
    $('set-auto-parse').checked = !!state.prefs.autoParse;
    $('set-auto-download').checked = !!state.prefs.autoDownload;
    $('set-use-archive').checked = !!state.prefs.useArchive;
    if ($('set-limit-rate')) $('set-limit-rate').value = state.prefs.limitRate || '';
    if ($('set-max-entries')) $('set-max-entries').value = String(state.prefs.maxEntries ?? 50);

    syncCompressControlsUI();
    applyUiMode(state.prefs.uiMode);
  }

  // ==================== 队列任务构造 ====================
  function createTaskFromEntry(entry, overrides = {}) {
    const url = entry.webpage_url || entry.url;
    const isSubOnly = overrides.subtitleOnly !== undefined ? !!overrides.subtitleOnly : (state.mode === 'subtitle');
    const isAudio = !isSubOnly && (overrides.audioOnly !== undefined ? !!overrides.audioOnly : (state.mode === 'audio'));
    const secOn = $('dl-section-toggle')?.checked;
    const sectionStart = overrides.sectionStart !== undefined ? overrides.sectionStart : (secOn ? ($('dl-sec-start')?.value.trim() || '') : '');
    const sectionEnd = overrides.sectionEnd !== undefined ? overrides.sectionEnd : (secOn ? ($('dl-sec-end')?.value.trim() || '') : '');
    const isLive = !!entry.is_live;
    return {
      id: uid(),
      url,
      title: overrides.title || entry.title || url,
      uploader: entry.uploader || '',
      duration: overrides.duration !== undefined ? overrides.duration : (entry.duration || 0),
      thumbnail: entry.thumbnail || '',
      platform: entry.platform || detectPlatform(url),
      availableHeights: Array.isArray(entry.available_heights) ? entry.available_heights : [],
      qualityOptions: Array.isArray(entry.quality_options) ? entry.quality_options : [],
      audioTracks: Array.isArray(entry.audio_tracks) ? entry.audio_tracks : [],
      chapters: Array.isArray(entry.chapters) ? entry.chapters : [],
      audioOnly: isAudio,
      subtitleOnly: isSubOnly,
      subOnlyFormat: overrides.subOnlyFormat || state.prefs.subOnlyFormat || 'srt_txt',
      quality: isAudio ? state.prefs.audioBitrate : state.prefs.quality,
      ext: isSubOnly ? 'srt' : (isAudio ? state.prefs.audioFormat : state.prefs.format),
      codecPref: state.prefs.codecPref || 'h264',
      audioLang: state.prefs.audioLang || 'original',
      audioFormatId: '',
      subtitles: !isAudio && !isSubOnly && !!state.prefs.subtitles,
      embedSubs: !isAudio && !isSubOnly && !!state.prefs.subtitles && !!state.prefs.embedSubs,
      subLang: isSubOnly ? (state.prefs.subOnlyLang || 'zh-Hans,en') : (state.prefs.subLang || 'zh-Hans,en'),
      subFolder: overrides.subFolder || '',
      splitChapters: !!overrides.splitChapters,
      sponsorBlock: state.prefs.sponsorBlock || '',
      isLive,
      liveFromStart: isLive,
      sectionStart,
      sectionEnd,
      customTitle: overrides.customTitle || '',
      status: 'pending', // pending | analyzing | downloading | merging | done | error | stopped
      percent: 0,
      speed: '',
      speedBytes: 0,
      eta: '',
      downloaded: '',
      total: '',
      message: isLive ? '直播流就绪（点开始录制）' : (isSubOnly ? '等待提取字幕' : '等待下载'),
      error: '',
      filepath: '',
      filesize: 0,
      createdAt: Date.now(),
    };
  }

  // ==================== 渲染队列与历史 ====================
  function updateLiveIndicators() {
    let activeCount = 0;
    let totalBytesPerSec = 0;
    let activePctSum = 0;
    for (const item of state.queue) {
      if (item.status === 'downloading' || item.status === 'merging') {
        activeCount++;
        totalBytesPerSec += item.speedBytes || 0;
        activePctSum += Math.max(0, Math.min(100, Number(item.percent) || 0));
      }
    }
    const retryingCount = state.queue.filter(i => i.status === 'retrying').length;
    const isBusy = activeCount > 0 || retryingCount > 0 || !!state.activeCompressJob || !!state.activeToolBusy;
    window._downloaderBusy = isBusy;
    if (isBusy !== state.lastBusySent) {
      state.lastBusySent = isBusy;
      window.electronAPI?.setDownloaderBusy?.(isBusy);
    }

    // 同步 Windows 任务栏图标原生绿色进度条
    let taskbarVal = -1;
    if (activeCount > 0) {
      const doneInQueue = state.queue.filter(i => i.status === 'done').length;
      const pendingInQueue = state.queue.filter(i => i.status === 'pending' || i.status === 'retrying').length;
      const denom = Math.max(1, doneInQueue + activeCount + pendingInQueue);
      taskbarVal = Math.max(0.02, Math.min(0.99, (doneInQueue + activePctSum / 100) / denom));
    } else if (state.activeCompressJob) {
      taskbarVal = Math.max(0.02, Math.min(0.99, (Number(state.activeCompressJob.percent) || 2) / 100));
    } else if (state.activeToolBusy) {
      taskbarVal = Math.max(0.02, Math.min(0.99, (Number(state.activeToolPercent) || 5) / 100));
    }
    const roundedTb = taskbarVal < 0 ? -1 : Math.round(taskbarVal * 100) / 100;
    if (roundedTb !== state.lastTaskbarSent) {
      state.lastTaskbarSent = roundedTb;
      window.electronAPI?.setTaskbarProgress?.(roundedTb, 'normal');
    }
    const speedPill = $('dl-live-speed-pill');
    if (activeCount > 0) {
      speedPill.style.display = 'inline-flex';
      const spd = totalBytesPerSec > 0 ? `${formatBytes(totalBytesPerSec)}/s · ` : '';
      $('dl-live-speed-text').textContent = `${spd}${activeCount} 个任务进行中`;
    } else {
      speedPill.style.display = 'none';
    }

    const pendingCount = state.queue.filter(i => i.status === 'pending').length;
    const failedCount = state.queue.filter(i => i.status === 'error' || i.status === 'stopped').length;
    const doneCount = state.queue.filter(i => i.status === 'done').length;

    $('dl-queue-badge').textContent = String(state.queue.length);
    $('dl-history-badge').textContent = String(state.history.length);

    const errorOnlyCount = state.queue.filter(i => i.status === 'error').length;
    $('dl-btn-stop-all').style.display = activeCount > 0 ? '' : 'none';
    $('dl-btn-retry-failed').style.display = failedCount > 0 ? '' : 'none';
    if ($('dl-btn-copy-failed')) $('dl-btn-copy-failed').style.display = errorOnlyCount > 0 ? '' : 'none';
    if ($('dl-btn-export-links')) $('dl-btn-export-links').style.display = state.queue.length > 0 ? '' : 'none';
    $('dl-btn-start-all').disabled = pendingCount === 0 && failedCount === 0;

    const isPro = state.prefs.uiMode === 'pro';
    $('dl-footer-summary').textContent = activeCount > 0
      ? (isPro
        ? `正在下载 ${activeCount} 个 · 等待 ${pendingCount} 个 · 已完成 ${doneCount} 个（并发 ${state.prefs.maxParallel} · ${state.prefs.threads} 线程）`
        : `正在下载 ${activeCount} 个 · 等待 ${pendingCount} 个 · 已完成 ${doneCount} 个`)
      : (isPro
        ? `就绪 · 队列 ${state.queue.length} 项 · 并发 ${state.prefs.maxParallel} 路 · 单视频 ${state.prefs.threads} 线程加速`
        : `就绪 · 队列 ${state.queue.length} 项 · 已启用高速多线程加速`);
  }

  function renderQualityBadgeOrSelect(item) {
    if (item.subtitleOnly) {
      const fmtMap = { srt_txt: 'SRT+TXT', srt: 'SRT', txt: 'TXT' };
      const fLabel = fmtMap[item.subOnlyFormat] || 'SRT+TXT';
      return `<span class="vkd-chip">📝 纯字幕 ${escapeHtml(fLabel)} (${escapeHtml(item.subLang || '中英')})</span>`;
    }
    if (item.status === 'pending' && !item.audioOnly) {
      const qOpts = Array.isArray(item.qualityOptions) ? item.qualityOptions : [];
      if (qOpts.length > 0) {
        const top = qOpts[0];
        const bestLabel = top?.bytes ? `最佳画质 · 约 ${formatBytes(top.bytes)}` : '最佳画质';
        const pairs = [['best', bestLabel]];
        for (const o of qOpts) {
          const hLabel = o.height >= 2160 ? '4K (2160p)' : o.height >= 1440 ? '2K (1440p)' : `${o.height}p`;
          const fpsTag = o.fps >= 48 ? ` ${o.fps}fps` : '';
          const sizeTag = o.bytes > 0 ? ` · 约 ${formatBytes(o.bytes)}` : '';
          pairs.push([o.value, `${hLabel}${fpsTag}${sizeTag}`]);
        }
        if (item.quality && item.quality !== 'best' && !pairs.some(([v]) => v === item.quality)) {
          pairs.push([item.quality, `${item.quality}（自动匹配最近画质）`]);
        }
        const opts = pairs
          .map(([v, label]) => `<option value="${escapeHtml(v)}" ${item.quality === v ? 'selected' : ''}>${escapeHtml(label)}</option>`)
          .join('');
        return `
          <select class="vkd-card-select" data-action="quality" data-id="${escapeHtml(item.id)}" title="单独修改此视频画质（含帧率与预估文件大小）">${opts}</select>
          <span class="vkd-chip">${escapeHtml(item.ext.toUpperCase())}</span>
        `;
      }
      const heights = item.availableHeights || [];
      const maxH = heights.length ? `最高 ${heights[0] >= 2160 ? '4K' : heights[0] >= 1440 ? '2K' : heights[0] + 'p'}` : '';
      const opts = [
        ['best', '最佳画质'],
        ['2160p', '4K (2160p)'],
        ['1440p', '2K (1440p)'],
        ['1080p', '1080p'],
        ['720p', '720p'],
        ['480p', '480p'],
      ].map(([v, label]) => `<option value="${v}" ${item.quality === v ? 'selected' : ''}>${label}</option>`).join('');
      return `
        <select class="vkd-card-select" data-action="quality" data-id="${escapeHtml(item.id)}" title="单独修改此视频画质">${opts}</select>
        <span class="vkd-chip">${escapeHtml(item.ext.toUpperCase())}</span>
        ${maxH ? `<span class="vkd-chip">${escapeHtml(maxH)}</span>` : ''}
      `;
    }
    const label = item.audioOnly ? `🎵 ${item.ext.toUpperCase()} ${item.quality}` : `🎬 ${item.quality === 'best' ? '最佳' : item.quality} ${item.ext.toUpperCase()}`;
    return `<span class="vkd-chip">${escapeHtml(label)}</span>`;
  }

  function renderAudioTrackAndExtras(item) {
    const parts = [];
    if (item.isLive) {
      parts.push('<span class="vkd-chip vkd-chip-live">🔴 直播中</span>');
      if (item.status === 'pending') {
        parts.push(`<label class="vkd-chip-check" title="勾选后从直播开播处回溯录制；不勾则从当前时刻开录"><input type="checkbox" data-action="live-from-start" data-id="${escapeHtml(item.id)}" ${item.liveFromStart ? 'checked' : ''}><span>⏪ 从头回录</span></label>`);
      }
    }
    if (!item.subtitleOnly && item.status === 'pending' && Array.isArray(item.audioTracks) && item.audioTracks.length > 1) {
      const opts = [
        `<option value="" ${!item.audioFormatId ? 'selected' : ''}>🎙️ 原声优先（防AI配音）</option>`,
        ...item.audioTracks.map(t => `<option value="${escapeHtml(t.format_id)}" ${item.audioFormatId === t.format_id ? 'selected' : ''}>🎙️ ${escapeHtml(t.label)}</option>`),
      ].join('');
      parts.push(`<select class="vkd-card-select" data-action="audio-track" data-id="${escapeHtml(item.id)}" title="此视频含多语种配音，可切换音轨">${opts}</select>`);
    }
    if (!item.subtitleOnly && item.status === 'pending' && Array.isArray(item.chapters) && item.chapters.length > 0) {
      parts.push(`<button type="button" class="vkd-chip-btn" data-action="chapters" data-id="${escapeHtml(item.id)}" title="点击勾选要下载的章节，或一键按章节拆成独立文件">📑 ${item.chapters.length} 章节</button>`);
    }
    if (item.splitChapters) parts.push('<span class="vkd-chip">📑 按章节拆分</span>');
    if (item.subFolder) parts.push(`<span class="vkd-chip" title="自动归类子文件夹">📁 ${escapeHtml(item.subFolder)}</span>`);
    if (item.subtitles && !item.subtitleOnly) {
      parts.push(item.embedSubs ? '<span class="vkd-chip">含内封软字幕</span>' : '<span class="vkd-chip">含字幕</span>');
    }
    if (item.sponsorBlock && item.platform === 'youtube' && !item.subtitleOnly) {
      parts.push('<span class="vkd-chip">🚫 去赞助</span>');
    }
    if (item.sectionStart || item.sectionEnd) {
      parts.push(`<span class="vkd-chip">✂️ ${escapeHtml(item.sectionStart || '0:00')}~${escapeHtml(item.sectionEnd || '结尾')}</span>`);
    }
    return parts.join('');
  }

  function renderCardStatusHtml(item) {
    if (item.status === 'done') {
      const sizeStr = item.filesize ? ` · ${formatBytes(item.filesize)}` : '';
      const warnStr = item.subtitleWarning ? `（${item.subtitleWarning}）` : '';
      return `<div class="vkd-card-status ok">✅ 已完成${escapeHtml(sizeStr)}${escapeHtml(warnStr)}</div>`;
    }
    if (item.status === 'error') {
      const errText = item.error || '下载失败';
      const needCookie = /登录|Cookie|Sign in|401/i.test(errText);
      const needProxy = /代理|VPN|连不上|超时/i.test(errText);
      const needEngine = /403|更新引擎|nsig|签名|Unable to extract/i.test(errText);
      const canOneClickSite = ['youtube', 'facebook', 'instagram'].includes(item.platform);
      const safeId = escapeHtml(item.id);
      const fixBtn = needCookie
        ? (canOneClickSite
          ? `<button class="vkd-inline-fix-btn" data-action="quick-login" data-site="${escapeHtml(item.platform)}" data-id="${safeId}">🔑 一键登录 ${escapeHtml(PLATFORM_META[item.platform]?.label || '')}</button>`
          : `<button class="vkd-inline-fix-btn" data-action="open-cookie">🔑 去登录账号</button>`)
        : needEngine
          ? `<button class="vkd-inline-fix-btn" data-action="quick-update-engine" data-id="${safeId}">🔄 一键更新引擎</button>`
          : needProxy
            ? `<button class="vkd-inline-fix-btn" data-action="open-proxy">🌐 检查代理</button>`
            : '';
      return `<div class="vkd-card-status err" title="${escapeHtml(errText)}">❌ ${escapeHtml(errText)} ${fixBtn}</div>`;
    }
    if (item.status === 'retrying') {
      return `<div class="vkd-card-status warn">🔄 ${escapeHtml(item.message || '检测到网络抖动，3 秒后自动重试…')}</div>`;
    }
    if (item.status === 'stopped') {
      return `<div class="vkd-card-status warn">⏹ 已停止（点击重试可断点续传）</div>`;
    }
    if (item.status === 'merging') {
      return `<div class="vkd-card-status warn">⚡ ${escapeHtml(item.message || '正在合并高清音视频…')}</div>`;
    }
    if (item.status === 'downloading') {
      const parts = [];
      if (typeof item.percent === 'number' && item.percent > 0) parts.push(`${item.percent.toFixed(1)}%`);
      if (item.speed) parts.push(item.speed);
      if (item.connections >= 4) parts.push(`${item.connections}线程`);
      else if (item.platform === 'youtube' && item.speed) parts.push('高速直连');
      if (item.downloaded && item.total) parts.push(`${item.downloaded} / ${item.total}`);
      else if (item.total) parts.push(item.total);
      if (item.eta) parts.push(`剩余 ${item.eta}`);
      return `<div class="vkd-card-status">⬇️ ${escapeHtml(parts.length ? parts.join(' · ') : (item.message || '正在下载…'))}</div>`;
    }
    return `<div class="vkd-card-status">${escapeHtml(item.message || '等待下载')}</div>`;
  }

  function renderCardActionsHtml(item) {
    const safeId = escapeHtml(item.id);
    if (item.status === 'downloading' || item.status === 'merging' || item.status === 'retrying') {
      return `<button class="vkd-btn vkd-btn-danger vkd-btn-sm" data-action="stop" data-id="${safeId}">${item.isLive ? '⏹ 停止并保存' : '⏹ 停止'}</button>`;
    }
    if (item.status === 'done') {
      const isVideoFile = !!item.filepath && !item.audioOnly && !item.subtitleOnly;
      return `
        ${isVideoFile ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="compress" data-id="${safeId}" title="送入智能压缩瘦身">🗜️ 压缩</button>` : ''}
        ${isVideoFile ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="trim" data-id="${safeId}" data-pro-only="1" title="直接载入实用工具箱可视化秒切片段">✂️ 裁剪</button>` : ''}
        ${!item.subtitleOnly ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="thumb" data-id="${safeId}" title="单独保存高清封面图 JPG">🖼️ 封面</button>` : ''}
        ${item.filepath ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="play" data-id="${safeId}" title="用系统默认程序打开">${item.subtitleOnly ? '📄 打开' : '▶ 播放'}</button>` : ''}
        <button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="reveal" data-id="${safeId}" title="在文件夹中定位文件">📂 定位</button>
        <button class="vkd-icon-btn" data-action="copy-url" data-id="${safeId}" title="复制原视频链接">🔗</button>
        <button class="vkd-icon-btn" data-action="remove" data-id="${safeId}" title="移出列表">✕</button>
      `;
    }
    if (item.status === 'error' || item.status === 'stopped') {
      const canPreview = !!item.url && !item.subtitleOnly;
      return `
        ${canPreview ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="stream-play" data-id="${safeId}" title="在内置「在线播放」中直接播放预览">▶ 播放</button>` : ''}
        <button class="vkd-btn vkd-btn-primary vkd-btn-sm" data-action="retry" data-id="${safeId}">🔄 重试</button>
        <button class="vkd-icon-btn" data-action="copy-url" data-id="${safeId}" title="复制原视频链接">🔗</button>
        <button class="vkd-icon-btn" data-action="remove" data-id="${safeId}" title="移除">✕</button>
      `;
    }
    const pendingIdx = state.queue.indexOf(item);
    const canPreview = !!item.url && !item.subtitleOnly;
    return `
      ${pendingIdx > 0 ? `<button class="vkd-icon-btn" data-action="move-top" data-id="${safeId}" title="置顶优先下载（插队到最前）">⏫</button>` : ''}
      ${canPreview ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-action="stream-play" data-id="${safeId}" title="无需先下载，直接在内置「在线播放」中观看">▶ 试播</button>` : ''}
      <button class="vkd-btn vkd-btn-primary vkd-btn-sm" data-action="start" data-id="${safeId}">▶ 开始</button>
      <button class="vkd-icon-btn" data-action="copy-url" data-id="${safeId}" title="复制原视频链接">🔗</button>
      <button class="vkd-icon-btn" data-action="remove" data-id="${safeId}" title="移除">✕</button>
    `;
  }

  function renderQueue() {
    const list = $('dl-queue-list');
    const empty = $('dl-queue-empty');
    if (!state.queue.length) {
      list.innerHTML = '';
      empty.style.display = 'flex';
      updateLiveIndicators();
      return;
    }
    empty.style.display = 'none';
    list.innerHTML = state.queue.map(item => {
      const pm = Object.hasOwn(PLATFORM_META, item.platform) ? PLATFORM_META[item.platform] : PLATFORM_META.other;
      const dur = formatDuration(item.duration);
      const cls = item.status === 'downloading' || item.status === 'merging' ? 'is-downloading'
        : item.status === 'done' ? 'is-done'
          : item.status === 'error' ? 'is-error' : '';
      const fillCls = item.status === 'done' ? 'done'
        : item.status === 'error' ? 'error'
          : item.status === 'merging' ? 'merging'
            : (item.status === 'downloading' && !item.percent) ? 'indeterminate' : '';
      const pct = item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0));
      const safeThumb = sanitizeThumbUrl(item.thumbnail);
      const thumbHtml = safeThumb
        ? `<img src="${escapeHtml(safeThumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
        : `<span class="vkd-thumb-fallback">${pm.icon}</span>`;

      return `
        <div class="vkd-card ${cls}" data-card-id="${escapeHtml(item.id)}">
          <div class="vkd-thumb-wrap">
            ${thumbHtml}
            <span class="vkd-platform-tag vkd-platform-${escapeHtml(item.platform)}">${escapeHtml(pm.label)}</span>
            ${dur ? `<span class="vkd-duration-tag">${escapeHtml(dur)}</span>` : ''}
          </div>
          <div class="vkd-card-body">
            <div class="vkd-card-title-row">
              <div class="vkd-card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
            </div>
            <div class="vkd-card-meta">
              ${renderQualityBadgeOrSelect(item)}
              ${item.uploader ? `<span>${escapeHtml(item.uploader)}</span>` : ''}
              ${renderAudioTrackAndExtras(item)}
            </div>
            <div class="vkd-progress-track">
              <div class="vkd-progress-fill ${fillCls}" style="width:${pct}%"></div>
            </div>
            ${renderCardStatusHtml(item)}
          </div>
          <div class="vkd-card-actions">
            ${renderCardActionsHtml(item)}
          </div>
        </div>
      `;
    }).join('');
    saveQueues();
    updateLiveIndicators();
  }

  function updateSingleCardLive(item) {
    const card = document.querySelector(`[data-card-id="${CSS.escape(String(item.id || ''))}"]`);
    if (!card) return;
    const fill = card.querySelector('.vkd-progress-fill');
    const statusEl = card.querySelector('.vkd-card-status');
    if (fill) {
      const pct = item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0));
      fill.style.width = `${pct}%`;
      fill.className = 'vkd-progress-fill ' + (
        item.status === 'done' ? 'done'
          : item.status === 'error' ? 'error'
            : item.status === 'merging' ? 'merging'
              : (item.status === 'downloading' && !item.percent) ? 'indeterminate' : ''
      );
    }
    if (statusEl) {
      const tmp = document.createElement('div');
      tmp.innerHTML = renderCardStatusHtml(item);
      if (tmp.firstElementChild) statusEl.replaceWith(tmp.firstElementChild);
    }
    updateLiveIndicators();
  }

  function renderHistory() {
    const list = $('dl-history-list');
    const empty = $('dl-history-empty');
    if (!state.history.length) {
      list.innerHTML = '';
      empty.style.display = 'flex';
      updateLiveIndicators();
      return;
    }
    const q = ($('dl-history-search')?.value || '').trim().toLowerCase();
    const filtered = q
      ? state.history.filter(item => {
          const pm = Object.hasOwn(PLATFORM_META, item.platform) ? PLATFORM_META[item.platform] : PLATFORM_META.other;
          const hay = `${item.title || ''} ${item.uploader || ''} ${pm.label} ${item.platform || ''} ${item.filepath || ''}`.toLowerCase();
          return hay.includes(q);
        })
      : state.history;
    const missingCount = state.history.filter(h => h.filepath && window.electronAPI?.fsExists && !window.electronAPI.fsExists(h.filepath)).length;
    const cleanBtn = $('dl-btn-clean-missing');
    if (cleanBtn) {
      cleanBtn.style.display = missingCount > 0 ? '' : 'none';
      cleanBtn.textContent = `🧹 清理失效记录 (${missingCount})`;
    }
    if (!filtered.length) {
      list.innerHTML = `<div class="vkd-empty" style="min-height:180px;"><div class="vkd-empty-icon">🔍</div><div class="vkd-empty-title">没有找到匹配“${escapeHtml(q)}”的下载记录</div><div class="vkd-empty-desc">试试清空搜索关键词或换一个标题/平台词。</div></div>`;
      empty.style.display = 'none';
      updateLiveIndicators();
      return;
    }
    empty.style.display = 'none';
    list.innerHTML = filtered.map(item => {
      const pm = Object.hasOwn(PLATFORM_META, item.platform) ? PLATFORM_META[item.platform] : PLATFORM_META.other;
      const dur = formatDuration(item.duration);
      const time = new Date(item.completedAt || item.createdAt || Date.now()).toLocaleString('zh-CN', { hour12: false });
      const sizeStr = item.filesize ? formatBytes(item.filesize) : '';
      const isMissing = !!(item.filepath && window.electronAPI?.fsExists && !window.electronAPI.fsExists(item.filepath));
      const safeThumb = sanitizeThumbUrl(item.thumbnail);
      const safeId = escapeHtml(item.id);
      const thumbHtml = safeThumb
        ? `<img src="${escapeHtml(safeThumb)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
        : `<span class="vkd-thumb-fallback">${pm.icon}</span>`;
      return `
        <div class="vkd-card ${isMissing ? '' : 'is-done'}" data-history-id="${safeId}" style="${isMissing ? 'opacity:0.74;' : ''}">
          <div class="vkd-thumb-wrap">
            ${thumbHtml}
            <span class="vkd-platform-tag vkd-platform-${escapeHtml(item.platform)}">${escapeHtml(pm.label)}</span>
            ${dur ? `<span class="vkd-duration-tag">${escapeHtml(dur)}</span>` : ''}
          </div>
          <div class="vkd-card-body">
            <div class="vkd-card-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
            <div class="vkd-card-meta">
              <span class="vkd-chip">${escapeHtml(item.audioOnly ? `🎵 ${item.ext.toUpperCase()}` : `🎬 ${item.quality} ${item.ext.toUpperCase()}`)}</span>
              ${sizeStr ? `<span class="vkd-chip">${escapeHtml(sizeStr)}</span>` : ''}
              ${isMissing ? '<span class="vkd-chip" style="color:#fcd34d;">⚠️ 文件已移走</span>' : ''}
              <span>完成于 ${escapeHtml(time)}</span>
            </div>
            <div class="vkd-card-status ${isMissing ? 'warn' : 'ok'}">${escapeHtml(isMissing ? '原文件已被移动或删除（可点右侧 🔄 重新下载）' : (item.filepath || item.outputDir || '已完成'))}</div>
          </div>
          <div class="vkd-card-actions">
            ${!isMissing && item.filepath && !item.audioOnly ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-haction="compress" data-id="${safeId}" title="送入智能压缩">🗜️ 压缩</button>` : ''}
            ${!isMissing && item.filepath && !item.audioOnly ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-haction="trim" data-id="${safeId}" data-pro-only="1" title="载入实用工具箱可视化秒切">✂️ 裁剪</button>` : ''}
            ${!isMissing && item.filepath ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-haction="play" data-id="${safeId}">▶ 播放</button>` : ''}
            ${!isMissing ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-haction="reveal" data-id="${safeId}">📂 定位</button>` : ''}
            <button class="vkd-icon-btn" data-haction="copy-url" data-id="${safeId}" title="复制原视频链接">🔗</button>
            <button class="vkd-icon-btn" data-haction="redownload" data-id="${safeId}" title="重新加入队列">🔄</button>
            <button class="vkd-icon-btn" data-haction="remove" data-id="${safeId}" title="删除记录">✕</button>
          </div>
        </div>
      `;
    }).join('');
    saveQueues();
    updateLiveIndicators();
  }

  // ==================== 链接解析与并发调度 ====================
  async function handleAnalyzeOrInstant(instant = false, opts = {}) {
    const input = $('dl-url-input');
    const urls = extractUrls(input.value);
    if (!urls.length) {
      toast('请先粘贴有效的视频链接（以 http:// 或 https:// 开头）', 'warning');
      input.focus();
      return;
    }

    if (instant || urls.length > 1) {
      // 多链接或极速直下：直接入队并开始，避免批量逐条等解析拖慢体验（自动跳过已在队列中的重复链接）
      let added = 0;
      let skippedDup = 0;
      for (const url of urls) {
        if (hasActiveUrlInQueue(url)) {
          skippedDup++;
          continue;
        }
        const task = createTaskFromEntry({ url, title: url });
        state.queue.unshift(task);
        added++;
      }
      input.value = '';
      autoResizeInput();
      switchView('queue');
      renderQueue();
      if (added > 0) {
        toast(skippedDup > 0 ? `已添加 ${added} 个链接（自动跳过 ${skippedDup} 个重复链接）` : `已添加 ${added} 个链接到下载队列`, 'success');
        if (instant || state.prefs.autoDownload) pumpQueue();
      } else {
        toast('所粘贴的链接已在下载队列中，无需重复添加', 'info');
      }
      return;
    }

    // 单链接深度解析（含封面、标题、时长、可选分辨率、或完整播放列表展开）
    const url = urls[0];
    if (hasActiveUrlInQueue(url)) {
      input.value = '';
      autoResizeInput();
      switchView('queue');
      toast('该链接已在下载队列中，无需重复添加', 'info');
      return;
    }
    const btnAnalyze = $('dl-btn-analyze');
    const btnInstant = $('dl-btn-instant');
    btnAnalyze.disabled = btnInstant.disabled = true;
    btnAnalyze.textContent = '解析中…';
    try {
      const data = await api('video/analyze', {
        url,
        max_entries: Number(state.prefs.maxEntries ?? 50),
        single_only: !!opts.singleOnly,
        force_ipv4: !!state.prefs.forceIpv4,
        referer: state.prefs.customReferer || '',
      });
      const entries = Array.isArray(data.entries) && data.entries.length ? data.entries : [data];
      input.value = '';
      autoResizeInput();
      if (entries.length > 1 && typeof window._vkdOpenPlaylistModal === 'function') {
        window._vkdOpenPlaylistModal(data.title || '播放列表', entries, {
          truncated: !!data.truncated,
          maxEntries: data.max_entries,
          singleVideoUrl: data.single_video_url || '',
          sourceUrl: data.source_url || url,
          uploader: data.uploader || '',
        });
        return;
      }
      let added = 0;
      for (let i = entries.length - 1; i >= 0; i--) {
        const entryUrl = entries[i].webpage_url || entries[i].url;
        if (hasActiveUrlInQueue(entryUrl)) continue;
        state.queue.unshift(createTaskFromEntry(entries[i]));
        added++;
      }
      switchView('queue');
      renderQueue();
      if (added === 0) {
        toast('该视频已在下载队列中，无需重复添加', 'info');
      } else {
        toast(entries.length > 1 ? `已解析播放列表，共 ${added} 个视频` : `解析成功：${entries[0].title || '视频'}`, 'success');
        if (state.prefs.autoDownload && entries.length === 1) {
          pumpQueue();
        }
      }
    } catch (err) {
      toast(`解析失败：${err.message}`, 'error', 6500);
    } finally {
      btnAnalyze.disabled = btnInstant.disabled = false;
      btnAnalyze.innerHTML = '<svg class="vkd-ic vkd-ic-sm"><use href="#ic-search"/></svg><span>解析</span>';
    }
  }

  function pumpQueue() {
    const maxP = Math.max(1, Math.min(8, Number(state.prefs.maxParallel) || 3));
    while (state.activeJobs.size < maxP) {
      const next = state.queue.find(item => item.status === 'pending');
      if (!next) break;
      startTask(next);
    }
  }

  function isTransientRetryableError(errText) {
    const t = String(errText || '');
    if (/已停止下载|登录|Cookie|401|私密|会员|年龄|删除|下架|版权|直播\/首播|磁盘空间不足|地区版权/i.test(t)) return false;
    return /429|403|超时|timed? ?out|reset|aborted|chunk|断|502|503|504|连不上|临时限流|TransportError|incomplete/i.test(t);
  }

  async function startTask(item) {
    if (!item || state.activeJobs.has(item.id)) return;
    if (item._retryTimer) { clearTimeout(item._retryTimer); item._retryTimer = null; }
    item.status = 'downloading';
    item.percent = 0;
    item.speed = '';
    item.speedBytes = 0;
    item.eta = '';
    item.error = '';
    item.message = '正在连接媒体服务器…';
    state.activeJobs.set(item.id, item);
    renderQueue();

    let scheduledAutoRetry = false;
    try {
      const res = await api('video/download-task', {
        url: item.url,
        job_id: item.id,
        output_dir: state.prefs.outputDir || '',
        audio_only: item.audioOnly,
        subtitle_only: !!item.subtitleOnly,
        sub_only_format: item.subOnlyFormat || state.prefs.subOnlyFormat || 'srt_txt',
        ext: item.ext,
        quality: item.quality,
        codec_pref: item.codecPref || state.prefs.codecPref || 'h264',
        audio_lang: item.audioLang || state.prefs.audioLang || 'original',
        audio_format_id: item.audioFormatId || '',
        audio_bitrate: item.audioOnly ? item.quality : state.prefs.audioBitrate,
        subtitles: item.subtitles,
        embed_subs: !!item.embedSubs,
        sub_lang: item.subLang,
        concurrency: state.prefs.threads,
        naming: state.prefs.naming,
        sub_folder: item.subFolder || '',
        auto_uploader_dir: !item.subFolder && !!state.prefs.autoUploaderDir,
        section_start: item.sectionStart || '',
        section_end: item.sectionEnd || '',
        custom_title: item.customTitle || '',
        split_chapters: !!item.splitChapters,
        sponsor_block: item.sponsorBlock !== undefined ? item.sponsorBlock : (state.prefs.sponsorBlock || ''),
        live_from_start: !!item.liveFromStart,
        is_live: !!item.isLive,
        force_ipv4: !!state.prefs.forceIpv4,
        referer: state.prefs.customReferer || '',
        use_archive: !!state.prefs.useArchive,
        use_aria2: !!state.prefs.useAria2,
        limit_rate: state.prefs.limitRate || '',
      });
      item.status = 'done';
      item.percent = 100;
      item.speed = '';
      item.speedBytes = 0;
      item.filepath = res.filepath || item.filepath || '';
      item.filesize = res.filesize || item.filesize || 0;
      if (res.duration > 0 && !(item.duration > 0)) item.duration = res.duration;
      item.outputDir = res.output_path || state.prefs.outputDir || '';
      item.completedAt = Date.now();
      item.subtitleWarning = res.subtitle_warning || '';
      item.message = res.message || res.subtitle_warning || (res.already ? '文件已存在（已定位）' : '下载完成');
      if (res.stopped_and_saved) toast(`✅ ${res.message}`, 'success', 4500);
      if (res.subtitle_warning) toast(res.subtitle_warning, 'warning', 5500);

      // 若之前是极速直下没有标题，用文件名补全标题
      if (item.title === item.url && item.filepath) {
        const base = item.filepath.split(/[\\/]/).pop() || item.title;
        item.title = base.replace(/\.[^.]+$/, '');
      }

      // 写入历史记录
      state.history = [{ ...item }, ...state.history.filter(h => h.id !== item.id)].slice(0, MAX_HISTORY);
      saveHistory();
      renderHistory();

      // 若开启了「下完自动压缩」且为视频文件，自动送入智能压缩队列并启动
      if (state.prefs.autoCompress && !item.audioOnly && !item.subtitleOnly && item.filepath) {
        enqueueCompressFiles([item.filepath], { autoStart: true, silent: true });
        toast(`已自动将「${item.title}」送入智能压缩队列`, 'info', 4000);
      }
    } catch (err) {
      const msg = String(err.message || err);
      if (/已停止下载/.test(msg) || item._stopping) {
        item.status = 'stopped';
        item.message = '已停止';
      } else if (!item._autoRetried && isTransientRetryableError(msg)) {
        item._autoRetried = true;
        scheduledAutoRetry = true;
        item.status = 'retrying';
        item.message = '检测到网络抖动，3 秒后自动重试…';
        item._retryTimer = setTimeout(() => {
          item._retryTimer = null;
          if (!item._stopping && item.status === 'retrying') {
            item.status = 'pending';
            pumpQueue();
          }
        }, 3000);
      } else {
        item.status = 'error';
        item.error = msg;
      }
      item.speed = '';
      item.speedBytes = 0;
    } finally {
      item._stopping = false;
      state.activeJobs.delete(item.id);
      renderQueue();
      pumpQueue();
      // 当整批下载全部结束且存在已完成项时，弹出 Windows 原生完成通知
      if (!scheduledAutoRetry && state.activeJobs.size === 0 && !state.queue.some(q => q.status === 'pending' || q.status === 'retrying')) {
        const doneN = state.queue.filter(q => q.status === 'done').length;
        const failN = state.queue.filter(q => q.status === 'error').length;
        if (doneN > 0) {
          window.electronAPI?.notifyDownloadDone?.({
            title: '视频工具箱 · 下载完成',
            body: failN > 0 ? `成功 ${doneN} 个，失败 ${failN} 个（点击打开目录）` : `全部 ${doneN} 个视频已下载完成（点击打开目录）`,
            folderPath: state.prefs.outputDir || '',
          });
        }
        if (state.prefs.useArchive) loadEngineInfo();
        refreshDiskSpaceBadges();
      }
    }
  }

  async function stopTask(item) {
    if (!item) return;
    item._stopping = true;
    if (item._retryTimer) {
      clearTimeout(item._retryTimer);
      item._retryTimer = null;
      item.status = 'stopped';
      item.message = '已停止';
      renderQueue();
      return;
    }
    item.message = '正在停止…';
    updateSingleCardLive(item);
    try {
      await api('video/cancel-download', { job_id: item.id });
    } catch { }
  }

  async function stopAllTasks() {
    for (const item of state.queue) {
      if (item._retryTimer) { clearTimeout(item._retryTimer); item._retryTimer = null; }
      if (item.status === 'pending' || item.status === 'retrying') {
        item.status = 'stopped';
        item.message = '已停止';
      }
    }
    const jobs = [...state.activeJobs.values()];
    await Promise.all(jobs.map(item => stopTask(item)));
    renderQueue();
  }

  function handleProgressEvent(data) {
    if (!data || !data.jobId) return;
    const item = state.activeJobs.get(data.jobId);
    if (!item || item._stopping) return;
    if (data.stage === 'meta') {
      let changed = false;
      if (data.title && (item.title === item.url || !item.title)) { item.title = data.title; changed = true; }
      if (data.duration > 0 && !item.duration) { item.duration = data.duration; changed = true; }
      if (data.uploader && !item.uploader) { item.uploader = data.uploader; changed = true; }
      if (data.thumbnail && !item.thumbnail) { item.thumbnail = data.thumbnail; changed = true; }
      if (changed) renderQueue();
      return;
    }
    if (data.stage === 'downloading') {
      item.status = 'downloading';
      if (typeof data.percent === 'number') item.percent = data.percent;
      if (data.speed !== undefined) {
        item.speed = data.speed;
        item.speedBytes = parseSpeedToBytes(data.speed);
      }
      if (data.eta !== undefined) item.eta = data.eta;
      if (data.downloaded !== undefined) item.downloaded = data.downloaded;
      if (data.total !== undefined) item.total = data.total;
      if (data.connections !== undefined) item.connections = data.connections;
    } else if (data.stage === 'merging' || data.stage === 'converting' || data.stage === 'postprocessing') {
      item.status = 'merging';
      item.percent = data.percent || 98;
      item.speed = '';
      item.speedBytes = 0;
      item.message = data.message || '正在合并高清音视频…';
      if (data.filepath) item.filepath = data.filepath;
    } else if (data.stage === 'starting') {
      item.message = data.message || '正在连接…';
    } else if (data.stage === 'already') {
      item.percent = 100;
      if (data.filepath) item.filepath = data.filepath;
    }
    updateSingleCardLive(item);
  }

  // ==================== 网络、Cookie 与引擎设置 ====================
  function renderNetStatus(data) {
    state.net = data;
    const dot = $('dl-proxy-dot');
    const pillText = $('dl-proxy-pill-text');
    const safeEffProxy = maskProxyDisplay(data.effective_proxy || '');
    if (safeEffProxy) {
      dot.className = 'vkd-dot online';
      pillText.textContent = `代理 ${safeEffProxy.replace(/^https?:\/\/|^socks[45]h?:\/\//i, '')}`;
    } else if (data.proxy === 'none') {
      dot.className = 'vkd-dot';
      pillText.textContent = '直连模式';
    } else {
      dot.className = 'vkd-dot warn';
      pillText.textContent = '直连（未检测到代理）';
    }

    const modeEl = $('set-proxy-mode');
    const customRow = $('set-proxy-custom-row');
    const customEl = $('set-proxy-custom');
    const p = data.proxy || 'auto';
    modeEl.value = (p === 'auto' || p === 'none') ? p : 'custom';
    if (modeEl.value === 'custom') customEl.value = p;
    customRow.style.display = modeEl.value === 'custom' ? 'flex' : 'none';

    const browserEl = $('set-cookies-browser');
    const fileRow = $('set-cookies-file-row');
    const fileEl = $('set-cookies-file');
    browserEl.value = data.cookies_file ? 'file' : (data.cookies_browser || '');
    fileEl.value = data.cookies_file || '';
    fileRow.style.display = browserEl.value === 'file' ? 'flex' : 'none';

    const lines = [];
    lines.push(safeEffProxy
      ? `✅ 当前走代理：${safeEffProxy}`
      : '🌐 当前直连模式（不使用 VPN/代理；若所在网络无法访问海外网站，可在此切换自动检测或填写代理）');
    if (data.effective_cookies) lines.push(`备用登录源：${data.effective_cookies}`);
    $('set-net-status').textContent = lines.join(' · ');

    renderSiteCookies(data.site_login || {});
  }

  function renderSiteCookies(st) {
    const sites = [
      ['youtube', 'YouTube'],
      ['facebook', 'Facebook'],
      ['instagram', 'Instagram'],
    ];
    const activeNames = [];
    for (const [k, label] of sites) {
      const el = $(`site-st-${k}`);
      const loginBtn = $(`btn-login-${k}`);
      const logoutBtn = $(`btn-logout-${k}`);
      if (!el) continue;
      if (st[k]) {
        el.textContent = '✅ 已登录';
        el.className = 'vkd-site-state ok';
        if (loginBtn) {
          loginBtn.textContent = '重登';
          loginBtn.className = 'vkd-btn vkd-btn-xs';
          loginBtn.style.width = 'auto';
        }
        if (logoutBtn) logoutBtn.style.display = '';
        activeNames.push(label);
      } else {
        el.textContent = '未登录';
        el.className = 'vkd-site-state';
        if (loginBtn) {
          loginBtn.textContent = '🔑 一键登录';
          loginBtn.className = 'vkd-btn vkd-btn-primary vkd-btn-xs';
          loginBtn.style.width = '100%';
        }
        if (logoutBtn) logoutBtn.style.display = 'none';
      }
    }
    $('dl-cookie-pill-text').textContent = activeNames.length
      ? `已登录：${activeNames.join(' / ')}`
      : '账号：公开模式';
  }

  async function runOneClickSiteLogin(siteKey, retryItemId = '') {
    const label = PLATFORM_META[siteKey]?.label || siteKey;
    const isYt = siteKey === 'youtube';
    const btn = $(`btn-login-${siteKey}`);
    const origText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = '等待登录…';
    }
    const finishBtn = $('set-login-finish');
    const topFinishBtn = $('dl-login-finish-top');
    const cancelBtn = $('set-login-cancel');
    const activeTip = $('set-login-active-tip');
    const topBanner = $('dl-login-active-banner');
    const topText = $('dl-login-active-text');
    if (finishBtn) { finishBtn.style.display = ''; finishBtn.disabled = false; finishBtn.textContent = '✅ 我已登录完成，立即保存'; }
    if (topFinishBtn) { topFinishBtn.disabled = false; topFinishBtn.textContent = '✅ 我已登录完成，立即保存'; }
    if (cancelBtn) cancelBtn.style.display = '';
    if (activeTip) activeTip.style.display = isYt ? '' : 'none';
    if (topText) {
      topText.textContent = isYt
        ? '🔑 已打开纯净正版浏览器登录 YouTube：请在弹出的浏览器里登录到 YouTube 首页后，点右侧「✅ 我已登录完成，立即保存」或直接关闭该浏览器窗口'
        : `🔑 正在本机浏览器中登录 ${label}：登录成功后会自动保存，也可点右侧「✅ 我已登录完成，立即保存」`;
    }
    if (topBanner) topBanner.style.display = 'flex';
    toast(
      isYt
        ? '🌐 已打开纯净正版浏览器登录 YouTube（无调试参数防 Google 拦截）：登完进到首页后点「✅ 我已登录完成，立即保存」或直接关掉那个浏览器窗口即可'
        : `正在调用本机浏览器打开 ${label} 登录页：登录成功后会自动保存并关闭窗口`,
      'info',
      8000
    );
    try {
      const res = await api('video/site-login', { site: siteKey });
      renderSiteCookies(res);
      await loadNetSettings(false);
      if (res.cancelled) {
        toast(`已取消 ${label} 登录`, 'info');
        return false;
      }
      if (res.logged_in) {
        const via = res.browser ? `（通过 ${res.browser}）` : '';
        if (retryItemId) {
          const item = state.queue.find(x => x.id === retryItemId);
          if (item && (item.status === 'error' || item.status === 'stopped')) {
            toast(`✅ ${label} 登录成功${via}，正在自动重试下载！`, 'success', 4500);
            item.status = 'pending';
            item.error = '';
            startTask(item);
            return true;
          }
        }
        toast(`✅ ${label} 已登录并加密保存${via}，现在可直接下载或播放`, 'success', 4500);
        return true;
      }
      toast(`未检测到 ${label} 登录态：请确认在弹出的浏览器里已登录成功并看到 ${label} 首页后再点保存或关窗`, 'warning', 7500);
      return false;
    } catch (err) {
      toast(`${label} 登录失败：${err.message}`, 'error', 6500);
      return false;
    } finally {
      if (finishBtn) finishBtn.style.display = 'none';
      if (cancelBtn) cancelBtn.style.display = 'none';
      if (activeTip) activeTip.style.display = 'none';
      if (topBanner) topBanner.style.display = 'none';
      if (btn) {
        btn.disabled = false;
        if (btn.textContent === '等待登录…') btn.textContent = origText;
      }
    }
  }

  async function loadNetSettings(refreshProxy = false) {
    try {
      const data = await api('video/download-settings', refreshProxy ? { _method: 'GET', refresh_proxy: true } : { _method: 'GET' });
      renderNetStatus(data);
    } catch (err) {
      $('dl-proxy-pill-text').textContent = '网络状态读取失败';
    }
  }

  async function saveNetSettings() {
    const mode = $('set-proxy-mode').value;
    const customProxy = $('set-proxy-custom').value.trim();
    const browser = $('set-cookies-browser').value;
    const filePath = $('set-cookies-file').value.trim();
    $('set-proxy-custom-row').style.display = mode === 'custom' ? 'flex' : 'none';
    $('set-cookies-file-row').style.display = browser === 'file' ? 'flex' : 'none';
    if (mode === 'custom' && !customProxy) return;
    try {
      const data = await api('video/download-settings', {
        proxy: mode === 'custom' ? customProxy : mode,
        cookies_browser: browser === 'file' ? '' : browser,
        cookies_file: browser === 'file' ? filePath : '',
      });
      renderNetStatus(data);
      toast('网络与登录设置已保存', 'success');
    } catch (err) {
      toast(`保存失败：${err.message}`, 'error');
    }
  }

  async function loadEngineInfo() {
    try {
      const info = await api('video/engine-info', {});
      state.engine = info;
      $('eng-ytdlp').textContent = info.has_ytdlp ? `v${info.version}` : '❌ 未找到';
      $('eng-node').textContent = info.has_node_runtime ? '✅ 已内置' : '⚠️ 未内置';
      $('eng-ffmpeg').textContent = info.has_ffmpeg ? '✅ 已内置' : '⚠️ 未找到';
      if ($('eng-aria2')) $('eng-aria2').textContent = info.has_aria2 ? '✅ 已内置' : '未内置';
      if ($('dl-use-aria2') && !info.has_aria2) {
        $('dl-use-aria2').checked = false;
        $('dl-use-aria2').disabled = true;
      }
      if ($('set-archive-count')) $('set-archive-count').textContent = `已记录 ${info.archive_count || 0} 条`;
      if ($('set-login-browser-hint')) {
        $('set-login-browser-hint').textContent = info.login_browser
          ? `✅ 将调用本机正版 ${info.login_browser} 安全登录`
          : '未检测到 Chrome/Edge，将使用软件内置窗口登录';
      }
      $('set-engine-update').disabled = !info.can_self_update;
      $('dl-footer-engine').textContent = `引擎 yt-dlp ${info.version} · JS ${info.has_node_runtime ? 'OK' : '缺'} · FFmpeg ${info.has_ffmpeg ? 'OK' : '缺'} · aria2c ${info.has_aria2 ? 'OK' : '无'}`;
    } catch (err) {
      $('dl-footer-engine').textContent = '引擎检测失败';
    }
  }

  async function handleUpdateEngine() {
    const btn = $('set-engine-update');
    const msg = $('set-engine-msg');
    btn.disabled = true;
    btn.textContent = '正在检查更新…';
    msg.textContent = '正在连接官方源检查最新版本（会走当前代理）…';
    try {
      const res = await api('video/engine-update', {});
      msg.textContent = res.message;
      toast(res.message, 'success', 5000);
      await loadEngineInfo();
    } catch (err) {
      msg.textContent = err.message;
      toast(err.message, 'error', 6500);
    } finally {
      btn.disabled = false;
      btn.textContent = '🔄 一键更新下载引擎';
    }
  }

  // ==================== 界面交互绑定 ====================
  function switchView(view) {
    state.view = (view === 'history' || view === 'subs') ? view : 'queue';
    document.querySelectorAll('.vkd-tab').forEach(t => t.classList.toggle('active', t.dataset.view === state.view));
    $('dl-queue-view').style.display = state.view === 'queue' ? '' : 'none';
    $('dl-history-view').style.display = state.view === 'history' ? '' : 'none';
    if ($('dl-subs-view')) $('dl-subs-view').style.display = state.view === 'subs' ? '' : 'none';
    $('dl-queue-toolbar').style.display = state.view === 'queue' ? 'flex' : 'none';
    $('dl-history-toolbar').style.display = state.view === 'history' ? 'flex' : 'none';
    if ($('dl-subs-toolbar')) $('dl-subs-toolbar').style.display = state.view === 'subs' ? 'flex' : 'none';
    if (state.view === 'subs') window._vkdRefreshSubs?.();
  }

  function openDrawer(focusId = '') {
    $('dl-settings-backdrop').style.display = 'block';
    $('dl-settings-drawer').classList.add('open');
    $('dl-settings-drawer').setAttribute('aria-hidden', 'false');
    if (focusId) setTimeout(() => $(focusId)?.focus(), 220);
  }

  function closeDrawer() {
    $('dl-settings-backdrop').style.display = 'none';
    $('dl-settings-drawer').classList.remove('open');
    $('dl-settings-drawer').setAttribute('aria-hidden', 'true');
  }

  function autoResizeInput() {
    const el = $('dl-url-input');
    el.style.height = '40px';
    el.style.height = `${Math.min(120, Math.max(40, el.scrollHeight))}px`;
  }

  function bindEvents() {
    const input = $('dl-url-input');
    input.addEventListener('input', autoResizeInput);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleAnalyzeOrInstant(false);
      }
    });
    input.addEventListener('paste', () => {
      setTimeout(() => {
        autoResizeInput();
        const urls = extractUrls(input.value);
        if (state.prefs.autoParse && urls.length === 1) {
          handleAnalyzeOrInstant(false);
        }
      }, 30);
    });

    $('dl-btn-paste').addEventListener('click', () => {
      const txt = window.electronAPI?.readClipboardText?.() || '';
      const urls = extractUrls(txt);
      if (!urls.length) {
        toast('剪贴板里没有检测到视频链接', 'warning');
        return;
      }
      input.value = urls.join('\n');
      autoResizeInput();
      handleAnalyzeOrInstant(false);
    });
    $('dl-btn-analyze').addEventListener('click', () => handleAnalyzeOrInstant(false));
    $('dl-btn-instant').addEventListener('click', () => handleAnalyzeOrInstant(true));

    // 模式切换（视频 / 仅音频 / 仅字幕）
    document.querySelectorAll('.vkd-seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        state.mode = btn.dataset.mode;
        document.querySelectorAll('.vkd-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
        $('dl-video-controls').style.display = state.mode === 'video' ? 'flex' : 'none';
        $('dl-audio-controls').style.display = state.mode === 'audio' ? 'flex' : 'none';
        if ($('dl-sub-only-controls')) $('dl-sub-only-controls').style.display = state.mode === 'subtitle' ? 'flex' : 'none';
      });
    });

    // 参数保存
    const bindPref = (id, key, transform = v => v) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('change', e => {
        state.prefs[key] = transform(e.target.type === 'checkbox' ? e.target.checked : e.target.value);
        if (key === 'subtitles') {
          $('dl-sub-lang').style.display = state.prefs.subtitles ? '' : 'none';
          if ($('dl-embed-subs-label')) $('dl-embed-subs-label').style.display = state.prefs.subtitles ? '' : 'none';
        }
        if (key === 'clipWatch' || key === 'clipMode') {
          if ($('dl-clip-mode')) $('dl-clip-mode').style.display = state.prefs.clipWatch ? '' : 'none';
          if ($('set-clip-mode')) $('set-clip-mode').value = state.prefs.clipWatch ? (state.prefs.clipMode || 'banner') : 'off';
        }
        savePrefs();
        updateLiveIndicators();
      });
    };
    bindPref('dl-quality', 'quality');
    bindPref('dl-format', 'format');
    bindPref('dl-audio-format', 'audioFormat');
    bindPref('dl-audio-bitrate', 'audioBitrate');
    bindPref('dl-subtitles', 'subtitles', Boolean);
    bindPref('dl-embed-subs', 'embedSubs', Boolean);
    bindPref('dl-sub-lang', 'subLang');
    bindPref('dl-sub-only-lang', 'subOnlyLang');
    bindPref('dl-sub-only-format', 'subOnlyFormat');
    bindPref('dl-max-parallel', 'maxParallel', Number);
    bindPref('dl-threads', 'threads', Number);
    bindPref('dl-auto-compress', 'autoCompress', Boolean);
    bindPref('dl-use-aria2', 'useAria2', Boolean);
    bindPref('dl-clip-watch', 'clipWatch', Boolean);
    bindPref('dl-clip-mode', 'clipMode');
    bindPref('set-naming', 'naming');
    bindPref('set-audio-lang', 'audioLang');
    bindPref('set-codec-pref', 'codecPref');
    bindPref('set-sponsorblock', 'sponsorBlock');
    bindPref('set-auto-uploader-dir', 'autoUploaderDir', Boolean);
    bindPref('set-force-ipv4', 'forceIpv4', Boolean);
    bindPref('set-custom-referer', 'customReferer', v => String(v || '').trim());
    bindPref('set-auto-parse', 'autoParse', Boolean);
    bindPref('set-auto-download', 'autoDownload', Boolean);
    bindPref('set-use-archive', 'useArchive', Boolean);
    if ($('set-limit-rate')) bindPref('set-limit-rate', 'limitRate');
    if ($('set-max-entries')) bindPref('set-max-entries', 'maxEntries', Number);
    $('set-clip-mode')?.addEventListener('change', e => {
      const v = e.target.value;
      state.prefs.clipWatch = v !== 'off';
      if (v !== 'off') state.prefs.clipMode = v;
      if ($('dl-clip-watch')) $('dl-clip-watch').checked = state.prefs.clipWatch;
      if ($('dl-clip-mode')) {
        $('dl-clip-mode').value = state.prefs.clipMode || 'banner';
        $('dl-clip-mode').style.display = state.prefs.clipWatch ? '' : 'none';
      }
      savePrefs();
      toast(state.prefs.clipWatch ? '👁️ 已开启剪贴板链接监听' : '已关闭剪贴板监听', 'info', 2600);
    });
    $('dl-history-search')?.addEventListener('input', renderHistory);

    $('dl-ui-mode-toggle')?.addEventListener('click', () => {
      const next = state.prefs.uiMode === 'pro' ? 'simple' : 'pro';
      applyUiMode(next, { persist: true });
      toast(
        next === 'pro'
          ? '已切换到 ⚡ 专业模式：全部高阶参数与实用工具箱已展开'
          : '已切换到 🌱 简洁模式：界面更清爽，高速多线程加速仍在后台全速运行',
        'info',
        3200
      );
    });

    $('dl-section-toggle').addEventListener('change', e => {
      $('dl-section-bar').style.display = e.target.checked ? 'flex' : 'none';
    });

    // 目录选择与打开
    $('dl-btn-pick-dir').addEventListener('click', async () => {
      const picked = await window.electronAPI?.selectDirectory?.();
      if (picked) {
        state.prefs.outputDir = picked;
        $('dl-output-dir').value = picked;
        savePrefs();
        refreshDiskSpaceBadges();
        toast(`保存目录已更新：${picked}`, 'success');
      }
    });
    $('dl-btn-open-dir').addEventListener('click', async () => {
      const dir = state.prefs.outputDir || await window.electronAPI?.getDownloadsPath?.();
      if (!dir) return;
      await api('open-folder', { path: dir }).catch(() => window.electronAPI?.openPath?.(dir));
    });

    // 视图标签
    document.querySelectorAll('.vkd-tab').forEach(t => {
      t.addEventListener('click', () => switchView(t.dataset.view));
    });

    // 队列工具栏
    $('dl-btn-start-all').addEventListener('click', () => {
      for (const item of state.queue) {
        if (item.status === 'stopped' || item.status === 'error') {
          item.status = 'pending';
          item.error = '';
          item._autoRetried = false;
          item.message = '等待下载';
        }
      }
      renderQueue();
      pumpQueue();
    });
    $('dl-btn-stop-all').addEventListener('click', stopAllTasks);
    $('dl-btn-retry-failed').addEventListener('click', () => {
      for (const item of state.queue) {
        if (item.status === 'error' || item.status === 'stopped') {
          item.status = 'pending';
          item.error = '';
          item._autoRetried = false;
          item.message = '等待重试';
        }
      }
      renderQueue();
      pumpQueue();
    });
    $('dl-btn-copy-failed')?.addEventListener('click', () => {
      const failedUrls = [...new Set(state.queue.filter(i => i.status === 'error' && i.url).map(i => i.url))];
      if (!failedUrls.length) { toast('当前没有失败的任务链接', 'info'); return; }
      window.electronAPI?.writeClipboardText?.(failedUrls.join('\n'));
      toast(`📋 已复制 ${failedUrls.length} 条失败链接到剪贴板`, 'success');
    });
    $('dl-btn-export-links')?.addEventListener('click', async () => {
      const urls = [...new Set(state.queue.map(i => i.url).filter(Boolean))];
      if (!urls.length) { toast('当前队列没有可导出的链接', 'info'); return; }
      const r = await window.electronAPI?.saveFile?.({
        title: '导出视频链接清单',
        defaultPath: '视频链接清单.txt',
        filters: [{ name: '文本链接清单', extensions: ['txt'] }],
        content: urls.join('\n') + '\n',
      });
      if (r?.success) toast(`📤 已导出 ${urls.length} 条视频链接清单`, 'success');
    });
    $('dl-btn-clear-done').addEventListener('click', () => {
      state.queue = state.queue.filter(i => i.status !== 'done');
      renderQueue();
    });
    $('dl-btn-clean-missing')?.addEventListener('click', () => {
      const before = state.history.length;
      state.history = state.history.filter(h => !h.filepath || !window.electronAPI?.fsExists || window.electronAPI.fsExists(h.filepath));
      const removed = before - state.history.length;
      saveHistory();
      renderHistory();
      toast(removed > 0 ? `🧹 已清理 ${removed} 条文件已移走的失效记录` : '所有历史文件均完好有效', 'info');
    });
    $('dl-btn-clear-history').addEventListener('click', () => {
      state.history = [];
      saveHistory();
      renderHistory();
      toast('已清空下载历史', 'info');
    });

    // 队列卡片事件委托
    $('dl-queue-list').addEventListener('click', async e => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      if (action === 'quick-login') {
        runOneClickSiteLogin(btn.dataset.site, btn.dataset.id);
        return;
      }
      if (action === 'quick-update-engine') {
        const retryId = btn.dataset.id;
        btn.disabled = true;
        btn.textContent = '更新中…';
        try {
          await handleUpdateEngine();
          const retryItem = state.queue.find(x => x.id === retryId);
          if (retryItem && retryItem.status === 'error') {
            retryItem.status = 'pending';
            retryItem.error = '';
            retryItem._autoRetried = false;
            startTask(retryItem);
          }
        } finally {
          btn.disabled = false;
        }
        return;
      }
      if (action === 'open-cookie') { openDrawer('btn-login-youtube'); return; }
      if (action === 'open-proxy') { openDrawer('set-proxy-mode'); return; }
      const item = state.queue.find(x => x.id === btn.dataset.id);
      if (!item) return;
      if (action === 'chapters') {
        window._vkdOpenChaptersModal?.(item);
      } else if (action === 'move-top') {
        const idx = state.queue.findIndex(x => x.id === item.id);
        if (idx > 0) {
          state.queue.splice(idx, 1);
          state.queue.unshift(item);
          renderQueue();
          toast(`⏫ 已将「${item.title.slice(0, 24)}」置顶优先下载`, 'info', 2200);
        }
      } else if (action === 'start' || action === 'retry') {
        item.status = 'pending';
        item.error = '';
        item._autoRetried = false;
        startTask(item);
      } else if (action === 'stop') {
        stopTask(item);
      } else if (action === 'remove') {
        if (item._retryTimer) { clearTimeout(item._retryTimer); item._retryTimer = null; }
        if (state.activeJobs.has(item.id)) await stopTask(item);
        state.queue = state.queue.filter(x => x.id !== item.id);
        renderQueue();
      } else if (action === 'copy-url' && item.url) {
        window.electronAPI?.writeClipboardText?.(item.url);
        toast('🔗 已复制原视频链接到剪贴板', 'success', 2400);
      } else if (action === 'trim' && item.filepath) {
        if (!window.electronAPI?.fsExists?.(item.filepath)) {
          toast('找不到已下载的视频文件', 'warning');
          return;
        }
        window._vkdLoadTrimVideo?.(item.filepath);
      } else if (action === 'thumb') {
        toast('正在保存高清封面图…', 'info', 2500);
        try {
          const r = await api('video/save-thumbnail', { url: item.url, output_dir: state.prefs.outputDir || '' });
          toast(r.filepath ? `✅ 高清封面已保存` : '✅ 高清封面已保存到下载目录', 'success');
          if (r.filepath) window.electronAPI?.showItemInFolder?.(r.filepath);
        } catch (err) {
          toast(`保存封面失败：${err.message}`, 'error', 5000);
        }
      } else if (action === 'compress' && item.filepath) {
        if (!window.electronAPI?.fsExists?.(item.filepath)) {
          toast('找不到已下载的视频文件', 'warning');
          return;
        }
        switchMainPanel('compress');
        enqueueCompressFiles([item.filepath], { autoStart: false });
      } else if (action === 'stream-play' && item.url) {
        window._vkdPlayer?.playUrl?.(item.url, {
          title: item.title,
          uploader: item.uploader,
          duration: item.duration,
          thumbnail: item.thumbnail,
          platform: item.platform,
        });
      } else if (action === 'play' && item.filepath) {
        window.electronAPI?.openPath?.(item.filepath);
      } else if (action === 'reveal') {
        if (item.filepath && window.electronAPI?.fsExists?.(item.filepath)) {
          window.electronAPI.showItemInFolder(item.filepath);
        } else {
          const dir = item.outputDir || state.prefs.outputDir;
          if (dir) api('open-folder', { path: dir }).catch(() => {});
        }
      }
    });
    $('dl-queue-list').addEventListener('change', e => {
      const sel = e.target.closest('select[data-action="quality"]');
      if (sel) {
        const item = state.queue.find(x => x.id === sel.dataset.id);
        if (item && item.status === 'pending') item.quality = sel.value;
        return;
      }
      const audioSel = e.target.closest('select[data-action="audio-track"]');
      if (audioSel) {
        const item = state.queue.find(x => x.id === audioSel.dataset.id);
        if (item && item.status === 'pending') item.audioFormatId = audioSel.value || '';
        return;
      }
      const liveCb = e.target.closest('input[data-action="live-from-start"]');
      if (liveCb) {
        const item = state.queue.find(x => x.id === liveCb.dataset.id);
        if (item && item.status === 'pending') item.liveFromStart = !!liveCb.checked;
      }
    });

    // 历史卡片事件委托
    $('dl-history-list').addEventListener('click', e => {
      const btn = e.target.closest('[data-haction]');
      if (!btn) return;
      const item = state.history.find(x => x.id === btn.dataset.id);
      if (!item) return;
      const act = btn.dataset.haction;
      if (act === 'compress' && item.filepath) {
        if (!window.electronAPI?.fsExists?.(item.filepath)) {
          toast('文件已被移动或删除', 'warning');
          return;
        }
        switchMainPanel('compress');
        enqueueCompressFiles([item.filepath], { autoStart: false });
      } else if (act === 'trim' && item.filepath) {
        if (!window.electronAPI?.fsExists?.(item.filepath)) {
          toast('文件已被移动或删除', 'warning');
          return;
        }
        window._vkdLoadTrimVideo?.(item.filepath);
      } else if (act === 'play' && item.filepath) {
        if (window.electronAPI?.fsExists?.(item.filepath)) window.electronAPI.openPath(item.filepath);
        else toast('文件已被移动或删除', 'warning');
      } else if (act === 'reveal') {
        if (item.filepath && window.electronAPI?.fsExists?.(item.filepath)) window.electronAPI.showItemInFolder(item.filepath);
        else if (item.outputDir) api('open-folder', { path: item.outputDir }).catch(() => {});
      } else if (act === 'copy-url' && item.url) {
        window.electronAPI?.writeClipboardText?.(item.url);
        toast('🔗 已复制原视频链接到剪贴板', 'success', 2400);
      } else if (act === 'redownload') {
        state.queue.unshift(createTaskFromEntry(item));
        switchView('queue');
        renderQueue();
        pumpQueue();
      } else if (act === 'remove') {
        state.history = state.history.filter(x => x.id !== item.id);
        saveHistory();
        renderHistory();
      }
    });

    // 抽屉与设置
    $('dl-open-settings').addEventListener('click', () => openDrawer());
    $('dl-proxy-pill').addEventListener('click', () => openDrawer('set-proxy-mode'));
    $('dl-cookie-pill').addEventListener('click', () => openDrawer('btn-login-youtube'));
    $('dl-close-settings').addEventListener('click', closeDrawer);
    $('dl-settings-backdrop').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        closeDrawer();
        window._vkdClosePlaylistModal?.();
        window._vkdCloseChaptersModal?.();
        return;
      }
      // 全局任意非输入区按 Ctrl+V / Cmd+V：如果剪贴板里是视频链接，在播放页直接开播，其余页切回下载页解析
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v' && !e.altKey) {
        const tag = (document.activeElement?.tagName || '').toUpperCase();
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
        const txt = window.electronAPI?.readClipboardText?.() || '';
        const urls = extractUrls(txt);
        if (!urls.length) return;
        e.preventDefault();
        closeDrawer();
        if (state.panel === 'player' && window._vkdPlayer?.addUrls) {
          window._vkdPlayer.addUrls(urls, { playFirst: true });
          return;
        }
        switchMainPanel('download');
        const box = $('dl-url-input');
        box.value = urls.join('\n');
        autoResizeInput();
        handleAnalyzeOrInstant(false);
      }
    });

    document.querySelectorAll('[data-login-site]').forEach(btn => {
      btn.addEventListener('click', () => runOneClickSiteLogin(btn.dataset.loginSite));
    });

    $('set-proxy-mode').addEventListener('change', saveNetSettings);
    $('set-proxy-save').addEventListener('click', saveNetSettings);
    $('set-proxy-refresh').addEventListener('click', async () => {
      $('set-proxy-refresh').disabled = true;
      await loadNetSettings(true);
      $('set-proxy-refresh').disabled = false;
      toast('已刷新本机代理状态', 'info');
    });

    $('set-cookies-browser').addEventListener('change', saveNetSettings);
    $('set-cookies-file-save').addEventListener('click', saveNetSettings);

    $('set-cookie-import').addEventListener('click', async () => {
      const box = $('set-cookie-text');
      const text = box.value.trim();
      if (!text) { toast('请先粘贴 Cookie 内容', 'warning'); return; }
      try {
        const res = await api('video/site-login', {
          action: 'import',
          text,
          site: $('set-cookie-site').value,
        });
        box.value = '';
        renderSiteCookies(res);
        const names = (res.sites || []).map(s => PLATFORM_META[s]?.label || s).join('、');
        if (res.warning) toast(`已导入 ${names}（${res.imported} 条），但${res.warning}`, 'warning', 7000);
        else toast(`已成功导入 ${names} Cookie（${res.imported} 条）`, 'success', 4500);
        loadNetSettings();
      } catch (err) {
        toast(`导入失败：${err.message}`, 'error', 7000);
      }
    });

    $('set-cookie-clear-all').addEventListener('click', async () => {
      try {
        const st = await api('video/site-login', { action: 'logout', site: 'all' });
        renderSiteCookies(st);
        toast('已清除全部站点 Cookie', 'success');
      } catch (err) { toast(`清除失败：${err.message}`, 'error'); }
    });

    document.querySelectorAll('[data-clear-site]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const site = btn.dataset.clearSite;
        try {
          const st = await api('video/site-login', { action: 'logout', site });
          renderSiteCookies(st);
          toast(`已清除 ${PLATFORM_META[site]?.label || site} Cookie`, 'info');
        } catch (err) { toast(`清除失败：${err.message}`, 'error'); }
      });
    });

    $('set-engine-update').addEventListener('click', handleUpdateEngine);
    $('set-create-shortcut')?.addEventListener('click', async () => {
      const btn = $('set-create-shortcut');
      btn.disabled = true;
      try {
        const res = await window.electronAPI?.createDesktopShortcut?.();
        if (res?.ok) toast('✅ 已在桌面创建「视频工具箱」快捷方式', 'success', 4000);
        else toast(`创建失败：${res?.error || '未知错误'}`, 'error');
      } catch (err) {
        toast(`创建失败：${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    // 顶部主面板切换（下载 / 智能压缩）
    document.querySelectorAll('.vkd-nav-btn').forEach(btn => {
      btn.addEventListener('click', () => switchMainPanel(btn.dataset.panel));
    });

    bindCompressEvents();
  }

  // ==================== 智能视频压缩模块 ====================
  const CMP_MODE_LABEL = {
    compat: 'H.264 兼容',
    balanced: 'H.265 10-bit',
    extreme: 'SVT-AV1 10-bit',
    editing: '剪辑友好 H.264 CFR',
    target_size: '2-Pass 目标体积',
  };

  function switchMainPanel(panel) {
    state.panel = (panel === 'player' || panel === 'compress' || panel === 'tools' || panel === 'recorder') ? panel : 'download';
    $('panel-download').style.display = state.panel === 'download' ? '' : 'none';
    if ($('panel-player')) $('panel-player').style.display = state.panel === 'player' ? '' : 'none';
    $('panel-compress').style.display = state.panel === 'compress' ? '' : 'none';
    if ($('panel-recorder')) $('panel-recorder').style.display = state.panel === 'recorder' ? '' : 'none';
    if ($('panel-tools')) $('panel-tools').style.display = state.panel === 'tools' ? '' : 'none';
    $('nav-download').classList.toggle('active', state.panel === 'download');
    if ($('nav-player')) $('nav-player').classList.toggle('active', state.panel === 'player');
    $('nav-compress').classList.toggle('active', state.panel === 'compress');
    if ($('nav-recorder')) $('nav-recorder').classList.toggle('active', state.panel === 'recorder');
    if ($('nav-tools')) $('nav-tools').classList.toggle('active', state.panel === 'tools');
    if (state.panel === 'compress' && !state.gpuInfo) loadGpuInfo();
    if (state.panel === 'recorder') window._vkdOnRecorderPanelOpen?.();
  }

  async function loadGpuInfo() {
    try {
      const info = await api('video/compress-gpu', {});
      state.gpuInfo = info;
      const checkbox = $('cmp-use-gpu');
      const text = $('cmp-gpu-text');
      if (info && info.vendor) {
        checkbox.disabled = false;
        text.textContent = `⚡ 显卡加速 (${info.vendor})`;
      } else {
        checkbox.checked = false;
        checkbox.disabled = true;
        state.prefs.cmpUseGpu = false;
        savePrefs();
        text.textContent = '⚡ 显卡加速（未检测到兼容显卡）';
      }
    } catch {
      $('cmp-gpu-text').textContent = '⚡ 显卡加速（不可用）';
      $('cmp-use-gpu').disabled = true;
    }
  }

  let _cmpRenderScheduled = false;
  function scheduleRenderCompressQueue() {
    if (_cmpRenderScheduled) return;
    _cmpRenderScheduled = true;
    requestAnimationFrame(() => {
      _cmpRenderScheduled = false;
      renderCompressQueue();
    });
  }

  async function enqueueCompressFiles(filePaths, { autoStart = false, silent = false } = {}) {
    const allValid = (filePaths || []).filter(p => typeof p === 'string' && p.trim() && window.electronAPI?.fsExists?.(p));
    if (!allValid.length) {
      if (!silent) toast('没有检测到有效的本地视频文件', 'warning');
      return;
    }
    const MAX_BATCH_COMPRESS = 200;
    const valid = allValid.slice(0, MAX_BATCH_COMPRESS);
    if (allValid.length > MAX_BATCH_COMPRESS && !silent) {
      toast(`单次最多导入 ${MAX_BATCH_COMPRESS} 个视频（已自动截取前 ${MAX_BATCH_COMPRESS} 个）`, 'warning');
    }
    const probeTasks = [];
    let added = 0;
    for (const fp of valid) {
      const name = fp.split(/[\\/]/).pop() || fp;
      const item = {
        id: uid(),
        filepath: fp,
        filename: name,
        width: 0,
        height: 0,
        duration: 0,
        videoCodec: '',
        inputSize: 0,
        outputPath: '',
        outputSize: 0,
        savedPercent: 0,
        vmafScore: null,
        encoder: '',
        mode: state.prefs.cmpMode,
        qualityTier: state.prefs.cmpQualityTier,
        smartVmaf: !!state.prefs.cmpSmartVmaf,
        targetSizeMb: Number(state.prefs.cmpTargetMb) || 25,
        maxHeight: Number(state.prefs.cmpMaxHeight) || 0,
        useGpu: !!state.prefs.cmpUseGpu,
        status: 'pending', // pending | analyzing | compressing | done | error | stopped
        percent: 0,
        speed: '',
        eta: '',
        message: '等待压缩',
        error: '',
        warning: '',
      };
      state.compressQueue.unshift(item);
      probeTasks.push(item);
      added++;
    }
    renderCompressQueue();
    if (!silent && added > 0) toast(`已添加 ${added} 个视频到压缩队列`, 'success');
    if (autoStart) pumpCompressQueue();

    // 4 路受控并发探测分辨率与体积，避免拖入大文件夹触发 ffprobe 进程风暴与 DOM 反复重绘
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, probeTasks.length) }, async () => {
      while (cursor < probeTasks.length) {
        const cur = probeTasks[cursor++];
        try {
          const meta = await api('video/compress-probe', { filepath: cur.filepath });
          cur.width = meta.width || 0;
          cur.height = meta.height || 0;
          cur.duration = meta.duration || 0;
          cur.videoCodec = meta.videoCodec || '';
          cur.inputSize = meta.filesize || 0;
          scheduleRenderCompressQueue();
        } catch { }
      }
    });
    Promise.all(workers).catch(() => {});
  }

  function updateCompressBadges() {
    const total = state.compressQueue.length;
    const active = !!state.activeCompressJob;
    const pending = state.compressQueue.filter(i => i.status === 'pending' || i.status === 'error' || i.status === 'stopped').length;
    $('cmp-queue-badge').textContent = String(total);
    const navBadge = $('cmp-nav-badge');
    navBadge.textContent = String(total);
    navBadge.style.display = total > 0 ? '' : 'none';
    $('cmp-btn-start-all').disabled = active || pending === 0;
    $('cmp-btn-stop-all').style.display = active ? '' : 'none';
    const trashable = state.compressQueue.filter(i =>
      i.status === 'done'
      && !i.sourceTrashed
      && i.outputPath
      && i.filepath
      && i.outputPath !== i.filepath
      && window.electronAPI?.fsExists?.(i.filepath)
    );
    const trashBtn = $('cmp-btn-trash-sources');
    if (trashBtn) {
      trashBtn.style.display = trashable.length > 0 ? '' : 'none';
      trashBtn.textContent = `🗑️ 清理原文件 (${trashable.length})`;
    }
    updateLiveIndicators();
  }

  function renderCompressCardStatusHtml(item) {
    if (item.status === 'done') {
      const ratio = item.inputSize && item.outputSize
        ? `${formatBytes(item.inputSize)} → ${formatBytes(item.outputSize)}`
        : '压缩完成';
      const saveBadge = item.savedPercent > 0
        ? `<span class="vkd-save-pill">省 ${item.savedPercent.toFixed(1)}%</span>`
        : '';
      const vmafTag = item.vmafScore ? ` · VMAF ${item.vmafScore}` : '';
      const hdrTag = item.hdrTonemapped ? ' · HDR→SDR 色彩还原' : '';
      const warnTag = item.warning ? ` · ⚠️ ${item.warning}` : '';
      return `<div class="vkd-card-status ok">✅ ${escapeHtml(ratio)} ${saveBadge}${escapeHtml(vmafTag + hdrTag + warnTag)}</div>`;
    }
    if (item.status === 'error') {
      return `<div class="vkd-card-status err" title="${escapeHtml(item.error)}">❌ ${escapeHtml(item.error || '压缩失败')}</div>`;
    }
    if (item.status === 'stopped') {
      return `<div class="vkd-card-status warn">⏹ 已停止压缩</div>`;
    }
    if (item.status === 'analyzing') {
      return `<div class="vkd-card-status warn">🧠 ${escapeHtml(item.message || 'VMAF 智能抽样分析中…')}</div>`;
    }
    if (item.status === 'compressing') {
      const parts = [item.message || '正在压缩'];
      if (item.percent > 0) parts.push(`${item.percent.toFixed(1)}%`);
      if (item.speed) parts.push(item.speed);
      if (item.eta) parts.push(`剩余 ${item.eta}`);
      return `<div class="vkd-card-status">🗜️ ${escapeHtml(parts.join(' · '))}</div>`;
    }
    if (item.previewing) {
      return `<div class="vkd-card-status warn">👁️ 正在截取 8 秒样片试压并预估整片体积…</div>`;
    }
    if (item.previewResult) {
      const pr = item.previewResult;
      const estSize = formatBytes(pr.est_full_size);
      const saveTxt = pr.est_saved_percent > 0 ? `（预计省 ${pr.est_saved_percent.toFixed(1)}%）` : '（原片已较紧凑）';
      return `<div class="vkd-card-status ok">👁️ 8 秒试压预估：整片约 ${escapeHtml(estSize)}${escapeHtml(saveTxt)} <button class="vkd-inline-fix-btn" data-caction="play-preview" data-id="${escapeHtml(item.id)}">▶ 播放 8 秒样片</button></div>`;
    }
    return `<div class="vkd-card-status">${escapeHtml(item.message || '等待压缩')}</div>`;
  }

  function renderCompressQueue() {
    const list = $('cmp-queue-list');
    const empty = $('cmp-queue-empty');
    if (!state.compressQueue.length) {
      list.innerHTML = '';
      empty.style.display = 'flex';
      updateCompressBadges();
      return;
    }
    empty.style.display = 'none';
    list.innerHTML = state.compressQueue.map(item => {
      const isRun = item.status === 'compressing' || item.status === 'analyzing';
      const cls = isRun ? 'is-downloading' : item.status === 'done' ? 'is-done' : item.status === 'error' ? 'is-error' : '';
      const fillCls = item.status === 'done' ? 'done'
        : item.status === 'error' ? 'error'
          : item.status === 'analyzing' ? 'merging'
            : (isRun && !item.percent) ? 'indeterminate' : '';
      const pct = item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0));
      const modeText = item.mode === 'target_size'
        ? `目标 ${item.targetSizeMb} MB`
        : `${CMP_MODE_LABEL[item.mode] || item.mode}${item.mode !== 'editing' && item.smartVmaf && !item.useGpu ? ' · VMAF' : ''}`;
      const specParts = [];
      if (item.width && item.height) specParts.push(`${item.width}×${item.height}`);
      if (item.duration) specParts.push(formatDuration(item.duration));
      if (item.videoCodec) specParts.push(item.videoCodec.toUpperCase());
      if (item.inputSize) specParts.push(formatBytes(item.inputSize));

      const canTrashSource = item.status === 'done'
        && !item.sourceTrashed
        && item.outputPath
        && item.filepath
        && item.outputPath !== item.filepath
        && window.electronAPI?.fsExists?.(item.filepath);

      const safeId = escapeHtml(item.id);
      const safeMaxH = Number(item.maxHeight) || 0;
      const actions = isRun
        ? `<button class="vkd-btn vkd-btn-danger vkd-btn-sm" data-caction="stop" data-id="${safeId}">⏹ 停止</button>`
        : item.status === 'done'
          ? `
            ${item.outputPath ? `<button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-caction="play" data-id="${safeId}">▶ 播放</button>` : ''}
            <button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-caction="reveal" data-id="${safeId}">📂 定位</button>
            ${canTrashSource ? `<button class="vkd-btn vkd-btn-ghost vkd-btn-sm" data-caction="trash-source" data-id="${safeId}" title="把压缩前的原大文件安全移入系统回收站释放空间（可随时还原）">🗑️ 原文件进回收站</button>` : ''}
            <button class="vkd-icon-btn" data-caction="remove" data-id="${safeId}" title="移除">✕</button>
          `
          : `
            <button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-caction="preview" data-id="${safeId}" data-pro-only="1" ${item.previewing ? 'disabled' : ''} title="从片中抽取 8 秒按当前档位快速试压，查看真实画质与预估整片体积">👁️ 试压 8 秒</button>
            <button class="vkd-btn vkd-btn-primary vkd-btn-sm" data-caction="start" data-id="${safeId}">${item.status === 'error' || item.status === 'stopped' ? '🔄 重试' : '▶ 压缩'}</button>
            <button class="vkd-icon-btn" data-caction="remove" data-id="${safeId}" title="移除">✕</button>
          `;

      return `
        <div class="vkd-cmp-card ${cls}" data-cmp-id="${safeId}">
          <div class="vkd-cmp-icon">${item.status === 'done' ? '✅' : isRun ? '⚙️' : '🎬'}</div>
          <div class="vkd-card-body">
            <div class="vkd-card-title" title="${escapeHtml(item.filepath)}">${escapeHtml(item.filename)}</div>
            <div class="vkd-card-meta">
              <span class="vkd-chip">${escapeHtml(modeText)}</span>
              ${safeMaxH > 0 ? `<span class="vkd-chip">≤${safeMaxH}p</span>` : ''}
              ${specParts.length ? `<span>${escapeHtml(specParts.join(' · '))}</span>` : ''}
            </div>
            <div class="vkd-progress-track">
              <div class="vkd-progress-fill ${fillCls}" style="width:${pct}%"></div>
            </div>
            ${renderCompressCardStatusHtml(item)}
          </div>
          <div class="vkd-card-actions">${actions}</div>
        </div>
      `;
    }).join('');
    saveQueues();
    updateCompressBadges();
  }

  function updateSingleCompressLive(item) {
    const card = document.querySelector(`[data-cmp-id="${CSS.escape(String(item.id || ''))}"]`);
    if (!card) return;
    const fill = card.querySelector('.vkd-progress-fill');
    const st = card.querySelector('.vkd-card-status');
    if (fill) {
      const pct = item.status === 'done' ? 100 : Math.max(0, Math.min(100, Number(item.percent) || 0));
      fill.style.width = `${pct}%`;
      fill.className = 'vkd-progress-fill ' + (
        item.status === 'done' ? 'done'
          : item.status === 'error' ? 'error'
            : item.status === 'analyzing' ? 'merging' : ''
      );
    }
    if (st) {
      const tmp = document.createElement('div');
      tmp.innerHTML = renderCompressCardStatusHtml(item);
      if (tmp.firstElementChild) st.replaceWith(tmp.firstElementChild);
    }
    updateCompressBadges();
  }

  function pumpCompressQueue() {
    if (state.activeCompressJob) return;
    const next = state.compressQueue.find(i => i.status === 'pending');
    if (next) startCompressItem(next);
  }

  async function startCompressItem(item) {
    if (!item || state.activeCompressJob) return;
    // 用当前最新面板参数同步待压项
    item.mode = state.prefs.cmpMode;
    item.qualityTier = state.prefs.cmpQualityTier;
    item.smartVmaf = !!state.prefs.cmpSmartVmaf;
    item.targetSizeMb = Number(state.prefs.cmpTargetMb) || 25;
    item.maxHeight = Number(state.prefs.cmpMaxHeight) || 0;
    item.useGpu = !!state.prefs.cmpUseGpu;
    item.status = 'compressing';
    item.percent = 1;
    item.speed = '';
    item.eta = '';
    item.error = '';
    item.warning = '';
    item.message = '正在初始化压缩引擎…';
    state.activeCompressJob = item;
    renderCompressQueue();

    try {
      const res = await api('video/compress-start', {
        filepath: item.filepath,
        mode: item.mode,
        quality_tier: item.qualityTier,
        smart_vmaf: item.smartVmaf,
        target_size_mb: item.targetSizeMb,
        max_height: item.maxHeight,
        use_gpu: item.useGpu,
        output_dir: state.prefs.cmpOutputDir || '',
        job_id: item.id,
      });
      item.status = 'done';
      item.percent = 100;
      item.outputPath = res.output_path || '';
      item.inputSize = res.input_size || item.inputSize;
      item.outputSize = res.output_size || 0;
      item.savedPercent = res.saved_percent || 0;
      item.vmafScore = res.vmaf_score || null;
      item.hdrTonemapped = !!res.hdr_tonemapped;
      item.encoder = res.encoder || '';
      item.warning = res.warning || '';
      toast(item.savedPercent > 0
        ? `✅ 压缩完成：${item.filename}（省 ${item.savedPercent.toFixed(1)}%）`
        : `✅ 压缩完成：${item.filename}`, 'success', 4500);
    } catch (err) {
      const msg = String(err.message || err);
      if (/已停止压缩/.test(msg) || item._stopping) {
        item.status = 'stopped';
        item.message = '已停止';
      } else {
        item.status = 'error';
        item.error = msg;
        toast(`压缩失败：${msg}`, 'error', 6500);
      }
    } finally {
      item._stopping = false;
      state.activeCompressJob = null;
      renderCompressQueue();
      pumpCompressQueue();
      // 整批压缩结束且有成功项时弹出 Windows 原生完成通知
      if (!state.activeCompressJob && !state.compressQueue.some(q => q.status === 'pending')) {
        const doneItems = state.compressQueue.filter(q => q.status === 'done');
        if (doneItems.length > 0) {
          const totalSaved = doneItems.reduce((acc, q) => acc + Math.max(0, (q.inputSize || 0) - (q.outputSize || 0)), 0);
          const outDir = state.prefs.cmpOutputDir || (doneItems[0].outputPath ? window.electronAPI?.pathDirname?.(doneItems[0].outputPath) : '') || '';
          const savedStr = totalSaved > 0 ? `，累计节省 ${formatBytes(totalSaved)}` : '';
          window.electronAPI?.notifyDownloadDone?.({
            title: '视频工具箱 · 智能压缩完成',
            body: `已完成 ${doneItems.length} 个视频压缩${savedStr}（点击打开目录）`,
            folderPath: outDir,
          });
        }
      }
    }
  }

  async function stopCompressItem(item) {
    if (!item) return;
    item._stopping = true;
    item.message = '正在停止…';
    updateSingleCompressLive(item);
    try { await api('video/compress-cancel', { job_id: item.id }); } catch { }
  }

  function handleCompressProgress(data) {
    if (!data || !data.jobId || !state.activeCompressJob || state.activeCompressJob.id !== data.jobId) return;
    const item = state.activeCompressJob;
    if (item._stopping) return;
    if (data.stage === 'analyzing') {
      item.status = 'analyzing';
      if (typeof data.percent === 'number') item.percent = data.percent;
      if (data.message) item.message = data.message;
    } else if (data.stage === 'compressing' || data.stage === 'starting') {
      item.status = 'compressing';
      if (typeof data.percent === 'number') item.percent = data.percent;
      if (data.speed !== undefined) item.speed = data.speed;
      if (data.eta !== undefined) item.eta = data.eta;
      if (data.message) item.message = data.message;
    }
    updateSingleCompressLive(item);
  }

  function bindCompressEvents() {
    // 4 种压缩模式切换
    document.querySelectorAll('#cmp-mode-grid .vkd-mode-card').forEach(btn => {
      btn.addEventListener('click', () => {
        state.prefs.cmpMode = btn.dataset.cmode;
        savePrefs();
        syncPrefsToUI();
      });
    });

    // 目标 MB 快捷按钮
    document.querySelectorAll('.cmp-mb-quick').forEach(btn => {
      btn.addEventListener('click', () => {
        state.prefs.cmpTargetMb = Number(btn.dataset.mb) || 25;
        $('cmp-target-mb').value = String(state.prefs.cmpTargetMb);
        savePrefs();
      });
    });

    const bindCmpPref = (id, key, transform = v => v) => {
      $(id).addEventListener('change', e => {
        state.prefs[key] = transform(e.target.type === 'checkbox' ? e.target.checked : e.target.value);
        savePrefs();
      });
    };
    bindCmpPref('cmp-quality-tier', 'cmpQualityTier');
    bindCmpPref('cmp-smart-vmaf', 'cmpSmartVmaf', Boolean);
    bindCmpPref('cmp-use-gpu', 'cmpUseGpu', Boolean);
    bindCmpPref('cmp-target-mb', 'cmpTargetMb', v => Math.max(2, Number(v) || 25));
    bindCmpPref('cmp-max-height', 'cmpMaxHeight', Number);

    // 选择文件按钮
    $('cmp-btn-pick').addEventListener('click', async () => {
      const files = await window.electronAPI?.selectFiles?.({
        title: '选择要压缩的视频文件',
        multiple: true,
        filters: [{ name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'flv', 'm4v', 'ts', 'wmv'] }],
      });
      if (Array.isArray(files) && files.length) enqueueCompressFiles(files);
    });

    // 分区智能拖拽：
    // - 在「实用工具」页：每张工具卡片独立高亮接收视频/字幕，绝不抢跳智能压缩页
    // - 在「视频下载 / 智能压缩」页：视频进智能压缩，TXT/CSV 链接清单与网页链接自动导入下载队列
    const overlay = $('vkd-global-drop-overlay');
    const dz = $('cmp-dropzone');
    let dragDepth = 0;
    const clearToolDragHighlights = () => {
      document.querySelectorAll('.vkd-tool-card.drag-over').forEach(el => el.classList.remove('drag-over'));
    };
    const hideDropUi = () => {
      dragDepth = 0;
      if (overlay) overlay.style.display = 'none';
      if (dz) dz.classList.remove('drag-over');
      clearToolDragHighlights();
    };
    window.addEventListener('dragenter', e => {
      e.preventDefault();
      dragDepth++;
      if (state.panel === 'tools') {
        if (overlay) overlay.style.display = 'none';
        const card = e.target?.closest?.('[data-tool-drop]');
        clearToolDragHighlights();
        if (card) card.classList.add('drag-over');
      } else {
        if (overlay) overlay.style.display = 'flex';
        if (state.panel === 'compress' && dz) dz.classList.add('drag-over');
      }
    });
    window.addEventListener('dragover', e => {
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      if (state.panel === 'tools') {
        const card = e.target?.closest?.('[data-tool-drop]');
        clearToolDragHighlights();
        if (card) card.classList.add('drag-over');
      }
    });
    window.addEventListener('dragleave', e => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) hideDropUi();
    });
    window.addEventListener('drop', e => {
      e.preventDefault();
      const toolCard = state.panel === 'tools' ? e.target?.closest?.('[data-tool-drop]') : null;
      const toolZone = toolCard ? toolCard.dataset.toolDrop : '';
      hideDropUi();
      const dropped = window.electronAPI?.consumeDroppedFilePaths?.() || [];
      const fallback = Array.from(e.dataTransfer?.files || []).map(f => window.electronAPI?.getFilePath?.(f)).filter(Boolean);
      const paths = dropped.length ? dropped : fallback;

      if (paths.length) {
        // 展开拖入的文件夹（1 层扫描并按文件名自然数字序排序），支持直接拖整夹素材
        const expanded = [];
        for (const p of paths) {
          if (window.electronAPI?.isDirectory?.(p) && window.electronAPI?.fsReaddir && window.electronAPI?.pathJoin) {
            const entries = (window.electronAPI.fsReaddir(p) || [])
              .filter(en => typeof en === 'string' ? true : !!en?.isFile)
              .map(en => typeof en === 'string' ? en : en.name)
              .filter(Boolean)
              .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
            for (const name of entries) expanded.push(window.electronAPI.pathJoin(p, name));
          } else {
            expanded.push(p);
          }
        }
        const videoRe = /\.(mp4|mkv|mov|webm|avi|flv|m4v|ts|wmv)$/i;
        const subRe = /\.(srt|ass|ssa|vtt)$/i;
        const txtRe = /\.(txt|csv|url)$/i;
        const txtFiles = expanded.filter(p => txtRe.test(p));
        const videos = expanded.filter(p => videoRe.test(p));
        const subs = expanded.filter(p => subRe.test(p));

        // 1) 拖入 .txt/.csv 链接清单：任意页面都支持自动抽出全部视频链接批量入队
        if (txtFiles.length && !videos.length && !subs.length) {
          const allUrls = [];
          for (const tf of txtFiles) {
            const content = window.electronAPI?.readFileText?.(tf) || '';
            allUrls.push(...extractUrls(content));
          }
          const unique = [...new Set(allUrls)];
          if (unique.length) {
            const allTrustedSites = unique.every(u => detectPlatform(u) !== 'other');
            if (state.panel === 'player' && window._vkdPlayer?.addUrls) {
              window._vkdPlayer.addUrls(unique, { playFirst: allTrustedSites });
              if (!allTrustedSites) toast('已加入播放列表（含第三方域名链接，请确认后点击播放）', 'info');
              return;
            }
            switchMainPanel('download');
            const input = $('dl-url-input');
            input.value = unique.join('\n');
            autoResizeInput();
            if (allTrustedSites) handleAnalyzeOrInstant(false);
            else toast('已导入清单链接（含非主流站点链接，请确认后点击解析）', 'info');
          } else {
            toast('文本文件里没有检测到有效的 http/https 视频链接', 'warning');
          }
          return;
        }

        // 1.5) 当前处于「在线播放」页：拖入本地视频直接加载到内置播放器播放
        if (state.panel === 'player' && videos.length && window._vkdPlayer?.playLocalFiles) {
          window._vkdPlayer.playLocalFiles(videos);
          return;
        }

        // 2) 当前处于「实用工具」页：就地交给对应工具卡片，绝不抢跳压缩页
        if (state.panel === 'tools' && typeof window._vkdHandleToolDrop === 'function') {
          window._vkdHandleToolDrop(toolZone, { videos, subs });
          return;
        }

        // 2.5) 当前处于「录屏快编」页：拖入本地视频直接加载进录后快编工作室
        if (state.panel === 'recorder' && videos.length && typeof window._vkdOpenQuickEditor === 'function') {
          window._vkdOpenQuickEditor(videos[0]);
          return;
        }

        // 3) 下载页 / 压缩页拖入本地视频：直接送入智能压缩队列
        if (videos.length) {
          switchMainPanel('compress');
          enqueueCompressFiles(videos);
          return;
        }
        toast('请拖入常见视频文件（MP4 / MKV / MOV / WEBM 等）、TXT 链接清单或网页链接', 'warning');
        return;
      }

      const rawText = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain') || '';
      const urls = extractUrls(rawText);
      if (urls.length) {
        const allTrustedSites = urls.every(u => detectPlatform(u) !== 'other');
        if (state.panel === 'player' && window._vkdPlayer?.addUrls) {
          window._vkdPlayer.addUrls(urls, { playFirst: allTrustedSites });
          if (!allTrustedSites) toast('已填入链接（含第三方域名，请确认后点击播放）', 'info');
          return;
        }
        switchMainPanel('download');
        const input = $('dl-url-input');
        input.value = urls.join('\n');
        autoResizeInput();
        if (allTrustedSites) handleAnalyzeOrInstant(false);
        else toast('已填入拖入的链接，请确认无误后点击解析', 'info');
      }
    });

    // 压缩输出目录
    $('cmp-btn-pick-dir').addEventListener('click', async () => {
      const dir = await window.electronAPI?.selectDirectory?.();
      if (dir) {
        state.prefs.cmpOutputDir = dir;
        savePrefs();
        syncPrefsToUI();
        refreshDiskSpaceBadges();
        toast(`压缩输出目录已设为：${dir}`, 'success');
      }
    });
    $('cmp-btn-reset-dir').addEventListener('click', () => {
      state.prefs.cmpOutputDir = '';
      savePrefs();
      syncPrefsToUI();
      refreshDiskSpaceBadges();
      toast('已恢复默认：保存在原视频同目录', 'info');
    });
    $('cmp-btn-open-dir').addEventListener('click', async () => {
      const dir = state.prefs.cmpOutputDir || state.prefs.outputDir || await window.electronAPI?.getDownloadsPath?.();
      if (dir) api('open-folder', { path: dir }).catch(() => window.electronAPI?.openPath?.(dir));
    });

    // 压缩队列按钮
    $('cmp-btn-start-all').addEventListener('click', () => {
      for (const item of state.compressQueue) {
        if (item.status === 'error' || item.status === 'stopped') {
          item.status = 'pending';
          item.error = '';
          item.message = '等待压缩';
        }
      }
      renderCompressQueue();
      pumpCompressQueue();
    });
    $('cmp-btn-stop-all').addEventListener('click', () => {
      for (const item of state.compressQueue) {
        if (item.status === 'pending') item.status = 'stopped';
      }
      if (state.activeCompressJob) stopCompressItem(state.activeCompressJob);
      renderCompressQueue();
    });
    $('cmp-btn-trash-sources')?.addEventListener('click', async () => {
      const targets = state.compressQueue.filter(i =>
        i.status === 'done'
        && !i.sourceTrashed
        && i.outputPath
        && i.filepath
        && i.outputPath !== i.filepath
        && window.electronAPI?.fsExists?.(i.filepath)
      );
      if (!targets.length) return;
      const res = await window.electronAPI?.trashFilesWithConfirm?.(targets.map(t => t.filepath));
      if (res?.trashedPaths?.length) {
        const trashedSet = new Set(res.trashedPaths);
        for (const it of state.compressQueue) {
          if (trashedSet.has(it.filepath)) it.sourceTrashed = true;
        }
        renderCompressQueue();
        toast(`🗑️ 已将 ${res.trashedPaths.length} 个原视频移入系统回收站（共释放 ${formatBytes(res.freedBytes)}，可随时还原）`, 'success', 5500);
      } else if (res && !res.canceled && res.error) {
        toast(`清理失败：${res.error}`, 'error');
      }
    });
    $('cmp-btn-clear-done').addEventListener('click', () => {
      state.compressQueue = state.compressQueue.filter(i => i.status !== 'done');
      renderCompressQueue();
    });

    // 压缩队列卡片操作
    $('cmp-queue-list').addEventListener('click', async e => {
      const btn = e.target.closest('[data-caction]');
      if (!btn) return;
      const item = state.compressQueue.find(x => x.id === btn.dataset.id);
      if (!item) return;
      const act = btn.dataset.caction;
      if (act === 'start') {
        item.status = 'pending';
        item.error = '';
        if (state.activeCompressJob) {
          renderCompressQueue();
          toast('已加入等待队列，当前任务结束后自动开始', 'info');
        } else {
          startCompressItem(item);
        }
      } else if (act === 'stop') {
        stopCompressItem(item);
      } else if (act === 'remove') {
        if (state.activeCompressJob === item) await stopCompressItem(item);
        state.compressQueue = state.compressQueue.filter(x => x.id !== item.id);
        renderCompressQueue();
      } else if (act === 'play' && item.outputPath) {
        window.electronAPI?.openPath?.(item.outputPath);
      } else if (act === 'reveal') {
        const target = item.outputPath || item.filepath;
        if (target && window.electronAPI?.fsExists?.(target)) window.electronAPI.showItemInFolder(target);
      } else if (act === 'preview') {
        if (item.previewing) return;
        item.previewing = true;
        item.previewResult = null;
        renderCompressQueue();
        try {
          const res = await api('video/compress-preview', {
            filepath: item.filepath,
            mode: state.prefs.cmpMode,
            quality_tier: state.prefs.cmpQualityTier,
            target_size_mb: Number(state.prefs.cmpTargetMb) || 25,
            max_height: Number(state.prefs.cmpMaxHeight) || 0,
            use_gpu: !!state.prefs.cmpUseGpu,
            sample_sec: 8,
          });
          item.previewResult = res;
          toast(`👁️ 8 秒样片已就绪：整片预计约 ${formatBytes(res.est_full_size)}，点击「播放 8 秒样片」可先验画质`, 'success', 5500);
        } catch (err) {
          toast(`试压失败：${err.message}`, 'error', 5500);
        } finally {
          item.previewing = false;
          renderCompressQueue();
        }
      } else if (act === 'play-preview' && item.previewResult?.sample_path) {
        window.electronAPI?.openPath?.(item.previewResult.sample_path);
      } else if (act === 'trash-source') {
        if (!item.filepath || item.filepath === item.outputPath) return;
        const r = await window.electronAPI?.trashFileWithConfirm?.(item.filepath);
        if (r?.trashed) {
          item.sourceTrashed = true;
          renderCompressQueue();
          toast(`🗑️ 已将原视频移入系统回收站（释放 ${formatBytes(r.freedBytes || item.inputSize)}，可随时还原）`, 'success', 4800);
        } else if (r && !r.canceled && r.error) {
          toast(`移入回收站失败：${r.error}`, 'error');
        }
      }
    });
  }

  async function refreshDiskSpaceBadges() {
    const paint = async (badgeId, dirPath) => {
      const el = $(badgeId);
      if (!el) return;
      try {
        const r = await api('video/disk-space', { dir: dirPath || '' });
        if (r && r.ok && r.free_bytes >= 0) {
          const low = r.free_bytes < 3 * 1024 * 1024 * 1024;
          el.textContent = `💾 剩余 ${formatBytes(r.free_bytes)}`;
          el.classList.toggle('warn', low);
          el.style.display = '';
        } else {
          el.style.display = 'none';
        }
      } catch {
        el.style.display = 'none';
      }
    };
    await Promise.all([
      paint('dl-dir-free', state.prefs.outputDir || ''),
      paint('cmp-dir-free', state.prefs.cmpOutputDir || state.prefs.outputDir || ''),
    ]);
  }

  async function runQuickNetCheck() {
    const banner = $('dl-net-hint-banner');
    const textEl = $('dl-net-hint-text');
    if (!banner || !textEl) return null;
    try {
      const res = await api('video/quick-net-check', {});
      if (res && res.youtube_ok === false) {
        const safeCheckProxy = maskProxyDisplay(res.proxy || '');
        textEl.textContent = safeCheckProxy
          ? `🌐 已检测到代理 ${safeCheckProxy}，但当前无法连接 YouTube，请检查代理节点是否正常`
          : '🌐 当前为直连模式且无法直接访问 YouTube；若所在网络需要代理，可点「⚙ 代理设置」开启代理';
        banner.style.display = 'flex';
      } else {
        banner.style.display = 'none';
      }
      return res;
    } catch {
      return null;
    }
  }

  // ==================== 初始化 ====================
  async function init() {
    loadPrefs();
    if (!state.prefs.outputDir) {
      try {
        const defDir = await window.electronAPI?.getDownloadsPath?.();
        if (defDir) {
          state.prefs.outputDir = defDir;
          savePrefs();
        }
      } catch { }
    }
    syncPrefsToUI();
    bindEvents();
    renderQueue();
    renderHistory();
    renderCompressQueue();

    if (window.electronAPI?.onVideoDownloadProgress) {
      window.electronAPI.onVideoDownloadProgress(handleProgressEvent);
    }
    if (window.electronAPI?.onVideoCompressProgress) {
      window.electronAPI.onVideoCompressProgress(handleCompressProgress);
    }

    await Promise.all([loadNetSettings(false), loadEngineInfo(), refreshDiskSpaceBadges()]);
    setTimeout(() => { runQuickNetCheck().catch(() => {}); }, 1200);
  }

  window._vkdBridge = {
    state,
    api,
    toast,
    formatDuration,
    formatBytes,
    escapeHtml,
    sanitizeThumbUrl,
    isSafePublicHttpUrl,
    extractUrls,
    hasActiveUrlInQueue,
    createTaskFromEntry,
    renderQueue,
    pumpQueue,
    switchView,
    switchMainPanel,
    updateLiveIndicators,
    handleAnalyzeOrInstant,
    loadEngineInfo,
    loadNetSettings,
    openDrawer,
    runQuickNetCheck,
    enqueueCompressFiles,
  };

  window.DownloaderPro = {
    getState: () => ({
      panel: state.panel,
      uiMode: state.prefs.uiMode,
      queueCount: state.queue.length,
      historyCount: state.history.length,
      compressCount: state.compressQueue.length,
      prefs: { ...state.prefs },
    }),
    openSettings: openDrawer,
    openGuide: (topic = 'overview') => window._vkdOpenGuide?.(topic),
    switchPanel: switchMainPanel,
    setUiMode: mode => applyUiMode(mode, { persist: false }),
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
