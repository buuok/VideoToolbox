'use strict';
/**
 * 视频工具箱 · 独立安全 IPC API 路由器
 * 仅开放健康检查、目录打开、视频下载、智能压缩、5合1工具箱与 GitHub Releases 更新检查接口
 */
const { ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { assertTrustedRenderer } = require('./services/trustedRenderer');
const settingsService = require('./services/settings');
const ytdlpService = require('./services/ytdlp');

function sanitizeErrorMessage(raw) {
    return String(raw || '未知错误')
        .replace(/([a-zA-Z0-9+.-]+:\/\/)([^:@/\s]+(?::[^@/\s]+)?)@/g, '$1***@')
        .replace(/(Bearer\s+|Authorization[:=]\s*)[A-Za-z0-9._-]+/gi, '$1***');
}

async function routeApiCall(endpoint, data = {}) {
    switch (endpoint) {
        case 'health':
            return { status: 'ok', app: 'VideoToolbox', version: '3.3.1' };

        case 'open-folder':
            return await settingsService.openFolder(data.path);

        // ==================== 视频下载 ====================
        case 'video/download-settings': {
            // GET 读取 / POST 保存「网络与登录」设置；同时返回当前实际使用的代理
            const saved = data._method === 'GET' ? settingsService.loadDownloadSettings() : settingsService.saveDownloadSettings(data);
            if (data.refresh_proxy) await ytdlpService.detectLocalProxy({ refresh: true });
            const netInfo = await ytdlpService.networkArgs(saved);
            const siteStatus = require('./services/siteLogin').status();
            const maskedSavedProxy = saved.proxy && saved.proxy !== 'auto' && saved.proxy !== 'none'
                ? ytdlpService.maskProxyUrl(saved.proxy)
                : saved.proxy;
            return {
                ...saved,
                proxy: maskedSavedProxy,
                proxy_has_credentials: !!(saved.proxy && /:\/\/[^@\s]+@/.test(saved.proxy)),
                effective_proxy: netInfo.proxy ? ytdlpService.maskProxyUrl(netInfo.proxy) : '',
                effective_cookies: netInfo.cookies || '',
                site_login: {
                    instagram: siteStatus.instagram,
                    facebook: siteStatus.facebook,
                    youtube: siteStatus.youtube,
                },
            };
        }

        case 'video/site-login': {
            // 打开正版浏览器登录窗口，或导入/取消/清除三站 Cookie
            const siteLogin = require('./services/siteLogin');
            ytdlpService.clearAnalyzedVideos();
            if (data.action === 'finish') return siteLogin.finishLogin();
            if (data.action === 'cancel') return siteLogin.cancelLogin();
            if (data.action === 'logout') return siteLogin.logout(data.site || 'all');
            if (data.action === 'import') {
                const r = siteLogin.importCookies(String(data.text || ''), String(data.site || ''));
                return { imported: r.imported, sites: r.sites, warning: r.warning, instagram: r.instagram, facebook: r.facebook, youtube: r.youtube };
            }
            const netInfo = await ytdlpService.networkArgs(settingsService.loadDownloadSettings());
            const r = await siteLogin.login(String(data.site || ''), { proxy: netInfo.proxy });
            return {
                site: r.site,
                logged_in: r.logged_in,
                cancelled: !!r.cancelled,
                auto_detected: !!r.auto_detected,
                browser: r.browser || '',
                instagram: r.instagram,
                facebook: r.facebook,
                youtube: r.youtube,
            };
        }

        case 'video/detect-browsers':
            return await ytdlpService.detectReadableBrowsers();

        case 'video/diagnostics':
            return await ytdlpService.runDiagnostics(data.output_dir || '');

        case 'video/quick-net-check':
            return await ytdlpService.quickNetworkCheck();

        case 'video/disk-space': {
            const targetDir = (typeof data.dir === 'string' && data.dir.trim())
                ? data.dir.trim()
                : require('./services/outputRoot').defaultOutputRoot();
            if (require('./services/mediaPaths').isUncOrDevicePath(targetDir)) {
                return { ok: false, dir: '', free_bytes: -1, total_bytes: -1 };
            }
            try {
                let probeDir = targetDir;
                while (probeDir && !fs.existsSync(probeDir)) {
                    const parent = path.dirname(probeDir);
                    if (parent === probeDir) break;
                    probeDir = parent;
                }
                if (typeof fs.statfsSync === 'function' && probeDir && fs.existsSync(probeDir)) {
                    const st = fs.statfsSync(probeDir);
                    return {
                        ok: true,
                        dir: targetDir,
                        free_bytes: Number(st.bavail) * Number(st.bsize),
                        total_bytes: Number(st.blocks) * Number(st.bsize),
                    };
                }
            } catch { }
            return { ok: false, dir: targetDir, free_bytes: -1, total_bytes: -1 };
        }

        case 'video/archive-info':
            return ytdlpService.getArchiveStats();

        case 'video/archive-clear':
            return ytdlpService.clearArchive();

        case 'video/clean-temps':
            return ytdlpService.cleanDownloadTempFiles(data.output_dir || '');

        case 'video/save-thumbnail':
            if (!data.url) throw new Error('缺少视频链接');
            return await ytdlpService.saveThumbnail(data.url, { outputDir: data.output_dir || undefined });

        // ==================== 实用工具箱（硬字幕 / 无损转MP4 / 抽音频 / 静音） ====================
        case 'video/tool-cancel':
            return require('./services/mediaToolkit').cancelToolJob(String(data.job_id || ''));

        case 'video/tool-remux': {
            if (!data.filepath) throw new Error('缺少源视频路径');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').remuxToMp4(String(data.filepath), {
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        case 'video/tool-audio': {
            if (!data.filepath) throw new Error('缺少源视频路径');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').extractOrMuteAudio(String(data.filepath), {
                action: data.action || 'extract',
                audioFormat: data.audio_format || 'mp3',
                bitrate: data.bitrate || '192k',
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        case 'video/tool-trim': {
            if (!data.filepath) throw new Error('缺少源视频路径');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').trimVideo(String(data.filepath), {
                startSec: Number(data.start_sec) || 0,
                endSec: Number(data.end_sec) || 0,
                precise: !!data.precise,
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        case 'video/tool-trim-batch': {
            if (!data.filepath) throw new Error('缺少源视频路径');
            if (!Array.isArray(data.segments) || !data.segments.length) throw new Error('缺少待切时间段清单');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').trimBatch(String(data.filepath), data.segments, {
                precise: !!data.precise,
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        case 'video/tool-concat': {
            if (!Array.isArray(data.filepaths) || data.filepaths.length < 2) throw new Error('请至少选择 2 个视频文件');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').concatVideos(data.filepaths, {
                forceReencode: !!data.force_reencode,
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        case 'video/tool-frame': {
            if (!data.filepath) throw new Error('缺少源视频路径');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').captureFrame(String(data.filepath), {
                timeSec: Number(data.time_sec) || 0,
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        case 'video/tool-burn-subs': {
            if (!data.filepath || !data.subtitle_path) throw new Error('请同时选择视频文件和字幕文件');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/mediaToolkit').burnSubtitles(String(data.filepath), String(data.subtitle_path), {
                fontSize: Number(data.font_size) || 22,
                marginV: Number(data.margin_v) || 28,
                style: String(data.style || 'white'),
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: payload => {
                    for (const win of BW.getAllWindows()) {
                        try { if (!win.isDestroyed()) win.webContents.send('video-tool-progress', payload); } catch { }
                    }
                },
            });
        }

        // ==================== 智能视频压缩（内置 FFmpeg + libvmaf） ====================
        case 'video/compress-probe': {
            if (!data.filepath) throw new Error('缺少视频路径');
            return await require('./services/videoCompressor').probeVideo(String(data.filepath));
        }

        case 'video/compress-gpu':
            return await require('./services/videoCompressor').detectGpuEncoders();

        case 'video/compress-cancel':
            return require('./services/videoCompressor').cancelCompression(String(data.job_id || ''));

        case 'video/compress-preview': {
            if (!data.filepath) throw new Error('缺少待试压视频路径');
            return await require('./services/videoCompressor').previewCompressSample(String(data.filepath), {
                mode: data.mode || 'compat',
                qualityTier: data.quality_tier || 'balanced',
                targetSizeMb: Number(data.target_size_mb) || 25,
                maxHeight: Number(data.max_height) || 0,
                useGpu: !!data.use_gpu,
                sampleSec: Number(data.sample_sec) || 8,
            });
        }

        case 'video/compress-start': {
            if (!data.filepath) throw new Error('缺少待压缩视频路径');
            const { BrowserWindow: BW } = require('electron');
            return await require('./services/videoCompressor').compressVideo(String(data.filepath), {
                mode: data.mode || 'compat',
                qualityTier: data.quality_tier || 'balanced',
                smartVmaf: data.smart_vmaf !== false,
                targetSizeMb: Number(data.target_size_mb) || 25,
                maxHeight: Number(data.max_height) || 0,
                useGpu: !!data.use_gpu,
                outputDir: data.output_dir || '',
                jobId: data.job_id || '',
                onProgress: (payload) => {
                    for (const win of BW.getAllWindows()) {
                        try {
                            if (!win.isDestroyed()) win.webContents.send('video-compress-progress', payload);
                        } catch { }
                    }
                },
            });
        }

        case 'video/engine-info':
            return await ytdlpService.getEngineInfo();

        case 'video/engine-update':
            return await ytdlpService.updateEngine();

        case 'video/app-info':
            return require('./services/appUpdater').getAppUpdateInfo();

        case 'video/app-update-check':
            return await require('./services/appUpdater').checkGithubUpdate();

        case 'video/open-github-release': {
            const appUpdater = require('./services/appUpdater');
            const info = appUpdater.getAppUpdateInfo();
            const safeUrl = appUpdater.assertSafeGithubReleaseUrl(data.url || info.releasesUrl, info.repo);
            await require('electron').shell.openExternal(safeUrl);
            return { opened: true, url: safeUrl };
        }

        case 'video/analyze':
            if (!data.url) throw new Error('缺少视频链接');
            return await ytdlpService.analyzeVideo(data.url, {
                maxEntries: data.max_entries !== undefined ? data.max_entries : 50,
                singleOnly: !!data.single_only,
                clientFallback: data.client_fallback !== false,
                forceIpv4: !!data.force_ipv4,
                referer: data.referer || '',
            });

        case 'video/subscriptions': {
            const action = String(data.action || 'list');
            const loaded = settingsService.loadDownloadSubscriptions();
            let items = loaded.items || [];
            if (action === 'list') return { items };
            if (action === 'add') {
                const rawUrl = String(data.url || '').trim();
                if (!/^https?:\/\//i.test(rawUrl)) throw new Error('请输入有效的频道或播放列表链接');
                const url = ytdlpService.assertSafeExternalHttpUrl(rawUrl);
                const existing = items.find(i => i.url === url);
                if (existing) {
                    if (data.title && String(data.title).trim()) existing.title = String(data.title).trim().slice(0, 120);
                    if (Array.isArray(data.seen_ids) && data.seen_ids.length) {
                        existing.seen_ids = [...new Set([...existing.seen_ids, ...data.seen_ids.map(String)])].slice(-600);
                    }
                    const saved = settingsService.saveDownloadSubscriptions(items);
                    return { item: existing, items: saved.items, existed: true };
                }
                const nextItem = {
                    id: crypto.randomUUID(),
                    url,
                    title: String(data.title || '').trim() || url,
                    platform: ytdlpService.detectPlatform(url),
                    hide_shorts: data.hide_shorts !== false,
                    use_subfolder: data.use_subfolder !== false,
                    seen_ids: Array.isArray(data.seen_ids) ? [...new Set(data.seen_ids.map(String))].slice(-600) : [],
                    last_checked_at: 0,
                    last_new_count: 0,
                    created_at: Date.now(),
                };
                items = [nextItem, ...items];
                const saved = settingsService.saveDownloadSubscriptions(items);
                return { item: saved.items[0], items: saved.items, existed: false };
            }
            if (action === 'remove') {
                const id = String(data.id || '');
                items = items.filter(i => i.id !== id);
                return settingsService.saveDownloadSubscriptions(items);
            }
            if (action === 'update') {
                const id = String(data.id || '');
                const target = items.find(i => i.id === id);
                if (!target) throw new Error('未找到对应订阅');
                if (data.title !== undefined) target.title = String(data.title || target.title).trim().slice(0, 120);
                if (data.hide_shorts !== undefined) target.hide_shorts = !!data.hide_shorts;
                if (data.use_subfolder !== undefined) target.use_subfolder = !!data.use_subfolder;
                const saved = settingsService.saveDownloadSubscriptions(items);
                return { item: target, items: saved.items };
            }
            if (action === 'mark-seen') {
                const id = String(data.id || '');
                const target = items.find(i => i.id === id);
                if (!target) throw new Error('未找到对应订阅');
                const ids = Array.isArray(data.ids) ? data.ids.map(String).filter(Boolean) : [];
                target.seen_ids = [...new Set([...(target.seen_ids || []), ...ids])].slice(-600);
                target.last_new_count = 0;
                const saved = settingsService.saveDownloadSubscriptions(items);
                return { item: target, items: saved.items };
            }
            if (action === 'check') {
                const targetId = String(data.id || '');
                const targets = targetId ? items.filter(i => i.id === targetId) : items;
                const archiveSet = new Set();
                try {
                    const af = ytdlpService.archiveFilePath();
                    if (fs.existsSync(af)) {
                        for (const line of fs.readFileSync(af, 'utf8').split(/\r?\n/)) {
                            const parts = line.trim().split(/\s+/);
                            if (parts.length >= 2) archiveSet.add(parts[1]);
                        }
                    }
                } catch { }
                const maxCheck = Math.min(50, Math.max(10, Number(data.max_entries) || 25));
                const results = [];
                for (const sub of targets) {
                    try {
                        const info = await ytdlpService.analyzeVideo(sub.url, { maxEntries: maxCheck, clientFallback: true });
                        const rawEntries = Array.isArray(info.entries) && info.entries.length ? info.entries : [info];
                        const entries = sub.hide_shorts
                            ? rawEntries.filter(e => !(Number(e.duration) > 0 && Number(e.duration) < 60))
                            : rawEntries;
                        if (info.title && info.title !== '播放列表' && (sub.title === sub.url || !sub.title)) {
                            sub.title = String(info.title).slice(0, 120);
                        }
                        const seenSet = new Set(sub.seen_ids || []);
                        const isFirstInit = seenSet.size === 0;
                        const fresh = entries.filter(e => {
                            const eid = String(e.id || '').trim();
                            if (!eid) return false;
                            return !seenSet.has(eid) && !archiveSet.has(eid);
                        });
                        if (isFirstInit && data.seed_only) {
                            sub.seen_ids = [...new Set(entries.map(e => String(e.id || '').trim()).filter(Boolean))].slice(-600);
                            sub.last_new_count = 0;
                        } else {
                            sub.last_new_count = fresh.length;
                        }
                        sub.last_checked_at = Date.now();
                        results.push({
                            id: sub.id,
                            title: sub.title,
                            ok: true,
                            is_first_init: isFirstInit,
                            total_scanned: entries.length,
                            new_entries: (isFirstInit && data.seed_only) ? [] : fresh,
                        });
                    } catch (err) {
                        sub.last_checked_at = Date.now();
                        results.push({
                            id: sub.id,
                            title: sub.title,
                            ok: false,
                            error: ytdlpService.maskProxyUrl(err.message || String(err)),
                            new_entries: [],
                        });
                    }
                }
                const saved = settingsService.saveDownloadSubscriptions(items);
                return { results, items: saved.items };
            }
            throw new Error('不支持的追更操作');
        }

        case 'video/download':
            if (!data.url) throw new Error('缺少视频链接');
            return await ytdlpService.downloadVideo(data.url, {
                quality: data.quality,
                outputDir: data.output_dir || undefined,
                downloadSubtitle: data.download_subtitle,
            });

        case 'video/download-task': {
            if (!data.url) throw new Error('缺少视频链接');
            const { BrowserWindow: BW } = require('electron');
            return await ytdlpService.downloadTask(data.url, {
                outputDir: data.output_dir || undefined,
                audioOnly: !!data.audio_only,
                subtitleOnly: !!data.subtitle_only,
                subOnlyFormat: data.sub_only_format || 'srt_txt',
                ext: data.ext || (data.audio_only ? 'mp3' : 'mp4'),
                quality: data.quality || 'best',
                codecPref: data.codec_pref || 'h264',
                audioLang: data.audio_lang || 'original',
                audioFormatId: data.audio_format_id || '',
                audioBitrate: data.audio_bitrate || '192K',
                subtitles: !!data.subtitles,
                embedSubs: !!data.embed_subs,
                subLang: data.sub_lang || 'zh-Hans',
                concurrency: data.concurrency || 4,
                naming: data.naming || 'title_id',
                subFolder: data.sub_folder || '',
                autoUploaderDir: !!data.auto_uploader_dir,
                sectionStart: data.section_start || '',
                sectionEnd: data.section_end || '',
                customTitle: data.custom_title || '',
                splitChapters: !!data.split_chapters,
                sponsorBlock: data.sponsor_block || '',
                liveFromStart: !!data.live_from_start,
                isLive: !!data.is_live,
                forceIpv4: !!data.force_ipv4,
                referer: data.referer || '',
                useArchive: !!data.use_archive,
                useAria2: !!data.use_aria2,
                limitRate: data.limit_rate || '',
                jobId: data.job_id || '',
                onProgress: (payload) => {
                    for (const win of BW.getAllWindows()) {
                        try {
                            if (!win.isDestroyed()) win.webContents.send('video-download-progress', payload);
                        } catch { /* window closed */ }
                    }
                },
            });
        }

        case 'video/cancel-download':
            return ytdlpService.cancelDownload(data.job_id);

        case 'video/download-batch': {
            if (!data.items || data.items.length === 0) throw new Error('没有要下载的视频');
            const { BrowserWindow: BW } = require('electron');
            return await ytdlpService.downloadBatch(data.items, {
                outputDir: data.output_dir || undefined,
                audioOnly: data.options?.audio_only,
                ext: data.options?.ext,
                quality: data.options?.quality,
                subtitles: data.options?.subtitles,
                subLang: data.options?.sub_lang,
                concurrency: data.options?.concurrency,
                jobId: data.job_id,
                onProgress: (payload) => {
                    for (const win of BW.getAllWindows()) {
                        try {
                            if (!win.isDestroyed()) win.webContents.send('video-download-progress', payload);
                        } catch { }
                    }
                },
            });
        }

        case 'video/download-batch-links': {
            if (!data.urls || data.urls.length === 0) throw new Error('没有要下载的链接');
            const { BrowserWindow: BW } = require('electron');
            const wins = BW.getAllWindows();
            return await ytdlpService.downloadBatchSequential(data.urls, {
                outputDir: data.output_dir || undefined,
                quality: data.quality || 'best',
                ext: data.ext || 'mp4',
                audioOnly: data.audio_only || false,
                outputTemplate: data.output_template || '%(id)s.%(ext)s',
                concurrency: data.concurrency || 4,
                jobId: data.job_id || '',
                onProgress: (index, total, status, message) => {
                    for (const win of wins) {
                        try {
                            win.webContents.send('batch-download-progress', { index, total, status, message });
                        } catch { /* window closed */ }
                    }
                },
            });
        }

        case 'video/recorder-sources':
            return await require('./services/screenRecorder').listCaptureSources(data || {});

        case 'video/recorder-arm':
            return require('./services/screenRecorder').armDisplayCapture(data || {});

        case 'video/recorder-pick-region':
            return await require('./services/screenRecorder').openRegionSelector(data || {});

        case 'video/recorder-start':
            return require('./services/screenRecorder').startStagingSession(data || {});

        case 'video/recorder-finalize':
            return await require('./services/screenRecorder').finalizeStagingSession(data?.session_id || data?.sessionId, data || {});

        case 'video/recorder-recoverable':
            return { sessions: require('./services/screenRecorder').listRecoverableSessions() };

        case 'video/recorder-recover':
            return await require('./services/screenRecorder').recoverStagingSession(data?.session_id || data?.sessionId, data || {});

        case 'video/recorder-discard':
            return await require('./services/screenRecorder').discardStagingSession(data?.session_id || data?.sessionId);

        case 'video/recorder-history':
            return { items: require('./services/screenRecorder').listRecentRecordings() };

        case 'video/recorder-history-remove':
            return require('./services/screenRecorder').removeRecentRecording(data?.filepath || '');

        case 'video/editor-probe':
            return await require('./services/quickVideoEditor').probeEditorVideo(data?.input_path || data?.inputPath || '');

        case 'video/editor-filmstrip':
            return await require('./services/quickVideoEditor').extractFilmstrip(data?.input_path || data?.inputPath || '', data || {});

        case 'video/editor-waveform':
            return await require('./services/quickVideoEditor').extractAudioWaveform(data?.input_path || data?.inputPath || '', data || {});

        case 'video/editor-snapshot':
            return require('./services/quickVideoEditor').saveSnapshotPng(data || {});

        case 'video/editor-cancel':
            return require('./services/quickVideoEditor').cancelEditorJob(data?.job_id || data?.jobId || '');

        case 'video/editor-export': {
            const { BrowserWindow: BW } = require('electron');
            const editor = require('./services/quickVideoEditor');
            return await editor.exportEditedVideo(data || {}, (payload) => {
                for (const win of BW.getAllWindows()) {
                    try {
                        if (!win.isDestroyed()) win.webContents.send('video-editor-progress', payload);
                    } catch { }
                }
            });
        }

        // ==================== 在线流媒体播放器（YouTube / FB / IG 直播） ====================
        case 'video/player-resolve': {
            if (!data.url) throw new Error('缺少视频链接');
            return await require('./services/streamPlayer').resolvePlayerSession(String(data.url), {
                quality: data.quality || 'auto',
                audioFormatId: data.audio_format_id || '',
                audioLang: data.audio_lang || 'original',
                singleOnly: !!data.single_only,
                forceRefresh: !!data.force_refresh,
                forceIpv4: !!data.force_ipv4,
                referer: data.referer || '',
                maxEntries: data.max_entries !== undefined ? data.max_entries : 50,
            });
        }

        case 'video/player-switch': {
            return await require('./services/streamPlayer').switchSessionVariant(String(data.token || ''), {
                url: data.url || '',
                quality: data.quality || 'auto',
                audioFormatId: data.audio_format_id !== undefined ? String(data.audio_format_id) : '',
                audioLang: data.audio_lang || 'original',
            });
        }

        case 'video/player-subtitle': {
            return await require('./services/streamPlayer').resolveSessionSubtitle(
                String(data.token || ''),
                String(data.sub_id || data.subId || '')
            );
        }

        case 'video/player-close': {
            return require('./services/streamPlayer').closeSession(String(data.token || ''));
        }

        default:
            throw new Error(`不支持的接口: ${endpoint}`);
    }
}

function registerApiHandlers() {
    ipcMain.handle('api-call', async (event, endpoint, data = {}) => {
        assertTrustedRenderer(event);
        try {
            const result = await routeApiCall(String(endpoint || ''), data || {});
            return { success: true, data: result };
        } catch (err) {
            const safeMsg = sanitizeErrorMessage(err?.message || String(err));
            console.error(`[API] ${endpoint} error:`, safeMsg);
            return { success: false, error: safeMsg };
        }
    });
}

module.exports = { registerApiHandlers, routeApiCall };
