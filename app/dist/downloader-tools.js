'use strict';
/**
 * VideoKit Downloader 扩展模块：
 * - 播放列表勾选弹窗（搜索、按区间选、全选/反选）
 * - 剪贴板视频链接自动嗅探（默认关闭，仅内存匹配视频网站链接，不落盘不上传）
 * - 一键环境与网络体检 + 取消登录 + 清空去重归档
 * - 小丸风格实用工具箱（硬字幕烧录、无损秒转 MP4、提取音频 / 去除原声）
 */
(function () {
  const $ = id => document.getElementById(id);
  const ALLOWED_VIDEO_DOMAINS = [
    'youtube.com', 'youtu.be', 'facebook.com', 'fb.watch', 'fb.com',
    'instagram.com', 'instagr.am', 'tiktok.com', 'douyin.com',
    'bilibili.com', 'b23.tv', 'x.com', 'twitter.com',
    'fxtwitter.com', 'vxtwitter.com', 'fixupx.com',
    'xiaohongshu.com', 'xhslink.com', 'threads.net', 'threads.com',
    'vimeo.com', 'reddit.com', 'redd.it', 'twitch.tv', 'pinterest.com', 'pin.it',
  ];
  function isAllowedVideoHostUrl(raw) {
    try {
      const u = new URL(String(raw || '').trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
      if (u.username || u.password) return false;
      const h = u.hostname.toLowerCase().replace(/\.+$/, '');
      return ALLOWED_VIDEO_DOMAINS.some(d => h === d || h.endsWith('.' + d));
    } catch { return false; }
  }

  function boot() {
    const B = window._vkdBridge;
    if (!B) return;

    // ==================== 1. 播放列表勾选弹窗（含 Shorts 过滤 / 子文件夹 / 一键追更） ====================
    let plEntries = [];
    let plSelected = new Set();
    let plSingleVideoUrl = '';
    let plTitle = '';
    let plSourceUrl = '';

    function isShortEntry(entry) {
      const dur = Number(entry?.duration) || 0;
      const u = String(entry?.webpage_url || entry?.url || '');
      return (dur > 0 && dur < 60) || /\/shorts\//i.test(u);
    }

    function getVisiblePlaylistIndices() {
      const q = ($('pl-search')?.value || '').trim().toLowerCase();
      const hideShorts = !!$('pl-hide-shorts')?.checked;
      const out = [];
      for (let idx = 0; idx < plEntries.length; idx++) {
        const entry = plEntries[idx];
        const title = entry.title || entry.url || `视频 #${idx + 1}`;
        if (q && !title.toLowerCase().includes(q)) continue;
        if (hideShorts && isShortEntry(entry)) continue;
        out.push(idx);
      }
      return out;
    }

    function renderPlaylistRows() {
      const visible = getVisiblePlaylistIndices();
      const visibleSet = new Set(visible);
      const list = $('pl-list');
      list.innerHTML = visible.map(idx => {
        const entry = plEntries[idx];
        const title = entry.title || entry.url || `视频 #${idx + 1}`;
        const checked = plSelected.has(idx) ? 'checked' : '';
        const dur = B.formatDuration(entry.duration);
        const shortTag = isShortEntry(entry) ? '<span class="vkd-chip">Shorts</span>' : '';
        return `
          <label class="vkd-pl-row">
            <input type="checkbox" data-pl-idx="${idx}" ${checked}>
            <span class="vkd-pl-idx">#${idx + 1}</span>
            <span class="vkd-pl-title" title="${B.escapeHtml(title)}">${B.escapeHtml(title)}</span>
            ${shortTag}
            ${dur ? `<span class="vkd-pl-dur">${B.escapeHtml(dur)}</span>` : ''}
          </label>
        `;
      }).join('') || '<div class="vkd-empty" style="min-height:120px;"><div class="vkd-empty-desc">当前筛选条件下没有匹配的视频</div></div>';
      const activeSelected = [...plSelected].filter(i => visibleSet.has(i)).length;
      const hiddenNote = visible.length < plEntries.length ? `（已筛选显示 ${visible.length}/${plEntries.length}）` : '';
      $('pl-selected-count').textContent = `已选 ${activeSelected} 个${hiddenNote}`;
      $('pl-btn-queue').disabled = activeSelected === 0;
      $('pl-btn-download').disabled = activeSelected === 0;
    }

    function closePlaylistModal() {
      $('dl-playlist-backdrop').style.display = 'none';
      plEntries = [];
      plSelected.clear();
      plSingleVideoUrl = '';
      plTitle = '';
      plSourceUrl = '';
    }
    window._vkdClosePlaylistModal = closePlaylistModal;

    window._vkdOpenPlaylistModal = (title, entries, meta = {}) => {
      plEntries = Array.isArray(entries) ? entries : [];
      plSelected = new Set(plEntries.map((_, i) => i));
      plSingleVideoUrl = String(meta?.singleVideoUrl || '');
      plTitle = String(title || '播放列表').trim();
      plSourceUrl = String(meta?.sourceUrl || '').trim();
      const singleBtn = $('pl-btn-single-only');
      if (singleBtn) singleBtn.style.display = plSingleVideoUrl ? '' : 'none';
      const subBtn = $('pl-btn-subscribe');
      if (subBtn) subBtn.style.display = plSourceUrl ? '' : 'none';
      $('pl-modal-title').textContent = `📋 ${plTitle}（共 ${plEntries.length} 个视频）`;
      const subEl = $('pl-modal-sub');
      if (subEl) {
        subEl.textContent = meta && meta.truncated
          ? `为防超大频道/列表卡死，已自动加载最新 ${plEntries.length} 条（可在「设置 → 解析上限」调整）；支持隐藏 Shorts、自动建子文件夹或收藏追更`
          : '勾选需要下载的视频，支持按关键词/隐藏 Shorts 筛选或自动建立同名子文件夹';
      }
      $('pl-search').value = '';
      if ($('pl-hide-shorts')) $('pl-hide-shorts').checked = false;
      if ($('pl-use-subfolder')) $('pl-use-subfolder').checked = true;
      $('pl-range-from').value = '1';
      $('pl-range-to').value = String(Math.min(20, plEntries.length));
      $('pl-range-to').max = String(plEntries.length);
      $('pl-range-from').max = String(plEntries.length);
      renderPlaylistRows();
      $('dl-playlist-backdrop').style.display = 'flex';
    };

    $('pl-btn-single-only')?.addEventListener('click', () => {
      const target = plSingleVideoUrl;
      if (!target) return;
      closePlaylistModal();
      const input = $('dl-url-input');
      if (input) input.value = target;
      B.handleAnalyzeOrInstant(false, { singleOnly: true });
    });

    $('pl-btn-subscribe')?.addEventListener('click', async () => {
      if (!plSourceUrl) return;
      try {
        const res = await B.api('video/subscriptions', {
          action: 'add',
          url: plSourceUrl,
          title: plTitle || plSourceUrl,
          hide_shorts: !!$('pl-hide-shorts')?.checked,
          use_subfolder: !!$('pl-use-subfolder')?.checked,
          seen_ids: plEntries.map(e => e.id).filter(Boolean),
        });
        renderSubsList(res.items || []);
        B.toast(res.existed ? `「${plTitle}」已在追更清单中` : `⭐ 已收藏「${plTitle}」到频道追更，后续点「查新」只下新视频`, 'success', 4500);
      } catch (err) {
        B.toast(`收藏失败：${err.message}`, 'error');
      }
    });

    $('pl-btn-close').addEventListener('click', closePlaylistModal);
    $('dl-playlist-backdrop').addEventListener('click', e => {
      if (e.target === $('dl-playlist-backdrop')) closePlaylistModal();
    });
    $('pl-search').addEventListener('input', renderPlaylistRows);
    $('pl-hide-shorts')?.addEventListener('change', renderPlaylistRows);
    $('pl-list').addEventListener('change', e => {
      const cb = e.target.closest('input[data-pl-idx]');
      if (!cb) return;
      const idx = Number(cb.dataset.plIdx);
      if (cb.checked) plSelected.add(idx);
      else plSelected.delete(idx);
      const visibleSet = new Set(getVisiblePlaylistIndices());
      const activeSelected = [...plSelected].filter(i => visibleSet.has(i)).length;
      $('pl-selected-count').textContent = `已选 ${activeSelected} 个`;
      $('pl-btn-queue').disabled = activeSelected === 0;
      $('pl-btn-download').disabled = activeSelected === 0;
    });
    $('pl-apply-range').addEventListener('click', () => {
      const from = Math.max(1, parseInt($('pl-range-from').value, 10) || 1);
      const to = Math.min(plEntries.length, parseInt($('pl-range-to').value, 10) || plEntries.length);
      const visibleSet = new Set(getVisiblePlaylistIndices());
      plSelected.clear();
      for (let i = Math.min(from, to) - 1; i <= Math.max(from, to) - 1; i++) {
        if (i >= 0 && i < plEntries.length && visibleSet.has(i)) plSelected.add(i);
      }
      renderPlaylistRows();
    });
    $('pl-select-all').addEventListener('click', () => {
      plSelected = new Set(getVisiblePlaylistIndices());
      renderPlaylistRows();
    });
    $('pl-invert').addEventListener('click', () => {
      const visible = getVisiblePlaylistIndices();
      const next = new Set();
      for (const i of visible) { if (!plSelected.has(i)) next.add(i); }
      plSelected = next;
      renderPlaylistRows();
    });

    function commitPlaylistSelection(startImmediately) {
      const visibleSet = new Set(getVisiblePlaylistIndices());
      const picked = [...plSelected].filter(i => visibleSet.has(i)).sort((a, b) => a - b).map(i => plEntries[i]).filter(Boolean);
      if (!picked.length) return;
      const subFolder = ($('pl-use-subfolder')?.checked && plTitle && plTitle !== '播放列表') ? plTitle : '';
      let added = 0;
      for (let i = picked.length - 1; i >= 0; i--) {
        const u = picked[i].webpage_url || picked[i].url;
        if (B.hasActiveUrlInQueue?.(u)) continue;
        B.state.queue.unshift(B.createTaskFromEntry(picked[i], { subFolder }));
        added++;
      }
      closePlaylistModal();
      B.switchView('queue');
      B.renderQueue();
      const folderTip = subFolder ? `（将归类至「${subFolder}」子目录）` : '';
      B.toast(added > 0 ? `已加入 ${added} 个播放列表视频${folderTip}` : '所选视频均已在下载队列中', added > 0 ? 'success' : 'info');
      if (startImmediately && added > 0) B.pumpQueue();
    }
    $('pl-btn-queue').addEventListener('click', () => commitPlaylistSelection(false));
    $('pl-btn-download').addEventListener('click', () => commitPlaylistSelection(true));

    // ==================== 1.5 YouTube 章节勾选与一键拆分弹窗 ====================
    let chTargetItem = null;
    let chSelected = new Set();

    function formatChapterStamp(sec) {
      const s = Math.max(0, Math.round(Number(sec) || 0));
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = s % 60;
      return h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }

    function renderChapterRows() {
      const chapters = chTargetItem?.chapters || [];
      const q = ($('ch-search')?.value || '').trim().toLowerCase();
      const list = $('ch-list');
      if (!list) return;
      list.innerHTML = chapters.map((ch, idx) => {
        const title = ch.title || `章节 ${idx + 1}`;
        if (q && !title.toLowerCase().includes(q)) return '';
        const checked = chSelected.has(idx) ? 'checked' : '';
        const span = `${formatChapterStamp(ch.start)} ~ ${formatChapterStamp(ch.end)}`;
        return `
          <label class="vkd-pl-row">
            <input type="checkbox" data-ch-idx="${idx}" ${checked}>
            <span class="vkd-pl-idx">#${idx + 1}</span>
            <span class="vkd-pl-title" title="${B.escapeHtml(title)}">${B.escapeHtml(title)}</span>
            <span class="vkd-pl-dur">${B.escapeHtml(span)}</span>
          </label>
        `;
      }).join('');
      if ($('ch-selected-count')) $('ch-selected-count').textContent = `已选 ${chSelected.size} / ${chapters.length} 章`;
      if ($('ch-btn-download-picked')) $('ch-btn-download-picked').disabled = chSelected.size === 0;
    }

    function closeChaptersModal() {
      if ($('dl-chapters-backdrop')) $('dl-chapters-backdrop').style.display = 'none';
      chTargetItem = null;
      chSelected.clear();
    }
    window._vkdCloseChaptersModal = closeChaptersModal;

    window._vkdOpenChaptersModal = (item) => {
      if (!item || !Array.isArray(item.chapters) || !item.chapters.length) return;
      chTargetItem = item;
      chSelected = new Set(item.chapters.map((_, i) => i));
      if ($('ch-modal-title')) $('ch-modal-title').textContent = `📑 ${item.title || '视频章节'}（共 ${item.chapters.length} 章）`;
      if ($('ch-search')) $('ch-search').value = '';
      renderChapterRows();
      if ($('dl-chapters-backdrop')) $('dl-chapters-backdrop').style.display = 'flex';
    };

    $('ch-btn-close')?.addEventListener('click', closeChaptersModal);
    $('dl-chapters-backdrop')?.addEventListener('click', e => {
      if (e.target === $('dl-chapters-backdrop')) closeChaptersModal();
    });
    $('ch-search')?.addEventListener('input', renderChapterRows);
    $('ch-list')?.addEventListener('change', e => {
      const cb = e.target.closest('input[data-ch-idx]');
      if (!cb) return;
      const idx = Number(cb.dataset.chIdx);
      if (cb.checked) chSelected.add(idx);
      else chSelected.delete(idx);
      const total = chTargetItem?.chapters?.length || 0;
      if ($('ch-selected-count')) $('ch-selected-count').textContent = `已选 ${chSelected.size} / ${total} 章`;
      if ($('ch-btn-download-picked')) $('ch-btn-download-picked').disabled = chSelected.size === 0;
    });
    $('ch-select-all')?.addEventListener('click', () => {
      chSelected = new Set((chTargetItem?.chapters || []).map((_, i) => i));
      renderChapterRows();
    });
    $('ch-invert')?.addEventListener('click', () => {
      const next = new Set();
      (chTargetItem?.chapters || []).forEach((_, i) => { if (!chSelected.has(i)) next.add(i); });
      chSelected = next;
      renderChapterRows();
    });
    $('ch-btn-split-all')?.addEventListener('click', () => {
      if (!chTargetItem) return;
      chTargetItem.splitChapters = true;
      chTargetItem.sectionStart = '';
      chTargetItem.sectionEnd = '';
      const target = chTargetItem;
      closeChaptersModal();
      B.renderQueue();
      B.toast(`📑 已设为「按章节拆分为独立文件」，正在开始下载…`, 'success', 4000);
      if (target.status === 'pending') B.pumpQueue();
    });
    $('ch-btn-download-picked')?.addEventListener('click', () => {
      if (!chTargetItem) return;
      const picked = [...chSelected].sort((a, b) => a - b).map(i => chTargetItem.chapters[i]).filter(Boolean);
      if (!picked.length) return;
      const base = chTargetItem;
      const folder = picked.length >= 2 ? (base.title || '视频章节') : (base.subFolder || '');
      for (let i = picked.length - 1; i >= 0; i--) {
        const ch = picked[i];
        const task = B.createTaskFromEntry({
          url: base.url,
          webpage_url: base.url,
          title: `${String(ch.index).padStart(2, '0')} - ${ch.title} (${base.title})`,
          uploader: base.uploader,
          duration: Math.max(1, Math.round(ch.end - ch.start)),
          thumbnail: base.thumbnail,
          platform: base.platform,
        }, {
          audioOnly: base.audioOnly,
          subtitleOnly: false,
          sectionStart: formatChapterStamp(ch.start),
          sectionEnd: formatChapterStamp(ch.end),
          customTitle: `${String(ch.index).padStart(2, '0')} - ${ch.title}`,
          subFolder: folder,
        });
        task.quality = base.quality;
        task.ext = base.ext;
        task.audioFormatId = base.audioFormatId || '';
        B.state.queue.unshift(task);
      }
      // 移除原整片占位任务，避免重复下整片
      B.state.queue = B.state.queue.filter(q => q.id !== base.id);
      closeChaptersModal();
      B.renderQueue();
      B.pumpQueue();
      B.toast(`✂️ 已按所选 ${picked.length} 个章节加入队列并开始下载`, 'success', 4000);
    });

    // ==================== 2. 剪贴板智能监听（弹浮条 / 静默自动入队 / 捕获即开下） ====================
    let lastClipSig = '';
    let capturedClipUrls = [];
    try {
      const initClip = window.electronAPI?.readClipboardText?.() || '';
      const initUrls = B.extractUrls(initClip).filter(isAllowedVideoHostUrl);
      if (initUrls.length) lastClipSig = initUrls.join('\n');
    } catch { }

    setInterval(() => {
      if (!B.state.prefs.clipWatch) return;
      const txt = window.electronAPI?.readClipboardText?.() || '';
      const urls = B.extractUrls(txt).filter(isAllowedVideoHostUrl);
      if (!urls.length) return;
      const sig = urls.join('\n');
      if (sig === lastClipSig) return;
      lastClipSig = sig;
      const freshUrls = urls.filter(u => !B.hasActiveUrlInQueue?.(u));
      if (!freshUrls.length) return;

      const mode = B.state.prefs.clipMode || 'banner';
      if (mode === 'auto_queue' || mode === 'auto_download') {
        for (const u of freshUrls) {
          B.state.queue.unshift(B.createTaskFromEntry({ url: u, title: u }));
        }
        B.renderQueue();
        if (mode === 'auto_download') B.pumpQueue();
        const tip = mode === 'auto_download'
          ? `⚡ 剪贴板捕获 ${freshUrls.length} 条链接，已自动开始高速下载`
          : `📥 剪贴板捕获 ${freshUrls.length} 条链接，已静默加入队列`;
        B.toast(tip, 'success', 3600);
        if (!document.hasFocus()) {
          window.electronAPI?.notifyDownloadDone?.({
            title: '视频工具箱 · 剪贴板已捕获',
            body: tip,
          });
        }
        return;
      }

      capturedClipUrls = freshUrls;
      const preview = freshUrls.length > 1 ? `${freshUrls[0]} 等 ${freshUrls.length} 条链接` : freshUrls[0];
      $('dl-clip-url').textContent = `📋 捕获到视频链接：${preview}`;
      $('dl-clip-banner').style.display = 'flex';
      if (!document.hasFocus()) {
        window.electronAPI?.notifyDownloadDone?.({
          title: '视频工具箱 · 检测到视频链接',
          body: `已捕获 ${freshUrls.length} 条视频链接，点击窗口一键解析或极速下载`,
        });
      }
    }, 1000);

    function consumeClipBanner(instant) {
      if (!capturedClipUrls.length) return;
      const list = [...capturedClipUrls];
      capturedClipUrls = [];
      $('dl-clip-banner').style.display = 'none';
      B.switchMainPanel('download');
      $('dl-url-input').value = list.join('\n');
      B.handleAnalyzeOrInstant(instant);
    }
    $('dl-clip-play')?.addEventListener('click', () => {
      if (!capturedClipUrls.length) return;
      const list = [...capturedClipUrls];
      capturedClipUrls = [];
      $('dl-clip-banner').style.display = 'none';
      window._vkdPlayer?.addUrls?.(list, { playFirst: true });
    });
    $('dl-clip-analyze').addEventListener('click', () => consumeClipBanner(false));
    $('dl-clip-instant').addEventListener('click', () => consumeClipBanner(true));
    $('dl-clip-dismiss').addEventListener('click', () => { $('dl-clip-banner').style.display = 'none'; });

    // ==================== 2.2 频道 / 播放列表「📌 频道追更」 ====================
    let subsItems = [];
    const subsNewCache = new Map(); // subId -> entries[]

    function renderSubsList(items) {
      if (Array.isArray(items)) subsItems = items;
      const badge = $('dl-subs-badge');
      if (badge) badge.textContent = String(subsItems.length);
      const list = $('dl-subs-list');
      const empty = $('dl-subs-empty');
      if (!list || !empty) return;
      if (!subsItems.length) {
        list.innerHTML = '';
        empty.style.display = 'flex';
        return;
      }
      empty.style.display = 'none';
      list.innerHTML = subsItems.map(sub => {
        const fresh = subsNewCache.get(sub.id) || [];
        const newCount = fresh.length || sub.last_new_count || 0;
        const checkedStr = sub.last_checked_at
          ? `上次查新：${new Date(sub.last_checked_at).toLocaleString('zh-CN', { hour12: false })}`
          : '尚未查新';
        return `
          <div class="vkd-sub-card ${newCount > 0 ? 'has-new' : ''}" data-sub-id="${B.escapeHtml(sub.id)}">
            <div class="vkd-card-body">
              <div class="vkd-card-title-row">
                <span class="vkd-platform-tag vkd-platform-${B.escapeHtml(sub.platform || 'other')}" style="position:static;">${B.escapeHtml((sub.platform || 'other').toUpperCase())}</span>
                <div class="vkd-card-title" title="${B.escapeHtml(sub.title)}">${B.escapeHtml(sub.title)}</div>
                ${newCount > 0 ? `<span class="vkd-sub-new-badge">发现 ${newCount} 个新视频</span>` : ''}
              </div>
              <div class="vkd-sub-url" title="${B.escapeHtml(sub.url)}">${B.escapeHtml(sub.url)}</div>
              <div class="vkd-card-meta">
                <span>${B.escapeHtml(checkedStr)}</span>
                <span>已归档 ${sub.seen_ids?.length || 0} 条</span>
                <label class="vkd-chip-check"><input type="checkbox" data-sub-toggle="hide_shorts" data-id="${B.escapeHtml(sub.id)}" ${sub.hide_shorts ? 'checked' : ''}><span>隐藏 Shorts</span></label>
                <label class="vkd-chip-check"><input type="checkbox" data-sub-toggle="use_subfolder" data-id="${B.escapeHtml(sub.id)}" ${sub.use_subfolder ? 'checked' : ''}><span>建同名子文件夹</span></label>
              </div>
            </div>
            <div class="vkd-card-actions">
              ${fresh.length > 0 ? `<button class="vkd-btn vkd-btn-primary vkd-btn-sm" data-sact="download-new" data-id="${B.escapeHtml(sub.id)}">⬇️ 下载新视频 (${fresh.length})</button>` : ''}
              ${fresh.length > 0 ? `<button class="vkd-btn vkd-btn-ghost vkd-btn-sm" data-sact="mark-seen" data-id="${B.escapeHtml(sub.id)}" title="标为已读不下载">✓ 已读</button>` : ''}
              <button class="vkd-btn vkd-btn-secondary vkd-btn-sm" data-sact="check" data-id="${B.escapeHtml(sub.id)}">🔄 查新</button>
              <button class="vkd-icon-btn" data-sact="remove" data-id="${B.escapeHtml(sub.id)}" title="取消追更">✕</button>
            </div>
          </div>
        `;
      }).join('');
    }

    async function loadSubscriptions() {
      try {
        const res = await B.api('video/subscriptions', { action: 'list' });
        renderSubsList(res.items || []);
      } catch { }
    }
    window._vkdRefreshSubs = loadSubscriptions;

    async function runSubsCheck(targetId = '') {
      const btnAll = $('sub-btn-check-all');
      if (btnAll) { btnAll.disabled = true; btnAll.textContent = '查新中…'; }
      try {
        const res = await B.api('video/subscriptions', { action: 'check', id: targetId, max_entries: 25 });
        let totalNew = 0;
        let failed = 0;
        for (const r of (res.results || [])) {
          if (r.ok) {
            subsNewCache.set(r.id, r.new_entries || []);
            totalNew += (r.new_entries || []).length;
          } else {
            failed++;
          }
        }
        renderSubsList(res.items || []);
        if (totalNew > 0) {
          B.toast(`🎉 查新完成：发现 ${totalNew} 个新视频，点击「⬇️ 下载新视频」即可一键拉取`, 'success', 5000);
        } else if (failed > 0) {
          B.toast(`查新完成，有 ${failed} 个订阅暂时无法访问（请检查代理或链接）`, 'warning', 4500);
        } else {
          B.toast('✅ 所有追更频道/歌单均已是最新，暂无新视频', 'info', 3500);
        }
      } catch (err) {
        B.toast(`查新失败：${err.message}`, 'error', 5500);
      } finally {
        if (btnAll) { btnAll.disabled = false; btnAll.textContent = '🔄 全部查新'; }
      }
    }

    $('sub-btn-add')?.addEventListener('click', async () => {
      const input = $('sub-add-url');
      const urls = B.extractUrls(input?.value || '');
      if (!urls.length) { B.toast('请先粘贴频道或播放列表链接', 'warning'); return; }
      const btn = $('sub-btn-add');
      btn.disabled = true;
      try {
        const res = await B.api('video/subscriptions', { action: 'add', url: urls[0] });
        if (input) input.value = '';
        renderSubsList(res.items || []);
        B.toast(res.existed ? '该链接已在追更清单中，正在查新…' : '⭐ 已添加追更，正在首次拉取最新视频…', 'info', 3500);
        if (res.item?.id) await runSubsCheck(res.item.id);
      } catch (err) {
        B.toast(`订阅失败：${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    $('sub-btn-check-all')?.addEventListener('click', () => {
      if (!subsItems.length) { B.toast('还没有订阅任何频道或播放列表', 'info'); return; }
      runSubsCheck('');
    });

    $('dl-subs-list')?.addEventListener('change', async e => {
      const cb = e.target.closest('input[data-sub-toggle]');
      if (!cb) return;
      const field = cb.dataset.subToggle;
      try {
        const res = await B.api('video/subscriptions', { action: 'update', id: cb.dataset.id, [field]: cb.checked });
        renderSubsList(res.items || []);
      } catch { }
    });

    $('dl-subs-list')?.addEventListener('click', async e => {
      const btn = e.target.closest('[data-sact]');
      if (!btn) return;
      const act = btn.dataset.sact;
      const id = btn.dataset.id;
      const sub = subsItems.find(s => s.id === id);
      if (act === 'check') {
        await runSubsCheck(id);
      } else if (act === 'remove') {
        try {
          subsNewCache.delete(id);
          const res = await B.api('video/subscriptions', { action: 'remove', id });
          renderSubsList(res.items || []);
          B.toast('已移除追更订阅', 'info');
        } catch (err) { B.toast(`移除失败：${err.message}`, 'error'); }
      } else if (act === 'mark-seen') {
        const fresh = subsNewCache.get(id) || [];
        try {
          const res = await B.api('video/subscriptions', { action: 'mark-seen', id, ids: fresh.map(x => x.id).filter(Boolean) });
          subsNewCache.set(id, []);
          renderSubsList(res.items || []);
          B.toast('已全部标记为已读', 'info');
        } catch (err) { B.toast(`操作失败：${err.message}`, 'error'); }
      } else if (act === 'download-new' && sub) {
        const fresh = subsNewCache.get(id) || [];
        if (!fresh.length) return;
        const folder = sub.use_subfolder ? sub.title : '';
        let added = 0;
        for (let i = fresh.length - 1; i >= 0; i--) {
          const u = fresh[i].webpage_url || fresh[i].url;
          if (B.hasActiveUrlInQueue?.(u)) continue;
          B.state.queue.unshift(B.createTaskFromEntry(fresh[i], { subFolder: folder }));
          added++;
        }
        try {
          const res = await B.api('video/subscriptions', { action: 'mark-seen', id, ids: fresh.map(x => x.id).filter(Boolean) });
          subsNewCache.set(id, []);
          renderSubsList(res.items || []);
        } catch { }
        B.switchView('queue');
        B.renderQueue();
        if (added > 0) {
          B.pumpQueue();
          B.toast(`⬇️ 已将 ${added} 个新视频加入队列并开始下载`, 'success', 4500);
        } else {
          B.toast('这些新视频已在下载队列中', 'info');
        }
      }
    });

    loadSubscriptions();

    // ==================== 2.5 首次启动网络温和提示条 ====================
    $('dl-net-hint-refresh')?.addEventListener('click', async () => {
      const btn = $('dl-net-hint-refresh');
      btn.disabled = true;
      btn.textContent = '检测中…';
      try {
        await B.loadNetSettings?.(true);
        const res = await B.runQuickNetCheck?.();
        if (res && res.youtube_ok) B.toast('✅ 已连通 YouTube，可以流畅高速下载！', 'success');
        else B.toast('仍无法直连 YouTube，请确认您的 VPN/代理已开启', 'warning', 4500);
      } finally {
        btn.disabled = false;
        btn.textContent = '🔄 重新检测';
      }
    });
    $('dl-net-hint-settings')?.addEventListener('click', () => B.openDrawer?.('set-proxy-mode'));
    $('dl-net-hint-close')?.addEventListener('click', () => {
      if ($('dl-net-hint-banner')) $('dl-net-hint-banner').style.display = 'none';
    });

    // ==================== 3. 一键环境与网络体检 + 取消登录 + 清空去重 ====================
    $('set-run-diag').addEventListener('click', async () => {
      const btn = $('set-run-diag');
      const box = $('set-diag-result');
      btn.disabled = true;
      btn.textContent = '体检中…';
      box.innerHTML = '正在并发检测代理、YouTube/FB/IG 连通性、内置组件与磁盘空间…';
      try {
        const res = await B.api('video/diagnostics', { output_dir: B.state.prefs.outputDir || '' });
        const rows = (res.items || []).map(it => `
          <div class="vkd-diag-row">
            <span>${it.ok ? '✅' : '❌'} ${B.escapeHtml(it.name)}</span>
            <span class="vkd-muted">${B.escapeHtml(it.detail)}</span>
          </div>
        `).join('');
        box.innerHTML = `<div class="vkd-diag-verdict">${B.escapeHtml(res.verdict)}</div><div class="vkd-diag-list">${rows}</div>`;
      } catch (err) {
        box.textContent = `体检失败：${err.message}`;
      } finally {
        btn.disabled = false;
        btn.textContent = '立即体检';
      }
    });

    const triggerFinishLogin = async () => {
      const f1 = $('set-login-finish');
      const f2 = $('dl-login-finish-top');
      if (f1) { f1.disabled = true; f1.textContent = '正在提取保存…'; }
      if (f2) { f2.disabled = true; f2.textContent = '正在提取保存…'; }
      try { await B.api('video/site-login', { action: 'finish' }); } catch { }
    };
    const triggerCancelLogin = async () => {
      try { await B.api('video/site-login', { action: 'cancel' }); } catch { }
    };
    $('set-login-finish')?.addEventListener('click', triggerFinishLogin);
    $('dl-login-finish-top')?.addEventListener('click', triggerFinishLogin);
    $('set-login-cancel')?.addEventListener('click', triggerCancelLogin);
    $('dl-login-cancel-top')?.addEventListener('click', triggerCancelLogin);

    $('set-archive-clear').addEventListener('click', async () => {
      try {
        await B.api('video/archive-clear', {});
        if ($('set-archive-count')) $('set-archive-count').textContent = '已记录 0 条';
        B.toast('已清空去重归档记录', 'info');
      } catch (err) {
        B.toast(`清空失败：${err.message}`, 'error');
      }
    });

    $('set-clean-temps')?.addEventListener('click', async () => {
      const btn = $('set-clean-temps');
      btn.disabled = true;
      try {
        const res = await B.api('video/clean-temps', { output_dir: B.state.prefs.outputDir || '' });
        if (res.removed_count > 0) {
          B.toast(`🧹 已清理 ${res.removed_count} 个残留碎片文件（释放 ${B.formatBytes(res.freed_bytes) || '0 KB'}）`, 'success', 4500);
        } else {
          B.toast('✨ 下载目录很干净，没有残留临时碎片', 'info', 3000);
        }
      } catch (err) {
        B.toast(`清理失败：${err.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    });

    // ==================== 3.5 软件版本与 GitHub Releases 更新检查 ====================
    let latestReleaseUrl = '';
    B.api('video/app-info', {}).then(info => {
      const line = $('set-app-ver-line');
      if (line && info) {
        line.textContent = `当前版本 v${info.currentVersion} · 官方发布源 github.com/${info.repo}`;
      }
      if (info?.releasesUrl) latestReleaseUrl = info.releasesUrl;
    }).catch(() => { });

    $('set-app-open-github')?.addEventListener('click', async () => {
      try {
        await B.api('video/open-github-release', { url: latestReleaseUrl || '' });
      } catch (err) {
        B.toast(`打开 GitHub 失败：${err.message}`, 'error');
      }
    });

    $('set-app-update-check')?.addEventListener('click', async () => {
      const btn = $('set-app-update-check');
      const box = $('set-app-update-result');
      if (!btn || !box) return;
      btn.disabled = true;
      btn.textContent = '检查中…';
      box.style.display = 'block';
      box.textContent = '正在连接 GitHub Releases 检查最新版本…';
      try {
        const res = await B.api('video/app-update-check', {});
        if (res.releasePageUrl) latestReleaseUrl = res.releasePageUrl;
        if (res.hasUpdate) {
          const sizeStr = res.zipSize ? ` · ${B.formatBytes(res.zipSize)}` : '';
          const notes = (res.releaseNotes || '').trim().split(/\r?\n/).slice(0, 6).join('\n');
          box.innerHTML = `
            <div class="vkd-diag-verdict">🎉 发现新版本 v${B.escapeHtml(res.latestVersion)}（当前 v${B.escapeHtml(res.currentVersion)}）${B.escapeHtml(sizeStr)}</div>
            ${notes ? `<pre style="margin:6px 0 8px;white-space:pre-wrap;font-family:inherit;font-size:12px;color:#cbd5e1;">${B.escapeHtml(notes)}</pre>` : ''}
            <button id="set-app-download-latest" class="vkd-btn vkd-btn-primary vkd-btn-sm">⬇️ 前往 GitHub 下载新版</button>
          `;
          $('set-app-download-latest')?.addEventListener('click', () => {
            B.api('video/open-github-release', { url: res.releasePageUrl }).catch(e => B.toast(`打开失败：${e.message}`, 'error'));
          });
          B.toast(`发现新版本 v${res.latestVersion}，可在设置中前往 GitHub 下载`, 'success', 4500);
        } else {
          box.textContent = `✅ 当前已是最新版本（v${res.currentVersion}）${res.message ? ' · ' + res.message : ''}`;
        }
      } catch (err) {
        box.textContent = `❌ 检查更新失败：${err.message}`;
      } finally {
        btn.disabled = false;
        btn.textContent = '检查更新';
      }
    });

    // ==================== 4. 小丸风格实用工具箱（含可视化拖动秒切） ====================
    let activeToolJobId = '';
    let lastToolOutput = '';
    let trimFile = '';
    let trimDuration = 0;
    let trimPreviewEndAt = null;
    let trimSegments = [];
    let concatFiles = [];

    function formatPreciseTime(sec) {
      const s = Math.max(0, Number(sec) || 0);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const r = (s % 60).toFixed(1).padStart(4, '0');
      return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${String(m).padStart(2, '0')}:${r}`;
    }

    function parseTimeInput(raw) {
      const txt = String(raw || '').trim().replace(/：/g, ':');
      if (!txt) return NaN;
      if (/^\d+(?:\.\d+)?$/.test(txt)) return parseFloat(txt);
      const parts = txt.split(':').map(Number);
      if (parts.some(n => !Number.isFinite(n) || n < 0)) return NaN;
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      return NaN;
    }

    function setToolUiState(running, text, pct = 0, outputPath = '') {
      B.state.activeToolBusy = running;
      B.state.activeToolPercent = running ? pct : 0;
      B.updateLiveIndicators();
      $('tool-status-text').textContent = text;
      const fill = $('tool-progress-fill');
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      fill.className = 'vkd-progress-fill' + (pct >= 100 && outputPath ? ' done' : '');
      $('tool-btn-stop').style.display = running ? '' : 'none';
      $('tool-btn-play').style.display = !running && outputPath ? '' : 'none';
      $('tool-btn-reveal').style.display = !running && outputPath ? '' : 'none';
      $('tool-sub-run').disabled = running;
      $('tool-remux-run').disabled = running;
      $('tool-audio-run').disabled = running;
      if ($('tool-trim-run')) $('tool-trim-run').disabled = running || !trimFile || trimDuration <= 0;
      if ($('tool-trim-snap')) $('tool-trim-snap').disabled = running || !trimFile || trimDuration <= 0;
      if ($('tool-trim-add-seg')) $('tool-trim-add-seg').disabled = running || !trimFile || trimDuration <= 0;
      if ($('tool-trim-batch-run')) $('tool-trim-batch-run').disabled = running || !trimFile || trimSegments.length === 0;
      if ($('tool-concat-run')) $('tool-concat-run').disabled = running || concatFiles.length < 2;
      if (outputPath) lastToolOutput = outputPath;
    }

    function updateTrimLabels() {
      const startRange = $('tool-trim-start-range');
      const endRange = $('tool-trim-end-range');
      if (!startRange || !endRange) return;
      const s = Number(startRange.value) || 0;
      const e = Number(endRange.value) || 0;
      const sIn = $('tool-trim-start-input');
      const eIn = $('tool-trim-end-input');
      if (sIn && document.activeElement !== sIn) sIn.value = formatPreciseTime(s);
      if (eIn && document.activeElement !== eIn) eIn.value = formatPreciseTime(e);
      const span = Math.max(0, e - s);
      $('tool-trim-dur-label').textContent = trimDuration > 0
        ? `已选 ${formatPreciseTime(span)} / 总 ${formatPreciseTime(trimDuration)}`
        : '片段：未载入';
    }

    function renderTrimSegments() {
      const bar = $('tool-trim-batch-bar');
      const chips = $('tool-trim-batch-chips');
      const runBtn = $('tool-trim-batch-run');
      if (!bar || !chips || !runBtn) return;
      if (!trimSegments.length) {
        bar.style.display = 'none';
        chips.innerHTML = '';
        runBtn.disabled = true;
        return;
      }
      bar.style.display = 'flex';
      chips.innerHTML = trimSegments.map((seg, i) => `
        <span class="vkd-seg-chip" data-seg-jump="${i}" title="点击回看此段区间">
          #${i + 1} ${formatPreciseTime(seg.startSec)}~${formatPreciseTime(seg.endSec)}
          <button type="button" data-seg-del="${i}" title="移除此段">✕</button>
        </span>
      `).join('');
      runBtn.textContent = `✂️ 批量导出 (${trimSegments.length})`;
      runBtn.disabled = !!activeToolJobId || !trimFile;
    }

    function setTrimBound(which, targetSec, { seek = true } = {}) {
      if (trimDuration <= 0) return;
      const startRange = $('tool-trim-start-range');
      const endRange = $('tool-trim-end-range');
      if (!startRange || !endRange) return;
      let val = Number(targetSec);
      if (!Number.isFinite(val)) { updateTrimLabels(); return; }
      if (which === 'start') {
        const endVal = Number(endRange.value) || trimDuration;
        val = Math.max(0, Math.min(val, Math.max(0, endVal - 0.2)));
        startRange.value = val.toFixed(1);
      } else {
        const startVal = Number(startRange.value) || 0;
        val = Math.min(trimDuration, Math.max(val, Math.min(trimDuration, startVal + 0.2)));
        endRange.value = val.toFixed(1);
      }
      trimPreviewEndAt = null;
      if (seek && trimPlayer && Number.isFinite(trimPlayer.duration)) trimPlayer.currentTime = val;
      updateTrimLabels();
    }

    function initTrimDuration(dur) {
      const clean = Number(dur) || 0;
      if (clean <= 0) return;
      trimDuration = clean;
      const startRange = $('tool-trim-start-range');
      const endRange = $('tool-trim-end-range');
      startRange.min = '0';
      startRange.max = clean.toFixed(1);
      startRange.value = '0';
      startRange.disabled = false;
      endRange.min = '0';
      endRange.max = clean.toFixed(1);
      endRange.value = clean.toFixed(1);
      endRange.disabled = false;
      for (const id of [
        'tool-trim-start-input', 'tool-trim-end-input',
        'tool-trim-start-minus', 'tool-trim-start-plus',
        'tool-trim-end-minus', 'tool-trim-end-plus',
        'tool-trim-set-start', 'tool-trim-set-end',
        'tool-trim-preview-seg', 'tool-trim-snap', 'tool-trim-add-seg',
      ]) {
        if ($(id)) $(id).disabled = false;
      }
      $('tool-trim-run').disabled = !!activeToolJobId;
      updateTrimLabels();
      renderTrimSegments();
    }

    async function pickSingleFile(title, extensions) {
      const files = await window.electronAPI?.selectFiles?.({
        title,
        multiple: false,
        filters: [{ name: title, extensions }],
      });
      return Array.isArray(files) && files.length ? files[0] : '';
    }

    function autoMatchSubtitleForVideo(videoPath) {
      try {
        if (!videoPath || !window.electronAPI?.pathDirname || !window.electronAPI?.fsReaddir) return '';
        const dir = window.electronAPI.pathDirname(videoPath);
        const base = window.electronAPI.pathBasename(videoPath);
        const stem = base.replace(/\.[^.]+$/, '');
        if (!stem) return '';
        const entries = window.electronAPI.fsReaddir(dir) || [];
        const subFiles = entries
          .filter(e => e.isFile && /\.(srt|ass|ssa|vtt)$/i.test(e.name))
          .map(e => e.name);
        const stemLower = stem.toLowerCase();
        // 1) 优先精确同名（如 xxx.srt / xxx.ass），2) 次选 yt-dlp 语言后缀（如 xxx.zh-Hans.srt / xxx.en.srt）
        const exact = subFiles.find(n => n.replace(/\.[^.]+$/, '').toLowerCase() === stemLower);
        const prefixed = exact || subFiles.find(n => n.toLowerCase().startsWith(stemLower + '.'));
        if (!prefixed) return '';
        return window.electronAPI.pathJoin(dir, prefixed);
      } catch {
        return '';
      }
    }

    function applySubVideoWithAutoMatch(videoPath, { overwriteSub = false } = {}) {
      if (!videoPath) return;
      $('tool-sub-video').value = videoPath;
      if (overwriteSub || !$('tool-sub-file').value.trim()) {
        const matched = autoMatchSubtitleForVideo(videoPath);
        if (matched) {
          $('tool-sub-file').value = matched;
          const subName = matched.split(/[\\/]/).pop() || matched;
          B.toast(`✨ 已自动匹配同目录字幕：${subName}`, 'success', 3600);
        }
      }
    }

    const VIDEO_EXTS = ['mp4', 'mkv', 'mov', 'webm', 'avi', 'flv', 'm4v', 'ts', 'wmv'];
    $('tool-sub-pick-video').addEventListener('click', async () => {
      const f = await pickSingleFile('选择源视频', VIDEO_EXTS);
      if (f) applySubVideoWithAutoMatch(f, { overwriteSub: true });
    });
    $('tool-sub-pick-file').addEventListener('click', async () => {
      const f = await pickSingleFile('选择字幕文件', ['srt', 'ass', 'ssa', 'vtt']);
      if (f) $('tool-sub-file').value = f;
    });
    $('tool-remux-pick').addEventListener('click', async () => {
      const f = await pickSingleFile('选择待转封装视频', VIDEO_EXTS);
      if (f) $('tool-remux-video').value = f;
    });
    $('tool-audio-pick').addEventListener('click', async () => {
      const f = await pickSingleFile('选择源视频', VIDEO_EXTS);
      if (f) $('tool-audio-video').value = f;
    });

    // 可视化拖动秒切交互
    const trimPlayer = $('tool-trim-player');
    async function loadTrimVideo(f, { fromExternal = false } = {}) {
      if (!f) return;
      trimFile = f;
      trimDuration = 0;
      trimPreviewEndAt = null;
      trimSegments = [];
      renderTrimSegments();
      $('tool-trim-video').value = f;
      const mediaUrl = window.electronAPI?.toFileUrl?.(f) || '';
      if (trimPlayer && mediaUrl) {
        trimPlayer.src = mediaUrl;
        trimPlayer.classList.add('has-src');
        if ($('tool-trim-placeholder')) $('tool-trim-placeholder').style.display = 'none';
      }
      if (fromExternal) {
        B.switchMainPanel('tools');
        $('tool-trim-stage')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        B.toast('✂️ 已载入视频，拖动起点/终点滑块即可秒切片段', 'info', 3500);
      }
      try {
        const meta = await B.api('video/compress-probe', { filepath: f });
        if (meta && meta.duration > 0) initTrimDuration(meta.duration);
      } catch { }
    }
    window._vkdLoadTrimVideo = f => loadTrimVideo(f, { fromExternal: true });

    $('tool-trim-pick')?.addEventListener('click', async () => {
      const f = await pickSingleFile('选择要裁剪的视频', VIDEO_EXTS);
      if (f) await loadTrimVideo(f);
    });

    trimPlayer?.addEventListener('loadedmetadata', () => {
      if (trimDuration <= 0 && Number.isFinite(trimPlayer.duration) && trimPlayer.duration > 0) {
        initTrimDuration(trimPlayer.duration);
      }
    });

    trimPlayer?.addEventListener('timeupdate', () => {
      if (trimPreviewEndAt !== null && trimPlayer.currentTime >= trimPreviewEndAt) {
        trimPlayer.pause();
        trimPreviewEndAt = null;
      }
    });

    $('tool-trim-start-range')?.addEventListener('input', e => setTrimBound('start', e.target.value));
    $('tool-trim-end-range')?.addEventListener('input', e => setTrimBound('end', e.target.value));

    const bindTrimInput = (id, which) => {
      const el = $(id);
      if (!el) return;
      const commit = () => {
        const sec = parseTimeInput(el.value);
        if (Number.isFinite(sec)) setTrimBound(which, sec, { seek: true });
        else updateTrimLabels();
      };
      el.addEventListener('blur', commit);
      el.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); commit(); el.blur(); }
      });
    };
    bindTrimInput('tool-trim-start-input', 'start');
    bindTrimInput('tool-trim-end-input', 'end');

    $('tool-trim-start-minus')?.addEventListener('click', () => setTrimBound('start', (Number($('tool-trim-start-range')?.value) || 0) - 1));
    $('tool-trim-start-plus')?.addEventListener('click', () => setTrimBound('start', (Number($('tool-trim-start-range')?.value) || 0) + 1));
    $('tool-trim-end-minus')?.addEventListener('click', () => setTrimBound('end', (Number($('tool-trim-end-range')?.value) || 0) - 1));
    $('tool-trim-end-plus')?.addEventListener('click', () => setTrimBound('end', (Number($('tool-trim-end-range')?.value) || 0) + 1));

    $('tool-trim-set-start')?.addEventListener('click', () => {
      if (!trimPlayer || trimDuration <= 0) return;
      setTrimBound('start', trimPlayer.currentTime || 0, { seek: false });
    });

    $('tool-trim-set-end')?.addEventListener('click', () => {
      if (!trimPlayer || trimDuration <= 0) return;
      setTrimBound('end', trimPlayer.currentTime || 0, { seek: false });
    });

    // 实用工具页长视频秒切剪辑快捷键：空格 播放/暂停，←/→ 微调 1s（Shift 5s），I 设起点，O 设终点
    document.addEventListener('keydown', e => {
      if (B.state.panel !== 'tools' || !trimPlayer || trimDuration <= 0) return;
      const tag = (document.activeElement?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === 'Space') {
        e.preventDefault();
        if (trimPlayer.paused) trimPlayer.play().catch(() => {});
        else trimPlayer.pause();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        const step = e.shiftKey ? 5 : 1;
        const delta = e.key === 'ArrowLeft' ? -step : step;
        trimPlayer.currentTime = Math.max(0, Math.min(trimDuration, (trimPlayer.currentTime || 0) + delta));
      } else if (e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setTrimBound('start', trimPlayer.currentTime || 0, { seek: false });
        B.toast(`已将起点设为 ${formatPreciseTime(trimPlayer.currentTime || 0)}`, 'info', 1800);
      } else if (e.key === 'o' || e.key === 'O') {
        e.preventDefault();
        setTrimBound('end', trimPlayer.currentTime || 0, { seek: false });
        B.toast(`已将终点设为 ${formatPreciseTime(trimPlayer.currentTime || 0)}`, 'info', 1800);
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        $('tool-trim-snap')?.click();
      } else if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        $('tool-trim-add-seg')?.click();
      }
    });

    $('tool-trim-add-seg')?.addEventListener('click', () => {
      if (!trimFile || trimDuration <= 0) return;
      const s = Number($('tool-trim-start-range')?.value) || 0;
      const e = Number($('tool-trim-end-range')?.value) || 0;
      if (e <= s + 0.1) { B.toast('终点时间必须大于起点时间', 'warning'); return; }
      trimSegments.push({ startSec: s, endSec: e });
      renderTrimSegments();
      B.toast(`➕ 已添加第 ${trimSegments.length} 段切片（${formatPreciseTime(s)} ~ ${formatPreciseTime(e)}）`, 'success', 2400);
    });

    $('tool-trim-batch-chips')?.addEventListener('click', e => {
      const del = e.target.closest('[data-seg-del]');
      if (del) {
        trimSegments.splice(Number(del.dataset.segDel), 1);
        renderTrimSegments();
        return;
      }
      const chip = e.target.closest('[data-seg-jump]');
      if (chip) {
        const seg = trimSegments[Number(chip.dataset.segJump)];
        if (seg) {
          setTrimBound('end', seg.endSec, { seek: false });
          setTrimBound('start', seg.startSec, { seek: true });
        }
      }
    });

    $('tool-trim-batch-clear')?.addEventListener('click', () => {
      trimSegments = [];
      renderTrimSegments();
    });

    $('tool-trim-batch-run')?.addEventListener('click', () => {
      if (!trimFile || !trimSegments.length) return;
      const precise = $('tool-trim-mode')?.value === 'precise';
      runTool('video/tool-trim-batch', {
        filepath: trimFile,
        segments: trimSegments.map(x => ({ start_sec: x.startSec, end_sec: x.endSec })),
        precise,
      }, `✂️ 正在批量导出 ${trimSegments.length} 段片段…`);
    });

    $('tool-trim-snap')?.addEventListener('click', () => {
      if (!trimFile || !trimPlayer) { B.toast('请先载入要截帧的视频', 'warning'); return; }
      const t = Math.max(0, Number(trimPlayer.currentTime) || 0);
      runTool('video/tool-frame', { filepath: trimFile, time_sec: t }, `📸 正在导出 ${formatPreciseTime(t)} 处的高清剧照…`);
    });

    $('tool-trim-preview-seg')?.addEventListener('click', () => {
      if (!trimPlayer || trimDuration <= 0) return;
      const s = Number($('tool-trim-start-range').value) || 0;
      const e = Number($('tool-trim-end-range').value) || trimDuration;
      trimPreviewEndAt = e;
      trimPlayer.currentTime = s;
      trimPlayer.play().catch(() => {});
    });

    $('tool-trim-run')?.addEventListener('click', () => {
      if (!trimFile) { B.toast('请先选择要裁剪的视频文件', 'warning'); return; }
      const s = Number($('tool-trim-start-range').value) || 0;
      const e = Number($('tool-trim-end-range').value) || 0;
      if (e <= s + 0.1) { B.toast('终点时间必须大于起点时间', 'warning'); return; }
      const precise = $('tool-trim-mode')?.value === 'precise';
      runTool('video/tool-trim', {
        filepath: trimFile,
        start_sec: s,
        end_sec: e,
        precise,
      }, precise ? '🎯 正在精准帧切导出片段…' : '⚡ 正在 1 秒无损切出片段…');
    });

    // 无损合并多个视频列表管理
    function renderConcatList() {
      const box = $('tool-concat-list');
      if (!box) return;
      if (!concatFiles.length) {
        box.innerHTML = '<div class="vkd-concat-empty">拖入多个视频文件到这里，或点下方「添加视频」按顺序拼接</div>';
      } else {
        box.innerHTML = concatFiles.map((fp, i) => {
          const name = fp.split(/[\\/]/).pop() || fp;
          return `
            <div class="vkd-concat-row" data-concat-idx="${i}">
              <span class="vkd-concat-idx">#${i + 1}</span>
              <span class="vkd-concat-name" title="${B.escapeHtml(fp)}">${B.escapeHtml(name)}</span>
              <button type="button" class="vkd-concat-mini" data-cact="up" data-idx="${i}" title="上移">↑</button>
              <button type="button" class="vkd-concat-mini" data-cact="down" data-idx="${i}" title="下移">↓</button>
              <button type="button" class="vkd-concat-mini" data-cact="del" data-idx="${i}" title="移除">✕</button>
            </div>
          `;
        }).join('');
      }
      if ($('tool-concat-run')) $('tool-concat-run').disabled = !!activeToolJobId || concatFiles.length < 2;
    }

    function appendConcatFiles(list) {
      const valid = (list || []).filter(p => typeof p === 'string' && p.trim());
      if (!valid.length) return;
      concatFiles.push(...valid);
      renderConcatList();
      B.toast(`已加入 ${valid.length} 个视频到合并列表（共 ${concatFiles.length} 个）`, 'success');
    }

    $('tool-concat-add')?.addEventListener('click', async () => {
      const files = await window.electronAPI?.selectFiles?.({
        title: '选择要按顺序合并的视频（可多选）',
        multiple: true,
        filters: [{ name: '视频文件', extensions: VIDEO_EXTS }],
      });
      if (Array.isArray(files) && files.length) appendConcatFiles(files);
    });
    $('tool-concat-clear')?.addEventListener('click', () => {
      concatFiles = [];
      renderConcatList();
    });
    $('tool-concat-list')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-cact]');
      if (!btn) return;
      const idx = Number(btn.dataset.idx);
      const act = btn.dataset.cact;
      if (act === 'del') {
        concatFiles.splice(idx, 1);
      } else if (act === 'up' && idx > 0) {
        [concatFiles[idx - 1], concatFiles[idx]] = [concatFiles[idx], concatFiles[idx - 1]];
      } else if (act === 'down' && idx < concatFiles.length - 1) {
        [concatFiles[idx], concatFiles[idx + 1]] = [concatFiles[idx + 1], concatFiles[idx]];
      }
      renderConcatList();
    });
    $('tool-concat-run')?.addEventListener('click', () => {
      if (concatFiles.length < 2) { B.toast('请至少添加 2 个视频文件再合并', 'warning'); return; }
      runTool('video/tool-concat', { filepaths: [...concatFiles] }, `🔗 正在合并 ${concatFiles.length} 个视频…`);
    });

    // 实用工具箱分卡片精准拖放路由（绝不抢跳到压缩页！）
    window._vkdHandleToolDrop = (zone, { videos = [], subs = [] } = {}) => {
      if (zone === 'trim') {
        if (videos.length) {
          loadTrimVideo(videos[0]);
          B.toast('✂️ 已载入视频到可视化秒切预览', 'success');
        } else {
          B.toast('请拖入常见视频文件（MP4 / MKV / MOV / WEBM 等）', 'warning');
        }
        return;
      }
      if (zone === 'concat') {
        if (videos.length) appendConcatFiles(videos);
        else B.toast('请拖入要合并的视频文件', 'warning');
        return;
      }
      if (zone === 'sub') {
        if (subs.length && $('tool-sub-file')) $('tool-sub-file').value = subs[0];
        if (videos.length && $('tool-sub-video')) {
          if (subs.length) {
            $('tool-sub-video').value = videos[0];
            B.toast('📝 已自动填入视频与字幕文件', 'success');
          } else {
            applySubVideoWithAutoMatch(videos[0], { overwriteSub: true });
            if (!$('tool-sub-file').value.trim()) B.toast('📝 已填入源视频（可继续拖入 .srt/.ass 字幕）', 'info');
          }
        } else if (subs.length) {
          B.toast('📝 已填入字幕文件', 'info');
        } else {
          B.toast('请拖入视频或字幕文件（.srt / .ass / .vtt）', 'warning');
        }
        return;
      }
      if (zone === 'remux') {
        if (videos.length && $('tool-remux-video')) {
          $('tool-remux-video').value = videos[0];
          B.toast('🔄 已填入待无损转 MP4 视频', 'success');
        } else {
          B.toast('请拖入视频文件', 'warning');
        }
        return;
      }
      if (zone === 'audio') {
        if (videos.length && $('tool-audio-video')) {
          $('tool-audio-video').value = videos[0];
          B.toast('🎵 已填入提取音频 / 静音视频', 'success');
        } else {
          B.toast('请拖入视频文件', 'warning');
        }
        return;
      }
      // 拖在工具页空白区域：多视频自动进合并列表，单视频自动载入顶部秒切预览，字幕填入硬字幕框
      if (subs.length && $('tool-sub-file')) {
        $('tool-sub-file').value = subs[0];
        if (videos.length && $('tool-sub-video')) {
          $('tool-sub-video').value = videos[0];
          B.toast('📝 已填入视频与字幕文件到硬字幕烧录', 'success');
          return;
        }
        B.toast('📝 已填入字幕文件到硬字幕烧录', 'info');
        return;
      }
      if (videos.length >= 2) {
        appendConcatFiles(videos);
      } else if (videos.length === 1) {
        loadTrimVideo(videos[0]);
        B.toast('✂️ 已载入视频到可视化秒切预览（也可直接拖到对应工具卡片上）', 'success');
      } else {
        B.toast('请将视频或字幕文件直接拖到对应工具卡片中', 'warning');
      }
    };

    async function runTool(endpoint, payload, startLabel) {
      if (activeToolJobId) { B.toast('当前已有工具任务正在运行', 'warning'); return; }
      const jobId = `tool_${Date.now()}`;
      activeToolJobId = jobId;
      lastToolOutput = '';
      setToolUiState(true, startLabel, 5, '');
      try {
        const res = await B.api(endpoint, { ...payload, job_id: jobId });
        const sizeLabel = res.output_size ? `（${B.formatBytes(res.output_size)}）` : '';
        setToolUiState(false, `✅ ${res.message}${sizeLabel}：${res.output_path}`, 100, res.output_path);
        B.toast(`✅ ${res.message}`, 'success', 4500);
      } catch (err) {
        const msg = String(err.message || err);
        setToolUiState(false, /已停止/.test(msg) ? '⏹ 已停止处理' : `❌ 处理失败：${msg}`, 0, '');
        if (!/已停止/.test(msg)) B.toast(`处理失败：${msg}`, 'error', 6500);
      } finally {
        activeToolJobId = '';
      }
    }

    $('tool-sub-run').addEventListener('click', () => {
      const video = $('tool-sub-video').value.trim();
      const sub = $('tool-sub-file').value.trim();
      if (!video || !sub) { B.toast('请先选择源视频和字幕文件', 'warning'); return; }
      runTool('video/tool-burn-subs', {
        filepath: video,
        subtitle_path: sub,
        style: $('tool-sub-style')?.value || 'white',
        font_size: Number($('tool-sub-size').value) || 22,
        margin_v: Number($('tool-sub-margin').value) || 28,
      }, '🔥 正在烧录硬字幕…');
    });

    $('tool-remux-run').addEventListener('click', () => {
      const video = $('tool-remux-video').value.trim();
      if (!video) { B.toast('请先选择要转封装的视频文件', 'warning'); return; }
      runTool('video/tool-remux', { filepath: video }, '⚡ 正在无损重封装 MP4…');
    });

    $('tool-audio-run').addEventListener('click', () => {
      const video = $('tool-audio-video').value.trim();
      if (!video) { B.toast('请先选择视频文件', 'warning'); return; }
      const sel = $('tool-audio-mode').value;
      if (sel === 'mute') {
        runTool('video/tool-audio', { filepath: video, action: 'mute' }, '🔇 正在无损去除原声…');
      } else if (sel === 'normalize') {
        runTool('video/tool-audio', { filepath: video, action: 'normalize' }, '🔊 正在广播级响度增强（画面无损）…');
      } else {
        const map = {
          extract_mp3_320: { audio_format: 'mp3', bitrate: '320k' },
          extract_mp3_192: { audio_format: 'mp3', bitrate: '192k' },
          extract_m4a: { audio_format: 'm4a', bitrate: '192k' },
          extract_wav: { audio_format: 'wav', bitrate: '192k' },
        };
        runTool('video/tool-audio', { filepath: video, action: 'extract', ...(map[sel] || {}) }, '🎵 正在提取音频…');
      }
    });

    $('tool-btn-stop').addEventListener('click', async () => {
      if (!activeToolJobId) return;
      try { await B.api('video/tool-cancel', { job_id: activeToolJobId }); } catch { }
    });
    $('tool-btn-play').addEventListener('click', () => {
      if (lastToolOutput) window.electronAPI?.openPath?.(lastToolOutput);
    });
    $('tool-btn-reveal').addEventListener('click', () => {
      if (lastToolOutput) window.electronAPI?.showItemInFolder?.(lastToolOutput);
    });

    if (window.electronAPI?.onVideoToolProgress) {
      window.electronAPI.onVideoToolProgress(data => {
        if (!data || data.jobId !== activeToolJobId) return;
        const sp = data.speed ? ` · ${data.speed}` : '';
        if (data.stage === 'processing') {
          setToolUiState(true, `${data.message || '处理中…'} ${data.percent || 0}%${sp}`, data.percent || 5, '');
        }
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
