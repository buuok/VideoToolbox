'use strict';
/**
 * 视频工具箱 · 轻量专业录屏引擎（基于 Electron 33 + Windows WASAPI 系统内录 + 内置 FFmpeg 9.1）
 * 核心特性：
 * - 零额外驱动 / 零 Win32 全局钩子（不触发杀软误报）
 * - 支持全屏/多屏、指定窗口、自定义矩形区域、固定尺寸（含区域跟随鼠标）、仅录音频
 * - 录制中流式落盘暂存（recordings-staging），意外断电/崩溃下次启动可一键恢复为 MP4
 * - 独立安全子窗：全屏框选遮罩（recorder-region）、穿透红框/光标光环/F6 实时画笔（recorder-overlay）、
 *   防录屏穿透浮动控制条（recorder-toolbar，启用 setContentProtection）
 * - 全局热键 F5（围绕鼠标实时局部放大）与 F6（实时屏幕画笔切换）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const { spawn } = require('child_process');
const ffmpegService = require('./ffmpeg');
const settingsService = require('./settings');
const mediaPaths = require('./mediaPaths');
const outputRoot = require('./outputRoot');
const { probeVideo, detectGpuEncoders } = require('./videoCompressor');

const SESSION_ID_RE = /^rec_[0-9A-Za-z_-]{6,48}$/;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const activeSessions = new Map(); // sessionId -> { stream, webmPath, metaPath, meta, bytes }

// 正在进行的录屏权限授权与浮层窗口状态
let pendingDisplaySelection = null; // { sourceId, captureSystemAudio, expiresAt }
let activeRecorderUi = null; // { overlayWin, toolbarWin, cursorTimer, mainWebContents, drawMode, zoomActive, paused, startedAt, pausedAccumMs, pauseStartMs }
let activeRegionWin = null;
let activeCountdownWin = null;

function getStagingDir() {
    const dir = path.join(settingsService.getBackendDir(), 'recordings-staging');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function getHistoryPath() {
    return path.join(settingsService.getBackendDir(), 'recordings_history.json');
}

function resolveFfmpeg() {
    const resolved = ffmpegService.resolveCommand('ffmpeg');
    if (resolved && resolved !== 'ffmpeg') return resolved;
    return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

function assertValidSessionId(sessionId) {
    const id = String(sessionId || '').trim();
    if (!SESSION_ID_RE.test(id)) {
        throw new Error('无效的录屏会话 ID');
    }
    return id;
}

function getStagingPaths(sessionId) {
    const id = assertValidSessionId(sessionId);
    const root = getStagingDir();
    const webmPath = path.resolve(root, `${id}.webm`);
    const metaPath = path.resolve(root, `${id}.meta.json`);
    if (!mediaPaths.isPathInsideDir(webmPath, root) || !mediaPaths.isPathInsideDir(metaPath, root)) {
        throw new Error('安全策略：录屏暂存路径越界');
    }
    return { id, root, webmPath, metaPath };
}

function loadHistory() {
    try {
        const list = JSON.parse(fs.readFileSync(getHistoryPath(), 'utf8'));
        return Array.isArray(list) ? list : [];
    } catch {
        return [];
    }
}

function saveHistory(list) {
    try {
        const clean = (Array.isArray(list) ? list : []).slice(0, 30);
        fs.mkdirSync(path.dirname(getHistoryPath()), { recursive: true });
        fs.writeFileSync(getHistoryPath(), JSON.stringify(clean, null, 2), 'utf8');
    } catch { }
}

function recordHistoryItem(item) {
    const list = loadHistory().filter(x => x && x.filepath !== item.filepath);
    list.unshift({
        filepath: item.filepath,
        filename: path.basename(item.filepath),
        filesize: Number(item.filesize) || 0,
        duration: Number(item.duration) || 0,
        width: Number(item.width) || 0,
        height: Number(item.height) || 0,
        audioOnly: !!item.audioOnly,
        createdAt: new Date().toISOString(),
    });
    saveHistory(list);
}

function listRecentRecordings() {
    const list = loadHistory().filter(item => {
        if (!item || typeof item.filepath !== 'string' || mediaPaths.isUncOrDevicePath(item.filepath)) return false;
        try { return fs.existsSync(item.filepath); } catch { return false; }
    });
    return list;
}

function removeRecentRecording(filepath) {
    const list = loadHistory().filter(x => x && x.filepath !== filepath);
    saveHistory(list);
    return { ok: true };
}

/** 枚举显示器与桌面/窗口捕获源（默认仅用 screen.getAllDisplays <1ms 瞬时返回，按需枚举窗口缩略图） */
async function listCaptureSources(options = {}) {
    const { screen, desktopCapturer } = require('electron');
    const includeWindows = !!(options && (options.includeWindows || options.include_windows));
    const snapDim = (val, sf) => {
        const raw = val * sf;
        return sf > 1.01 ? Math.round(raw / 2) * 2 : Math.round(raw);
    };
    const displays = screen.getAllDisplays().map((d, idx) => {
        const sf = d.scaleFactor || 1;
        const physW = snapDim(d.bounds.width, sf);
        const physH = snapDim(d.bounds.height, sf);
        const scaleTag = sf > 1.01 ? ` (${Math.round(sf * 100)}%)` : '';
        return {
            id: String(d.id),
            index: idx,
            label: idx === 0 ? `主显示器 ${physW}×${physH}${scaleTag}` : `显示器 ${idx + 1} (${physW}×${physH}${scaleTag})`,
            bounds: d.bounds,
            workArea: d.workArea,
            scaleFactor: sf,
            physicalWidth: physW,
            physicalHeight: physH,
            isPrimary: d.id === screen.getPrimaryDisplay().id,
        };
    });

    const screens = displays.map((d) => ({
        id: `display:${d.id}`,
        name: d.label,
        displayId: d.id,
        thumbnail: '',
        appIcon: '',
    }));
    const windows = [];

    if (includeWindows) {
        const sources = await desktopCapturer.getSources({
            types: ['window'],
            thumbnailSize: { width: 320, height: 180 },
            fetchWindowIcons: true,
        });
        const excludedNames = new Set(['VideoToolbox-Region', 'VideoToolbox-Countdown', 'VideoToolbox-Overlay', 'VideoToolbox-Toolbar']);
        for (const src of sources) {
            if (excludedNames.has(src.name)) continue;
            if (src.name && src.name.trim()) {
                windows.push({
                    id: src.id,
                    name: src.name,
                    displayId: String(src.display_id || ''),
                    thumbnail: src.thumbnail && !src.thumbnail.isEmpty() ? src.thumbnail.toDataURL() : '',
                    appIcon: src.appIcon && !src.appIcon.isEmpty() ? src.appIcon.toDataURL() : '',
                });
            }
        }
    }

    return { displays, screens, windows };
}

/** 记录即将调用 getDisplayMedia 的用户选择源（15 秒有效期） */
function armDisplayCapture({ sourceId = '', displayId = '', captureSystemAudio = true } = {}) {
    pendingDisplaySelection = {
        sourceId: String(sourceId || ''),
        displayId: String(displayId || ''),
        captureSystemAudio: !!captureSystemAudio,
        expiresAt: Date.now() + 15000,
    };
    return { ok: true };
}

/** 供 main.js session.setDisplayMediaRequestHandler 调用（零缩略图极速匹配） */
async function handleDisplayMediaRequest(request, callback) {
    try {
        const { desktopCapturer } = require('electron');
        const sel = pendingDisplaySelection && pendingDisplaySelection.expiresAt > Date.now()
            ? pendingDisplaySelection
            : null;
        pendingDisplaySelection = null;
        // Fail-Closed：仅在主界面刚调用 video/recorder-arm 的 15 秒显式授权窗口期内授予捕获源
        if (!sel) {
            callback({});
            return;
        }
        const needWindow = !!(sel.sourceId && sel.sourceId.startsWith('window:'));
        const sources = await desktopCapturer.getSources({
            types: needWindow ? ['window', 'screen'] : ['screen'],
            thumbnailSize: { width: 0, height: 0 },
        });
        let chosen = null;
        if (sel?.sourceId && !sel.sourceId.startsWith('display:')) {
            chosen = sources.find(s => s.id === sel.sourceId) || null;
        }
        if (!chosen && sel?.displayId) {
            chosen = sources.find(s => s.id.startsWith('screen:') && String(s.display_id || '') === sel.displayId) || null;
        }
        if (!chosen) chosen = sources.find(s => s.id.startsWith('screen:')) || sources[0];
        if (!chosen) {
            callback({});
            return;
        }
        const grant = { video: chosen };
        if (sel ? sel.captureSystemAudio : true) {
            grant.audio = 'loopback';
        }
        callback(grant);
    } catch {
        callback({});
    }
}

/** 创建增量落盘暂存会话 */
function startStagingSession(meta = {}) {
    const id = `rec_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const { webmPath, metaPath } = getStagingPaths(id);
    const safeMeta = {
        sessionId: id,
        startedAt: new Date().toISOString(),
        audioOnly: !!meta.audioOnly,
        audioFormat: ['mp3', 'm4a'].includes(meta.audioFormat) ? meta.audioFormat : 'mp3',
        fps: Math.max(10, Math.min(60, parseInt(meta.fps, 10) || 30)),
        quality: ['compact', 'balanced', 'high'].includes(meta.quality) ? meta.quality : 'balanced',
        outputDir: typeof meta.outputDir === 'string' && meta.outputDir.trim() && !mediaPaths.isUncOrDevicePath(meta.outputDir)
            ? path.resolve(meta.outputDir.trim())
            : '',
        modeLabel: String(meta.modeLabel || '屏幕录制').slice(0, 40),
    };
    fs.writeFileSync(metaPath, JSON.stringify(safeMeta, null, 2), 'utf8');
    const stream = fs.createWriteStream(webmPath, { flags: 'w', mode: 0o600 });
    activeSessions.set(id, { stream, webmPath, metaPath, meta: safeMeta, bytes: 0, closed: false });
    return { sessionId: id, webmPath };
}

/** 追加 MediaRecorder 分片数据到暂存文件 */
function appendStagingChunk(sessionId, chunkData) {
    const id = assertValidSessionId(sessionId);
    const sess = activeSessions.get(id);
    if (!sess || sess.closed) throw new Error('录屏暂存会话未打开');
    const buf = Buffer.isBuffer(chunkData)
        ? chunkData
        : (chunkData instanceof Uint8Array ? Buffer.from(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength) : Buffer.from(chunkData));
    if (!buf.length) return { bytes: sess.bytes };
    if (buf.length > MAX_CHUNK_BYTES) throw new Error('单次分片过大');
    sess.bytes += buf.length;
    return new Promise((resolve, reject) => {
        sess.stream.write(buf, (err) => {
            if (err) reject(err);
            else resolve({ bytes: sess.bytes });
        });
    });
}

function closeStagingStream(sessionId) {
    const sess = activeSessions.get(sessionId);
    if (!sess) return Promise.resolve(null);
    sess.closed = true;
    activeSessions.delete(sessionId);
    return new Promise((resolve) => {
        sess.stream.end(() => resolve(sess));
    });
}

function resolveDefaultRecordingDir(preferredDir = '') {
    if (preferredDir && typeof preferredDir === 'string' && preferredDir.trim()) {
        const dir = mediaPaths.assertSafeLocalPath(preferredDir.trim(), '录屏保存目录');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }
    const base = outputRoot.defaultOutputRoot();
    const dir = path.join(base, '屏幕录制');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function buildRecordingFilename(dir, prefix, ext) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    let file = path.join(dir, `${prefix}_${stamp}.${ext}`);
    let idx = 2;
    while (fs.existsSync(file)) {
        file = path.join(dir, `${prefix}_${stamp}_${idx}.${ext}`);
        idx++;
    }
    return file;
}

function runFfmpegSimple(args) {
    return new Promise((resolve, reject) => {
        const proc = spawn(resolveFfmpeg(), args, { windowsHide: true, timeout: 3600000 });
        let stderr = '';
        proc.stderr?.on('data', d => { stderr = (stderr + d.toString()).slice(-64 * 1024); });
        proc.on('error', err => reject(new Error(`启动 FFmpeg 失败: ${err.message}`)));
        proc.on('close', code => {
            if (code === 0) resolve({ stderr });
            else reject(new Error(require('./media-error').formatMediaError(stderr, `录屏封装失败 (code ${code})`)));
        });
    });
}

async function transcodeWebmToFinal(webmPath, meta = {}, { recover = false } = {}) {
    if (!fs.existsSync(webmPath) || fs.statSync(webmPath).size < 256) {
        throw new Error('录屏数据为空或过短，无法保存');
    }
    const outDir = resolveDefaultRecordingDir(meta.outputDir || '');
    const audioOnly = !!meta.audioOnly;
    const ext = audioOnly ? (meta.audioFormat === 'm4a' ? 'm4a' : 'mp3') : 'mp4';
    const prefix = audioOnly ? '录音' : (recover ? '恢复录屏' : '录屏');
    const finalOut = buildRecordingFilename(outDir, prefix, ext);
    const tmpOut = `${finalOut}.vkd_tmp.${ext}`;

    const inputFlags = recover
        ? ['-fflags', '+genpts+igndts', '-err_detect', 'ignore_err', '-i', webmPath]
        : ['-fflags', '+genpts', '-i', webmPath];

    try {
        if (audioOnly) {
            const codecArgs = ext === 'mp3' ? ['-c:a', 'libmp3lame', '-b:a', '192k'] : ['-c:a', 'aac', '-b:a', '192k'];
            await runFfmpegSimple([
                '-hide_banner', '-loglevel', 'error', '-y',
                ...inputFlags,
                '-vn',
                ...codecArgs,
                tmpOut,
            ]);
        } else {
            const crf = meta.quality === 'high' ? '18' : (meta.quality === 'compact' ? '26' : '22');
            const fps = Math.max(10, Math.min(60, parseInt(meta.fps, 10) || 30));
            let encoder = 'libx264';
            try {
                const gpus = await detectGpuEncoders();
                if (gpus?.h264?.length && meta.quality !== 'compact') encoder = gpus.h264[0];
            } catch { }

            const buildArgs = (enc) => {
                const vArgs = enc === 'h264_nvenc'
                    ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', crf]
                    : enc === 'h264_qsv'
                        ? ['-c:v', 'h264_qsv', '-global_quality', crf]
                        : enc === 'h264_amf'
                            ? ['-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', crf, '-qp_p', String(Number(crf) + 2)]
                            : ['-c:v', 'libx264', '-preset', 'fast', '-crf', crf];
                return [
                    '-hide_banner', '-loglevel', 'error', '-y',
                    ...inputFlags,
                    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
                    '-r', String(fps),
                    ...vArgs,
                    '-c:a', 'aac', '-b:a', '160k',
                    '-movflags', '+faststart',
                    tmpOut,
                ];
            };

            try {
                await runFfmpegSimple(buildArgs(encoder));
            } catch (err) {
                if (encoder !== 'libx264') {
                    try { fs.unlinkSync(tmpOut); } catch { }
                    await runFfmpegSimple(buildArgs('libx264'));
                } else {
                    throw err;
                }
            }
        }

        fs.renameSync(tmpOut, finalOut);
        const stat = fs.statSync(finalOut);
        let probed = { duration: 0, width: 0, height: 0 };
        try { probed = await probeVideo(finalOut); } catch { }
        const res = {
            filepath: finalOut,
            filesize: stat.size,
            duration: Number(probed.duration) || 0,
            width: Number(probed.width) || 0,
            height: Number(probed.height) || 0,
            audioOnly,
            recovered: !!recover,
        };
        recordHistoryItem(res);
        return res;
    } catch (err) {
        try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { }
        throw err;
    }
}

/** 正常结束录制：刷盘并转换为最终高压缩 MP4/MP3 */
async function finalizeStagingSession(sessionId, overrideOpts = {}) {
    const { id, webmPath, metaPath } = getStagingPaths(sessionId);
    const closed = await closeStagingStream(id);
    let meta = closed?.meta || {};
    if (!meta.sessionId && fs.existsSync(metaPath)) {
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { }
    }
    const mergedMeta = {
        ...meta,
        ...(overrideOpts.outputDir ? { outputDir: overrideOpts.outputDir } : {}),
        ...(overrideOpts.quality ? { quality: overrideOpts.quality } : {}),
        ...(overrideOpts.audioFormat ? { audioFormat: overrideOpts.audioFormat } : {}),
    };
    const result = await transcodeWebmToFinal(webmPath, mergedMeta, { recover: false });
    try { fs.unlinkSync(webmPath); } catch { }
    try { fs.unlinkSync(metaPath); } catch { }
    return result;
}

/** 扫描意外中断留下的可恢复录屏分片 */
function listRecoverableSessions() {
    const root = getStagingDir();
    const out = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.webm')) continue;
        const id = entry.name.slice(0, -5);
        if (!SESSION_ID_RE.test(id) || activeSessions.has(id)) continue;
        const webmPath = path.join(root, entry.name);
        const metaPath = path.join(root, `${id}.meta.json`);
        try {
            const st = fs.statSync(webmPath);
            if (st.size < 4096) continue;
            let meta = {};
            if (fs.existsSync(metaPath)) {
                try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { }
            }
            out.push({
                sessionId: id,
                sizeBytes: st.size,
                startedAt: meta.startedAt || st.mtime.toISOString(),
                audioOnly: !!meta.audioOnly,
                modeLabel: meta.modeLabel || '中断录屏',
            });
        } catch { }
    }
    return out.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
}

/** 一键恢复意外中断的录屏分片 */
async function recoverStagingSession(sessionId, overrideOpts = {}) {
    const { id, webmPath, metaPath } = getStagingPaths(sessionId);
    if (activeSessions.has(id)) throw new Error('该录屏仍在进行中');
    if (!fs.existsSync(webmPath)) throw new Error('未找到可恢复的录屏临时数据');
    let meta = {};
    if (fs.existsSync(metaPath)) {
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch { }
    }
    const result = await transcodeWebmToFinal(webmPath, { ...meta, ...overrideOpts }, { recover: true });
    try { fs.unlinkSync(webmPath); } catch { }
    try { fs.unlinkSync(metaPath); } catch { }
    return result;
}

/** 丢弃指定的未完成暂存录屏 */
async function discardStagingSession(sessionId) {
    const { id, webmPath, metaPath } = getStagingPaths(sessionId);
    await closeStagingStream(id);
    try { if (fs.existsSync(webmPath)) fs.unlinkSync(webmPath); } catch { }
    try { if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath); } catch { }
    return { ok: true };
}

// ==================== 安全子窗：区域框选、透明画板、防录屏浮条与 F5/F6 热键 ====================

function isRecorderAuxFileUrl(rawUrl, expectedHtmlFile) {
    try {
        const u = new URL(String(rawUrl || ''));
        if (u.protocol !== 'file:' || u.username || u.password) return false;
        const actual = path.resolve(fileURLToPath(u));
        const expected = path.resolve(__dirname, '..', '..', 'dist', expectedHtmlFile);
        return process.platform === 'win32'
            ? actual.toLowerCase() === expected.toLowerCase()
            : actual === expected;
    } catch {
        return false;
    }
}

function hardenRecorderAuxWindow(win, expectedHtmlFile) {
    if (!win || !win.webContents) return;
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e, url) => {
        if (!isRecorderAuxFileUrl(url, expectedHtmlFile)) e.preventDefault();
    });
    win.webContents.on('will-redirect', (e, url) => {
        if (!isRecorderAuxFileUrl(url, expectedHtmlFile)) e.preventDefault();
    });
    win.webContents.on('will-attach-webview', (e) => e.preventDefault());
}

function isValidAuxSender(event, win, expectedHtmlFile) {
    if (!win || win.isDestroyed() || !event?.sender || event.sender.id !== win.webContents.id) return false;
    const frame = event.senderFrame;
    if (!frame || frame !== win.webContents.mainFrame) return false;
    return isRecorderAuxFileUrl(frame.url, expectedHtmlFile);
}

function openRegionSelector({ displayId = '' } = {}) {
    const { BrowserWindow, screen, ipcMain } = require('electron');
    if (activeRegionWin && !activeRegionWin.isDestroyed()) {
        try { activeRegionWin.close(); } catch { }
        activeRegionWin = null;
    }

    const displays = screen.getAllDisplays();
    const targetDisplay = displays.find(d => String(d.id) === String(displayId)) || screen.getPrimaryDisplay();
    const { x, y, width, height } = targetDisplay.bounds;

    return new Promise((resolve) => {
        let settled = false;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            ipcMain.removeListener('recorder-ui:region-result', onResult);
            if (activeRegionWin && !activeRegionWin.isDestroyed()) {
                try { activeRegionWin.close(); } catch { }
            }
            activeRegionWin = null;
            resolve(val);
        };

        const win = new BrowserWindow({
            x, y, width, height,
            title: 'VideoToolbox-Region',
            frame: false,
            transparent: true,
            alwaysOnTop: true,
            skipTaskbar: true,
            resizable: false,
            movable: false,
            fullscreenable: false,
            hasShadow: false,
            webPreferences: {
                preload: path.join(__dirname, '..', 'preload-recorder-ui.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        activeRegionWin = win;
        hardenRecorderAuxWindow(win, 'recorder-region.html');
        win.setAlwaysOnTop(true, 'screen-saver');

        const onResult = (event, payload) => {
            if (!isValidAuxSender(event, win, 'recorder-region.html')) return;
            if (!payload || payload.canceled) {
                finish(null);
                return;
            }
            const rx = Math.max(0, Math.min(width - 32, Math.round(Number(payload.x) || 0)));
            const ry = Math.max(0, Math.min(height - 32, Math.round(Number(payload.y) || 0)));
            const rw = Math.max(64, Math.min(width - rx, Math.round(Number(payload.width) || 640)));
            const rh = Math.max(64, Math.min(height - ry, Math.round(Number(payload.height) || 360)));
            finish({
                x: rx,
                y: ry,
                width: rw,
                height: rh,
                screenX: x + rx,
                screenY: y + ry,
                displayId: String(targetDisplay.id),
                displayWidth: width,
                displayHeight: height,
                scaleFactor: targetDisplay.scaleFactor || 1,
            });
        };

        ipcMain.on('recorder-ui:region-result', onResult);
        win.on('closed', () => finish(null));
        win.loadFile(path.join(__dirname, '..', '..', 'dist', 'recorder-region.html'), {
            query: {
                dw: String(width),
                dh: String(height),
                sf: String(targetDisplay.scaleFactor || 1),
            },
        }).catch(() => finish(null));
    });
}

function sendToMain(channel, payload) {
    try {
        if (activeRecorderUi?.mainWebContents && !activeRecorderUi.mainWebContents.isDestroyed()) {
            activeRecorderUi.mainWebContents.send(channel, payload);
        }
    } catch { }
}

function syncToolbarState() {
    if (!activeRecorderUi) return;
    const tb = activeRecorderUi.toolbarWin;
    if (tb && !tb.isDestroyed()) {
        tb.webContents.send('recorder-ui:state', {
            paused: !!activeRecorderUi.paused,
            zoomActive: !!activeRecorderUi.zoomActive,
            drawMode: !!activeRecorderUi.drawMode,
            elapsedMs: activeRecorderUi.paused
                ? (activeRecorderUi.pauseStartMs - activeRecorderUi.startedAt - activeRecorderUi.pausedAccumMs)
                : (Date.now() - activeRecorderUi.startedAt - activeRecorderUi.pausedAccumMs),
        });
    }
}

function setDrawMode(enabled) {
    if (!activeRecorderUi) return;
    activeRecorderUi.drawMode = !!enabled;
    const ov = activeRecorderUi.overlayWin;
    if (ov && !ov.isDestroyed()) {
        if (activeRecorderUi.drawMode) {
            ov.setIgnoreMouseEvents(false);
            ov.setFocusable(true);
            ov.focus();
        } else {
            ov.setIgnoreMouseEvents(true, { forward: true });
            ov.setFocusable(false);
        }
        ov.webContents.send('recorder-ui:draw-mode', { enabled: activeRecorderUi.drawMode });
    }
    syncToolbarState();
    sendToMain('recorder:ui-event', { type: 'draw-mode', enabled: activeRecorderUi.drawMode });
}

function toggleZoomMode() {
    if (!activeRecorderUi) return;
    activeRecorderUi.zoomActive = !activeRecorderUi.zoomActive;
    syncToolbarState();
    sendToMain('recorder:ui-event', { type: 'zoom-toggle', active: activeRecorderUi.zoomActive });
}

/** 屏幕正中央透明圆环倒计时浮窗（支持 Esc 取消，关闭后立即开录，绝不录进画面） */
function runCountdownOverlay({ seconds = 3, displayId = '', label = '准备开始录制' } = {}) {
    const secs = Math.max(0, Math.min(10, parseInt(seconds, 10) || 0));
    if (secs <= 0 || process.env.VIDEOKIT_RECOVERY_SMOKE === '1') {
        return Promise.resolve({ canceled: false });
    }
    const { BrowserWindow, screen, ipcMain } = require('electron');
    if (activeCountdownWin && !activeCountdownWin.isDestroyed()) {
        try { activeCountdownWin.close(); } catch { }
        activeCountdownWin = null;
    }

    const displays = screen.getAllDisplays();
    const targetDisplay = displays.find(d => String(d.id) === String(displayId)) || screen.getPrimaryDisplay();
    const db = targetDisplay.bounds;
    const winW = 280;
    const winH = 280;
    const winX = Math.round(db.x + (db.width - winW) / 2);
    const winY = Math.round(db.y + (db.height - winH) / 2);

    return new Promise((resolve) => {
        let settled = false;
        let safetyTimer = null;
        const finish = (val) => {
            if (settled) return;
            settled = true;
            if (safetyTimer) { clearTimeout(safetyTimer); safetyTimer = null; }
            ipcMain.removeListener('recorder-ui:countdown-result', onResult);
            if (activeCountdownWin && !activeCountdownWin.isDestroyed()) {
                try { activeCountdownWin.close(); } catch { }
            }
            activeCountdownWin = null;
            resolve(val);
        };

        const win = new BrowserWindow({
            x: winX,
            y: winY,
            width: winW,
            height: winH,
            title: 'VideoToolbox-Countdown',
            frame: false,
            transparent: true,
            alwaysOnTop: true,
            skipTaskbar: true,
            resizable: false,
            movable: false,
            fullscreenable: false,
            hasShadow: false,
            focusable: true,
            webPreferences: {
                preload: path.join(__dirname, '..', 'preload-recorder-ui.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        activeCountdownWin = win;
        hardenRecorderAuxWindow(win, 'recorder-countdown.html');
        win.setAlwaysOnTop(true, 'screen-saver');
        try { win.setContentProtection(true); } catch { }

        const onResult = (event, payload) => {
            if (!isValidAuxSender(event, win, 'recorder-countdown.html')) return;
            finish({ canceled: !!payload?.canceled });
        };

        safetyTimer = setTimeout(() => finish({ canceled: false }), (secs + 3) * 1000);
        ipcMain.on('recorder-ui:countdown-result', onResult);
        win.on('closed', () => finish({ canceled: true }));
        win.loadFile(path.join(__dirname, '..', '..', 'dist', 'recorder-countdown.html'), {
            query: {
                seconds: String(secs),
                label: String(label || '准备开始录制').slice(0, 32),
            },
        }).catch(() => finish({ canceled: false }));
    });
}

function startRecordingUi(options = {}, mainWebContents = null) {
    stopRecordingUi();
    const { BrowserWindow, screen, globalShortcut, ipcMain } = require('electron');

    const displays = screen.getAllDisplays();
    const targetDisplay = displays.find(d => String(d.id) === String(options.displayId)) || screen.getPrimaryDisplay();
    const db = targetDisplay.bounds;

    const region = options.region && options.region.width >= 64 && options.region.height >= 64
        ? {
            x: Math.round(Number(options.region.x) || 0),
            y: Math.round(Number(options.region.y) || 0),
            width: Math.round(Number(options.region.width)),
            height: Math.round(Number(options.region.height)),
        }
        : { x: 0, y: 0, width: db.width, height: db.height };

    const audioOnly = !!options.audioOnly;
    const isSmoke = process.env.VIDEOKIT_RECOVERY_SMOKE === '1';
    const needOverlay = !audioOnly && (options.showBorder || options.enableF6Draw !== false);

    let overlayWin = null;
    if (needOverlay) {
        overlayWin = new BrowserWindow({
            x: db.x,
            y: db.y,
            width: db.width,
            height: db.height,
            show: !isSmoke,
            title: 'VideoToolbox-Overlay',
            frame: false,
            transparent: true,
            alwaysOnTop: true,
            skipTaskbar: true,
            resizable: false,
            movable: false,
            focusable: false,
            hasShadow: false,
            webPreferences: {
                preload: path.join(__dirname, '..', 'preload-recorder-ui.js'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        hardenRecorderAuxWindow(overlayWin, 'recorder-overlay.html');
        if (!isSmoke) overlayWin.setAlwaysOnTop(true, 'screen-saver');
        overlayWin.setIgnoreMouseEvents(true, { forward: true });
        overlayWin.loadFile(path.join(__dirname, '..', '..', 'dist', 'recorder-overlay.html'), {
            query: {
                rx: String(region.x),
                ry: String(region.y),
                rw: String(region.width),
                rh: String(region.height),
                border: options.showBorder ? '1' : '0',
                ring: '0',
                ringColor: String(options.ringColor || '#facc15'),
                ringRadius: String(Math.max(12, Math.min(48, parseInt(options.ringRadius, 10) || 22))),
            },
        }).catch(() => { });
    }

    const tbWidth = 440;
    const tbHeight = 58;
    const tbX = Math.round(db.x + (db.width - tbWidth) / 2);
    const tbY = Math.max(db.y + 12, db.y + db.height - tbHeight - 48);

    const toolbarWin = new BrowserWindow({
        x: tbX,
        y: tbY,
        width: tbWidth,
        height: tbHeight,
        show: !isSmoke,
        title: 'VideoToolbox-Toolbar',
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        resizable: false,
        movable: true,
        hasShadow: false,
        webPreferences: {
            preload: path.join(__dirname, '..', 'preload-recorder-ui.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
        },
    });
    hardenRecorderAuxWindow(toolbarWin, 'recorder-toolbar.html');
    if (!isSmoke) toolbarWin.setAlwaysOnTop(true, 'screen-saver');
    // 关键：Windows 10/11 原生防录屏排除，浮动控制条本身不会出现在录制的视频中
    try { toolbarWin.setContentProtection(true); } catch { }
    toolbarWin.loadFile(path.join(__dirname, '..', '..', 'dist', 'recorder-toolbar.html'), {
        query: { audioOnly: audioOnly ? '1' : '0' },
    }).catch(() => { });

    const onToolbarAction = (event, payload) => {
        if (!activeRecorderUi) return;
        const isToolbar = isValidAuxSender(event, toolbarWin, 'recorder-toolbar.html');
        const isOverlay = isValidAuxSender(event, overlayWin, 'recorder-overlay.html');
        if (!isToolbar && !isOverlay) return;

        const act = String(payload?.action || '');
        if (act === 'pause-toggle') {
            activeRecorderUi.paused = !activeRecorderUi.paused;
            if (activeRecorderUi.paused) {
                activeRecorderUi.pauseStartMs = Date.now();
            } else if (activeRecorderUi.pauseStartMs > 0) {
                activeRecorderUi.pausedAccumMs += (Date.now() - activeRecorderUi.pauseStartMs);
                activeRecorderUi.pauseStartMs = 0;
            }
            syncToolbarState();
            sendToMain('recorder:ui-event', { type: 'pause-toggle', paused: activeRecorderUi.paused });
        } else if (act === 'stop') {
            sendToMain('recorder:ui-event', { type: 'stop' });
        } else if (act === 'zoom-toggle') {
            toggleZoomMode();
        } else if (act === 'draw-toggle') {
            setDrawMode(!activeRecorderUi.drawMode);
        } else if (act === 'draw-tool' && overlayWin && !overlayWin.isDestroyed()) {
            const safeSub = ['clear', 'undo'].includes(payload?.sub) ? payload.sub : '';
            if (safeSub) overlayWin.webContents.send('recorder-ui:draw-cmd', { sub: safeSub });
        }
    };

    ipcMain.on('recorder-ui:action', onToolbarAction);

    // 仅在确实需要（跟随鼠标 / 光标光环 / F5 缩放）时才开启光标位置泵，零多余 IPC 损耗
    const needCursorPump = !audioOnly && options.needCursorPump !== false;
    const cursorTimer = needCursorPump ? setInterval(() => {
        if (!activeRecorderUi) return;
        try {
            const pt = screen.getCursorScreenPoint();
            const relX = pt.x - db.x;
            const relY = pt.y - db.y;
            sendToMain('recorder:cursor', {
                x: relX,
                y: relY,
                screenX: pt.x,
                screenY: pt.y,
                displayWidth: db.width,
                displayHeight: db.height,
            });
        } catch { }
    }, 16) : null;

    const clockTimer = setInterval(syncToolbarState, 250);

    const registeredKeys = [];
    if (!audioOnly && options.enableF5Zoom !== false) {
        try {
            if (globalShortcut.register('F5', () => toggleZoomMode())) registeredKeys.push('F5');
        } catch { }
    }
    if (!audioOnly && options.enableF6Draw !== false) {
        try {
            if (globalShortcut.register('F6', () => setDrawMode(!activeRecorderUi?.drawMode))) registeredKeys.push('F6');
        } catch { }
    }

    // 关闭主窗口后台定时器节流，确保最小化录制时仍稳定维持 30/60fps 满帧合成
    try {
        if (mainWebContents && !mainWebContents.isDestroyed()) {
            mainWebContents.setBackgroundThrottling(false);
        }
    } catch { }

    activeRecorderUi = {
        overlayWin,
        toolbarWin,
        cursorTimer,
        clockTimer,
        onToolbarAction,
        registeredKeys,
        mainWebContents,
        drawMode: false,
        zoomActive: false,
        paused: false,
        startedAt: Date.now(),
        pausedAccumMs: 0,
        pauseStartMs: 0,
    };

    toolbarWin.webContents.once('did-finish-load', () => {
        syncToolbarState();
    });

    toolbarWin.on('closed', () => {
        if (activeRecorderUi && activeRecorderUi.toolbarWin === toolbarWin) {
            sendToMain('recorder:ui-event', { type: 'stop' });
        }
    });

    return { ok: true, registeredKeys, displayBounds: db, region };
}

function updateRecordingOverlayRegion(region) {
    if (!activeRecorderUi?.overlayWin || activeRecorderUi.overlayWin.isDestroyed()) return;
    activeRecorderUi.overlayWin.webContents.send('recorder-ui:region-update', {
        x: Math.round(Number(region?.x) || 0),
        y: Math.round(Number(region?.y) || 0),
        width: Math.max(0, Math.round(Number(region?.width) || 0)),
        height: Math.max(0, Math.round(Number(region?.height) || 0)),
    });
}

function setRecordingPaused(paused) {
    if (!activeRecorderUi) return { ok: false };
    const next = !!paused;
    if (next !== activeRecorderUi.paused) {
        activeRecorderUi.paused = next;
        if (next) {
            activeRecorderUi.pauseStartMs = Date.now();
        } else if (activeRecorderUi.pauseStartMs > 0) {
            activeRecorderUi.pausedAccumMs += (Date.now() - activeRecorderUi.pauseStartMs);
            activeRecorderUi.pauseStartMs = 0;
        }
        syncToolbarState();
    }
    return { ok: true, paused: activeRecorderUi.paused };
}

function stopRecordingUi() {
    if (!activeRecorderUi) return { ok: true };
    const ui = activeRecorderUi;
    activeRecorderUi = null;
    try {
        if (ui.mainWebContents && !ui.mainWebContents.isDestroyed()) {
            ui.mainWebContents.setBackgroundThrottling(true);
        }
    } catch { }
    try { if (ui.cursorTimer) clearInterval(ui.cursorTimer); } catch { }
    try { if (ui.clockTimer) clearInterval(ui.clockTimer); } catch { }
    try {
        const { globalShortcut, ipcMain } = require('electron');
        for (const k of ui.registeredKeys || []) {
            try { globalShortcut.unregister(k); } catch { }
        }
        if (ui.onToolbarAction) ipcMain.removeListener('recorder-ui:action', ui.onToolbarAction);
    } catch { }
    try { if (ui.overlayWin && !ui.overlayWin.isDestroyed()) ui.overlayWin.close(); } catch { }
    try { if (ui.toolbarWin && !ui.toolbarWin.isDestroyed()) ui.toolbarWin.close(); } catch { }
    return { ok: true };
}

module.exports = {
    listCaptureSources,
    armDisplayCapture,
    handleDisplayMediaRequest,
    startStagingSession,
    appendStagingChunk,
    finalizeStagingSession,
    listRecoverableSessions,
    recoverStagingSession,
    discardStagingSession,
    listRecentRecordings,
    removeRecentRecording,
    openRegionSelector,
    runCountdownOverlay,
    startRecordingUi,
    updateRecordingOverlayRegion,
    setRecordingPaused,
    stopRecordingUi,
    assertValidSessionId,
    getStagingDir,
    isRecorderAuxFileUrl,
};
