'use strict';
/**
 * 视频工具箱 (VideoToolbox) · Electron 主进程（独立安全沙箱架构）
 * - contextIsolation: true / nodeIntegration: false / sandbox: true / 严格 CSP
 * - 全局拒绝未授权敏感权限请求；local-media:// 仅服务媒体/图片/字幕/字体文件
 * - 由 tools/sync-videotoolbox-github.cjs 从正式版自动生成，IPC 行为与发布版一致
 */
const { app, BrowserWindow, ipcMain, dialog, shell, screen, clipboard, protocol, session, Notification, Tray, Menu, nativeImage, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const { assertTrustedRenderer, isTrustedRendererUrl, isTrustedWebContents } = require('./services/trustedRenderer');
const { registerApiHandlers } = require('./apiRouter');

function handleTrusted(channel, listener) {
    return ipcMain.handle(channel, (event, ...args) => { assertTrustedRenderer(event); return listener(event, ...args); });
}
const log = (...args) => console.log(...args);

if (process.platform === 'win32') {
    app.setAppUserModelId('com.videotoolbox.downloader');
}

try {
    protocol.registerSchemesAsPrivileged([
        {
            scheme: 'local-media',
            privileges: { secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
        },
        {
            scheme: 'stream-media',
            privileges: { secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
        },
    ]);
} catch (e) {
    console.warn('[Protocol] local-media/stream-media privilege registration skipped:', e.message);
}

let mainWindow = null;
let appTray = null;
let downloaderBusyFlag = false;
let downloaderPowerSaveId = null;

function resolveIconPath(name) {
    const candidates = [
        path.join(path.dirname(process.execPath), name),
        path.join(process.resourcesPath || '', name),
        path.join(__dirname, '..', 'assets', 'downloader-icons', name),
    ];
    return candidates.find(p => p && fs.existsSync(p)) || '';
}

// yt-dlp 合并音视频依赖 PATH 中的 ffmpeg：启动时把内置 FFmpeg 目录放到 PATH 最前面
function setupFFmpegPath() {
    const ffmpegService = require('./services/ffmpeg');
    for (const cmd of ['ffmpeg', 'ffprobe']) {
        const resolved = ffmpegService.resolveCommand(cmd);
        if (resolved && resolved !== cmd && fs.existsSync(resolved)) {
            const dir = path.dirname(resolved);
            const parts = String(process.env.PATH || '').split(path.delimiter);
            if (!parts.some(p => p.toLowerCase() === dir.toLowerCase())) {
                process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
            }
        }
    }
}

function registerDownloaderIpc() {
    // 下载专版：忙碌态防休眠（防止长视频下载/压制时电脑休眠中断）+ 任务栏原生进度条 + 系统完成通知
    handleTrusted('downloader:set-busy', (_event, busy) => {
        downloaderBusyFlag = !!busy;
        try {
            if (downloaderBusyFlag && downloaderPowerSaveId === null) {
                downloaderPowerSaveId = powerSaveBlocker.start('prevent-app-suspension');
            } else if (!downloaderBusyFlag && downloaderPowerSaveId !== null) {
                if (powerSaveBlocker.isStarted(downloaderPowerSaveId)) powerSaveBlocker.stop(downloaderPowerSaveId);
                downloaderPowerSaveId = null;
            }
            if (!downloaderBusyFlag && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.setProgressBar(-1);
            }
        } catch { }
        return { busy: downloaderBusyFlag };
    });

    handleTrusted('downloader:set-progress', (_event, progress, mode = 'normal') => {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
            const p = Number(progress);
            if (!Number.isFinite(p) || p < 0) {
                mainWindow.setProgressBar(-1);
            } else {
                const clamped = Math.max(0.01, Math.min(1, p));
                const validMode = ['normal', 'indeterminate', 'error', 'paused'].includes(mode) ? mode : 'normal';
                mainWindow.setProgressBar(clamped, { mode: validMode });
            }
            return { ok: true };
        } catch {
            return { ok: false };
        }
    });

    handleTrusted('downloader:set-fullscreen', (_event, flag) => {
        try {
            if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, fullscreen: false };
            const next = typeof flag === 'boolean' ? flag : !mainWindow.isFullScreen();
            mainWindow.setFullScreen(next);
            return { ok: true, fullscreen: mainWindow.isFullScreen() };
        } catch {
            return { ok: false, fullscreen: false };
        }
    });

    handleTrusted('downloader:notify', (_event, opts = {}) => {
        try {
            if (!Notification.isSupported()) return { shown: false };
            const n = new Notification({
                title: String(opts.title || '视频工具箱'),
                body: String(opts.body || '任务已全部完成'),
            });
            if (opts.folderPath && typeof opts.folderPath === 'string') {
                n.on('click', () => {
                    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); }
                    try {
                        const mp = require('./services/mediaPaths');
                        if (mp.isUncOrDevicePath(opts.folderPath)) return;
                        const real = fs.realpathSync(opts.folderPath);
                        if (!mp.isUncOrDevicePath(real) && fs.statSync(real).isDirectory()) {
                            shell.openPath(real).catch(() => { });
                        }
                    } catch { }
                });
            }
            n.show();
            return { shown: true };
        } catch {
            return { shown: false };
        }
    });

    // 下载专版沙箱 Preload 配套的窄权限安全 IPC（不开放写文件、不开放读敏感配置、禁止执行可执行文件、拦截 UNC 路径）
    const DOWNLOADER_SAFE_OPEN_EXTS = new Set([
        '.mp4', '.mkv', '.mov', '.webm', '.avi', '.flv', '.ts', '.m4v', '.wmv',
        '.mp3', '.m4a', '.wav', '.flac', '.opus', '.aac', '.ogg',
        '.srt', '.vtt', '.ass', '.txt', '.jpg', '.jpeg', '.png', '.webp', '.gif',
    ]);
    const DOWNLOADER_TRASH_MEDIA_EXTS = new Set([
        '.mp4', '.mkv', '.mov', '.webm', '.avi', '.flv', '.ts', '.m4v', '.wmv', '.3gp',
        '.mp3', '.m4a', '.wav', '.flac', '.opus', '.aac', '.ogg',
    ]);
    const DOWNLOADER_TEXT_LIST_EXTS = new Set(['.txt', '.csv', '.m3u', '.m3u8', '.url']);
    const DOWNLOADER_SAFE_SAVE_EXTS = new Set(['txt', 'csv', 'json', 'srt', 'vtt', 'ass', 'mp4', 'mkv', 'mp3', 'm4a', 'png', 'jpg', 'jpeg', 'webp']);
    const authorizedDroppedFiles = new Set();
    const authorizedDroppedDirs = new Set();
    const normKey = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));
    const isSensitiveAppPath = (realTarget) => {
        const mp = require('./services/mediaPaths');
        const sensitiveRoots = [
            (() => { try { return app.getPath('userData'); } catch { return ''; } })(),
            (() => { try { return app.getPath('appData'); } catch { return ''; } })(),
            process.env.VIDEOKIT_RECOVERY_DATA || '',
            process.env.VIDEOKIT_DATA_DIR || '',
            process.env.VIDEOKIT_CACHE_DIR || '',
        ].filter(Boolean);
        for (const root of sensitiveRoots) {
            try {
                const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
                if (mp.isPathInsideDir(realTarget, realRoot)) return true;
            } catch { }
        }
        return /(?:site_cookies|youtube_cookies|_keys\.json|keys\.local\.json|download_settings\.json|^\.env)/i.test(path.basename(realTarget));
    };

    ipcMain.on('downloader:authorize-dropped-paths', (event, rawPaths) => {
        try {
            assertTrustedRenderer(event);
            const mp = require('./services/mediaPaths');
            const list = Array.isArray(rawPaths) ? rawPaths.slice(0, 200) : [];
            for (const p of list) {
                if (typeof p !== 'string' || !p.trim() || mp.isUncOrDevicePath(p)) continue;
                try {
                    const resolved = path.resolve(p);
                    if (fs.lstatSync(resolved).isSymbolicLink()) continue;
                    const real = fs.realpathSync(resolved);
                    if (isSensitiveAppPath(real)) continue;
                    const st = fs.statSync(real);
                    if (st.isDirectory()) {
                        authorizedDroppedDirs.add(normKey(real));
                        if (authorizedDroppedDirs.size > 100) authorizedDroppedDirs.delete(authorizedDroppedDirs.values().next().value);
                    } else if (st.isFile()) {
                        authorizedDroppedFiles.add(normKey(real));
                        if (authorizedDroppedFiles.size > 500) authorizedDroppedFiles.delete(authorizedDroppedFiles.values().next().value);
                    }
                } catch { }
            }
            event.returnValue = true;
        } catch {
            event.returnValue = false;
        }
    });

    ipcMain.on('downloader:get-autosave-path', (event) => {
        try {
            assertTrustedRenderer(event);
            event.returnValue = path.join(app.getPath('userData'), 'autosave');
        } catch {
            event.returnValue = '';
        }
    });
    ipcMain.on('downloader:fs-exists', (event, targetPath) => {
        try {
            assertTrustedRenderer(event);
            const mp = require('./services/mediaPaths');
            event.returnValue = typeof targetPath === 'string' && targetPath.trim() && !mp.isUncOrDevicePath(targetPath)
                ? fs.existsSync(targetPath)
                : false;
        } catch {
            event.returnValue = false;
        }
    });
    ipcMain.on('downloader:is-directory', (event, targetPath) => {
        try {
            assertTrustedRenderer(event);
            const mp = require('./services/mediaPaths');
            event.returnValue = typeof targetPath === 'string' && targetPath.trim() && !mp.isUncOrDevicePath(targetPath) && fs.existsSync(targetPath)
                ? fs.statSync(targetPath).isDirectory()
                : false;
        } catch {
            event.returnValue = false;
        }
    });
    ipcMain.on('downloader:fs-readdir', (event, dirPath) => {
        try {
            assertTrustedRenderer(event);
            const mp = require('./services/mediaPaths');
            if (typeof dirPath !== 'string' || !dirPath.trim() || mp.isUncOrDevicePath(dirPath)) {
                event.returnValue = [];
                return;
            }
            const real = fs.realpathSync(path.resolve(dirPath));
            if (mp.isUncOrDevicePath(real) || isSensitiveAppPath(real) || !fs.statSync(real).isDirectory()) {
                event.returnValue = [];
                return;
            }
            event.returnValue = fs.readdirSync(real, { withFileTypes: true }).slice(0, 1000).map(d => ({
                name: d.name,
                isFile: d.isFile(),
                isDirectory: d.isDirectory(),
            }));
        } catch {
            event.returnValue = [];
        }
    });
    ipcMain.on('downloader:read-text-list', (event, filePath) => {
        try {
            assertTrustedRenderer(event);
            const mp = require('./services/mediaPaths');
            if (typeof filePath !== 'string' || !filePath.trim() || mp.isUncOrDevicePath(filePath)) { event.returnValue = null; return; }
            const resolved = path.resolve(filePath);
            if (fs.lstatSync(resolved).isSymbolicLink()) { event.returnValue = null; return; }
            const real = fs.realpathSync(resolved);
            if (mp.isUncOrDevicePath(real) || isSensitiveAppPath(real)) { event.returnValue = null; return; }
            const ext = path.extname(real).toLowerCase();
            if (!DOWNLOADER_TEXT_LIST_EXTS.has(ext)) { event.returnValue = null; return; }
            // 仅允许读取经原生拖放或系统文件对话框授权的文本清单文件
            const parentReal = path.dirname(real);
            if (!authorizedDroppedFiles.has(normKey(real)) && !authorizedDroppedDirs.has(normKey(parentReal))) {
                event.returnValue = null;
                return;
            }
            const st = fs.statSync(real);
            if (!st.isFile() || st.size > 2 * 1024 * 1024) { event.returnValue = null; return; }
            event.returnValue = fs.readFileSync(real, 'utf-8');
        } catch {
            event.returnValue = null;
        }
    });
    ipcMain.on('downloader:read-clipboard', (event) => {
        try {
            assertTrustedRenderer(event);
            event.returnValue = clipboard.readText() || '';
        } catch {
            event.returnValue = '';
        }
    });
    ipcMain.on('downloader:write-clipboard', (event, text) => {
        try {
            assertTrustedRenderer(event);
            clipboard.writeText(String(text || ''));
            event.returnValue = true;
        } catch {
            event.returnValue = false;
        }
    });
    handleTrusted('downloader:open-safe-path', async (_event, targetPath) => {
        const mp = require('./services/mediaPaths');
        if (typeof targetPath !== 'string' || !targetPath.trim() || mp.isUncOrDevicePath(targetPath)) return { ok: false, error: '路径无效' };
        try {
            const real = fs.realpathSync(targetPath);
            if (mp.isUncOrDevicePath(real)) return { ok: false, error: '出于安全策略，已拦截网络共享路径' };
            const st = fs.statSync(real);
            if (st.isDirectory()) {
                const err = await shell.openPath(real);
                return err ? { ok: false, error: err } : { ok: true };
            }
            if (st.isFile()) {
                const ext = path.extname(real).toLowerCase();
                if (!DOWNLOADER_SAFE_OPEN_EXTS.has(ext)) {
                    return { ok: false, error: `出于安全策略，已拦截打开该类型文件: ${ext || '(无扩展名)'}` };
                }
                const err = await shell.openPath(real);
                return err ? { ok: false, error: err } : { ok: true };
            }
            return { ok: false, error: '不支持的目标类型' };
        } catch (err) {
            return { ok: false, error: err?.message || '打开路径失败' };
        }
    });

    // 安全把压缩前的原视频移入系统回收站（仅允许普通媒体文件、非符号链接，强制展示完整路径二次确认，可随时还原）
    handleTrusted('downloader:trash-file', async (_event, targetPath) => {
        const mp = require('./services/mediaPaths');
        if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath) || mp.isUncOrDevicePath(targetPath)) {
            return { trashed: false, error: '无效的文件路径' };
        }
        try {
            const resolved = path.resolve(targetPath);
            if (!fs.existsSync(resolved)) return { trashed: false, error: '原文件已不存在' };
            const lst = fs.lstatSync(resolved);
            if (lst.isSymbolicLink() || !lst.isFile()) return { trashed: false, error: '仅支持将单个普通媒体文件移入回收站' };
            const real = fs.realpathSync(resolved);
            const ext = path.extname(real).toLowerCase();
            if (mp.isUncOrDevicePath(real) || !DOWNLOADER_TRASH_MEDIA_EXTS.has(ext) || isSensitiveAppPath(real)) {
                return { trashed: false, error: `出于安全策略，仅允许移入本地音视频媒体文件（拒绝: ${ext || '无后缀'}）` };
            }
            const sizeMb = (lst.size / (1024 * 1024)).toFixed(1);
            const res = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                buttons: ['取消', '移入回收站'],
                defaultId: 0,
                cancelId: 0,
                title: '确认将原文件移入回收站',
                message: `确定将原视频移入系统回收站以释放约 ${sizeMb} MB 空间吗？`,
                detail: `${real}\n\n此操作不会永久删除文件，您随时可以从 Windows 回收站中还原。`,
            });
            if (res.response !== 1) return { trashed: false, canceled: true };
            if (fs.lstatSync(resolved).isSymbolicLink()) return { trashed: false, error: '文件状态已变更，已取消' };
            await shell.trashItem(real);
            return { trashed: true, freedBytes: lst.size };
        } catch (err) {
            return { trashed: false, error: err?.message || '移入回收站失败' };
        }
    });

    // 批量把已压缩完成的多个原视频安全移入系统回收站（一次原生二次确认，展示完整路径，可随时在回收站还原）
    handleTrusted('downloader:trash-files', async (_event, targetPaths) => {
        const mp = require('./services/mediaPaths');
        const list = [...new Set(Array.isArray(targetPaths) ? targetPaths : [])]
            .filter(p => typeof p === 'string' && p.trim() && path.isAbsolute(p) && !mp.isUncOrDevicePath(p));
        const valid = [];
        let totalBytes = 0;
        for (const fp of list) {
            try {
                const resolved = path.resolve(fp);
                if (fs.existsSync(resolved)) {
                    const lst = fs.lstatSync(resolved);
                    if (!lst.isSymbolicLink() && lst.isFile()) {
                        const real = fs.realpathSync(resolved);
                        const ext = path.extname(real).toLowerCase();
                        if (!mp.isUncOrDevicePath(real) && DOWNLOADER_TRASH_MEDIA_EXTS.has(ext) && !isSensitiveAppPath(real)) {
                            valid.push({ fp: real, raw: resolved, size: lst.size });
                            totalBytes += lst.size;
                        }
                    }
                }
            } catch { }
        }
        if (!valid.length) return { trashedPaths: [], freedBytes: 0, error: '没有可清理的原视频文件' };
        const sizeLabel = totalBytes >= 1024 * 1024 * 1024
            ? `${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
            : `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`;
        const previewNames = valid.slice(0, 6).map(v => `· ${v.fp}`).join('\n')
            + (valid.length > 6 ? `\n…等共 ${valid.length} 个文件` : '');
        const res = await dialog.showMessageBox(mainWindow, {
            type: 'question',
            buttons: ['取消', `移入回收站（释放 ${sizeLabel}）`],
            defaultId: 0,
            cancelId: 0,
            title: '确认批量清理已压缩的原视频',
            message: `确定将这 ${valid.length} 个压缩前的原视频移入系统回收站吗？`,
            detail: `${previewNames}\n\n压缩后的成品会完好保留，原文件仅移入 Windows 回收站，随时可还原。`,
        });
        if (res.response !== 1) return { trashedPaths: [], freedBytes: 0, canceled: true };
        const trashedPaths = [];
        let freedBytes = 0;
        for (const item of valid) {
            try {
                if (fs.lstatSync(item.raw).isSymbolicLink()) continue;
                await shell.trashItem(item.fp);
                trashedPaths.push(item.fp);
                freedBytes += item.size;
            } catch { }
        }
        return { trashedPaths, freedBytes };
    });

    // Windows 原生一键创建桌面快捷方式（调用 Electron shell.writeShortcutLink，不写注册表、零外部进程）
    handleTrusted('downloader:create-desktop-shortcut', () => {
        if (process.platform !== 'win32') return { ok: false, error: '当前系统无需创建 Windows 快捷方式' };
        try {
            const edition = require('./services/edition').getEdition();
            const linkName = edition.isDownloader ? `${edition.appName || '视频工具箱'}.lnk` : 'VideoKit.lnk';
            const desktopDir = app.getPath('desktop');
            const shortcutPath = path.join(desktopDir, linkName);
            const exeDir = path.dirname(process.execPath);
            const icoCandidate = edition.isDownloader
                ? path.join(exeDir, 'VideoToolbox.ico')
                : path.join(exeDir, 'VideoKit.ico');
            const iconPath = fs.existsSync(icoCandidate) ? icoCandidate : process.execPath;
            try { fs.mkdirSync(desktopDir, { recursive: true }); } catch { }
            const baseOpts = {
                target: process.execPath,
                cwd: exeDir,
                description: '视频工具箱 · 视频下载、智能压缩与录屏快编',
                icon: iconPath,
                iconIndex: 0,
            };
            // 注意：'replace' 仅能覆盖已存在的快捷方式，首次创建必须使用 'create'（存在则覆盖）
            let ok = shell.writeShortcutLink(shortcutPath, 'create', {
                ...baseOpts,
                ...(edition.isDownloader ? { appUserModelId: 'com.videotoolbox.downloader' } : {}),
            });
            if (!ok) {
                // 兜底：部分精简系统不支持写入 AppUserModelID，去掉后重试
                ok = shell.writeShortcutLink(shortcutPath, 'create', baseOpts);
            }
            if (!ok || !fs.existsSync(shortcutPath)) {
                return { ok: false, error: `写入桌面快捷方式失败（目标：${shortcutPath}），请确认桌面目录可写或未被安全软件拦截` };
            }
            return { ok: true, shortcutPath };
        } catch (err) {
            return { ok: false, error: err?.message || '创建快捷方式失败' };
        }
    });

    handleTrusted('select-directory', async () => {
        const result = await dialog.showOpenDialog(mainWindow, {
            properties: ['openDirectory', 'createDirectory'],
            title: '选择输出目录'
        });
        if (!result.canceled && result.filePaths.length > 0) {
            return result.filePaths[0];
        }
        return null;
    });

    handleTrusted('select-files', async (event, options = {}) => {
        const props = options.properties || ['openFile'];
        if (options.multiple !== false && !props.includes('multiSelections')) props.push('multiSelections');
        const dialogOpts = {
            properties: props,
            title: options.title || '选择文件',
        };
        if (options.defaultPath) dialogOpts.defaultPath = options.defaultPath;
        if (options.filters) dialogOpts.filters = options.filters;
        const result = await dialog.showOpenDialog(mainWindow, dialogOpts);
        if (!result.canceled && result.filePaths.length > 0) {
            const mp = require('./services/mediaPaths');
            for (const fp of result.filePaths) {
                try {
                    if (!mp.isUncOrDevicePath(fp) && !fs.lstatSync(fp).isSymbolicLink()) {
                        const real = fs.realpathSync(fp);
                        if (!isSensitiveAppPath(real)) authorizedDroppedFiles.add(normKey(real));
                    }
                } catch { }
            }
            return result.filePaths;
        }
        return null;
    });

    handleTrusted('save-file', async (_event, options = {}) => {
        const isDl = require('./services/edition').getEdition().isDownloader;
        const dialogOpts = {
            title: options.title || '保存文件',
        };
        if (options.defaultPath) {
            dialogOpts.defaultPath = isDl ? path.basename(String(options.defaultPath)).replace(/[\0<>:"/\\|?*]/g, '_') : options.defaultPath;
        }
        if (Array.isArray(options.filters)) {
            dialogOpts.filters = isDl
                ? options.filters.map(f => ({
                    name: String(f?.name || '文件').slice(0, 64),
                    extensions: (Array.isArray(f?.extensions) ? f.extensions : [])
                        .map(e => String(e || '').toLowerCase().replace(/^\./, ''))
                        .filter(e => DOWNLOADER_SAFE_SAVE_EXTS.has(e)),
                })).filter(f => f.extensions.length > 0)
                : options.filters;
        }
        const result = await dialog.showSaveDialog(mainWindow, dialogOpts);
        if (result.canceled || !result.filePath) {
            return { success: false, canceled: true };
        }
        if (options.content !== undefined && options.content !== null) {
            const mp = require('./services/mediaPaths');
            if (mp.isUncOrDevicePath(result.filePath)) {
                return { success: false, error: '出于安全策略，禁止保存到网络共享或设备路径' };
            }
            const resolvedSave = path.resolve(result.filePath);
            if (mp.isUncOrDevicePath(resolvedSave)) {
                return { success: false, error: '出于安全策略，禁止保存到网络共享或设备路径' };
            }
            if (isDl) {
                const saveExt = path.extname(resolvedSave).toLowerCase().replace(/^\./, '');
                if (!saveExt || !DOWNLOADER_SAFE_SAVE_EXTS.has(saveExt)) {
                    return { success: false, error: `出于安全策略，禁止保存该扩展名文件: .${saveExt || '(无扩展名)'}` };
                }
                if (isSensitiveAppPath(resolvedSave)) {
                    return { success: false, error: '出于安全策略，禁止覆盖应用内部数据目录文件' };
                }
            }
            const dataToWrite = (typeof options.content === 'string' || Buffer.isBuffer(options.content))
                ? options.content
                : (options.content instanceof Uint8Array ? Buffer.from(options.content) : String(options.content));
            await fs.promises.writeFile(resolvedSave, dataToWrite);
        }
        return { success: true, filePath: result.filePath };
    });

    // 录屏快编：居中倒计时浮窗、分片流式写盘、浮层/画板/热键生命周期、编辑宽屏模式与主窗最小化恢复
    let prevWindowBoundsBeforeEditor = null;
    handleTrusted('recorder:countdown', async (_event, opts) => {
        return await require('./services/screenRecorder').runCountdownOverlay(opts || {});
    });
    handleTrusted('recorder:append-chunk', async (_event, sessionId, chunk) => {
        return await require('./services/screenRecorder').appendStagingChunk(sessionId, chunk);
    });
    handleTrusted('recorder:start-ui', (event, opts) => {
        return require('./services/screenRecorder').startRecordingUi(opts || {}, event.sender);
    });
    ipcMain.on('recorder:update-overlay-region', (event, region) => {
        try {
            assertTrustedRenderer(event);
            require('./services/screenRecorder').updateRecordingOverlayRegion(region);
        } catch { }
    });
    handleTrusted('recorder:stop-ui', () => {
        return require('./services/screenRecorder').stopRecordingUi();
    });
    handleTrusted('recorder:set-paused', (_event, paused) => {
        return require('./services/screenRecorder').setRecordingPaused(!!paused);
    });
    handleTrusted('recorder:window-minimize', () => {
        if (mainWindow && !mainWindow.isDestroyed() && process.env.VIDEOKIT_RECOVERY_SMOKE !== '1') mainWindow.minimize();
        return { ok: true };
    });
    handleTrusted('recorder:window-restore', () => {
        if (mainWindow && !mainWindow.isDestroyed() && process.env.VIDEOKIT_RECOVERY_SMOKE !== '1') {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
        }
        return { ok: true };
    });
    handleTrusted('recorder:set-editor-window-mode', (_event, expanded) => {
        if (!mainWindow || mainWindow.isDestroyed() || process.env.VIDEOKIT_RECOVERY_SMOKE === '1') return { ok: true };
        try {
            if (expanded) {
                if (!prevWindowBoundsBeforeEditor && !mainWindow.isMaximized()) {
                    prevWindowBoundsBeforeEditor = mainWindow.getBounds();
                }
                if (!mainWindow.isMaximized()) {
                    const wa = screen.getDisplayMatching(mainWindow.getBounds()).workArea;
                    const targetW = Math.min(wa.width - 24, Math.max(1380, mainWindow.getBounds().width));
                    const targetH = Math.min(wa.height - 24, Math.max(860, mainWindow.getBounds().height));
                    const x = Math.round(wa.x + (wa.width - targetW) / 2);
                    const y = Math.round(wa.y + (wa.height - targetH) / 2);
                    mainWindow.setBounds({ x, y, width: targetW, height: targetH }, true);
                }
            } else if (prevWindowBoundsBeforeEditor && !mainWindow.isMaximized()) {
                mainWindow.setBounds(prevWindowBoundsBeforeEditor, true);
                prevWindowBoundsBeforeEditor = null;
            }
        } catch { }
        return { ok: true };
    });

    handleTrusted('get-downloads-path', async () => {
        try { return require('./services/outputRoot').defaultOutputRoot(); } catch { return null; }
    });

    handleTrusted('show-item-in-folder', (event, fullPath) => {
        const mp = require('./services/mediaPaths');
        if (fullPath && typeof fullPath === 'string' && !mp.isUncOrDevicePath(fullPath)) {
            try { shell.showItemInFolder(path.resolve(fullPath)); } catch { }
        }
    });
}

function createWindow() {
    const isOffscreenSmoke = process.env.VIDEOKIT_RECOVERY_OFFSCREEN === '1';
    const winIcon = resolveIconPath('VideoToolbox.ico') || resolveIconPath('app-icon-256.png');
    mainWindow = new BrowserWindow({
        width: 1200,
        height: 820,
        minWidth: 920,
        minHeight: 640,
        show: !isOffscreenSmoke,
        title: '视频工具箱',
        icon: winIcon || undefined,
        backgroundColor: '#0b0e17',
        webPreferences: {
            preload: path.join(__dirname, 'preload-downloader.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
        },
    });
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!isTrustedRendererUrl(url, { packaged: app.isPackaged })) event.preventDefault();
    });
    mainWindow.webContents.on('will-redirect', (event, url) => {
        if (!isTrustedRendererUrl(url, { packaged: app.isPackaged })) event.preventDefault();
    });
    mainWindow.webContents.on('will-attach-webview', (event) => {
        event.preventDefault();
    });
    mainWindow.on('close', (e) => {
        if (downloaderBusyFlag && process.env.VIDEOKIT_RECOVERY_SMOKE !== '1') {
            const ans = dialog.showMessageBoxSync(mainWindow, {
                type: 'warning',
                buttons: ['继续后台完成', '强制退出'],
                defaultId: 0,
                cancelId: 0,
                message: '仍有下载或压缩任务正在运行，确定要退出吗？',
            });
            if (ans === 0) e.preventDefault();
        }
    });
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'downloader.html'));
    mainWindow.on('closed', () => { mainWindow = null; });

    const trayIconPath = resolveIconPath('tray-icon.ico') || winIcon;
    if (trayIconPath && !isOffscreenSmoke) {
        try {
            appTray = new Tray(nativeImage.createFromPath(trayIconPath));
            appTray.setToolTip('视频工具箱');
            appTray.setContextMenu(Menu.buildFromTemplate([
                { label: '显示主窗口', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
                { type: 'separator' },
                { label: '退出视频工具箱', click: () => { downloaderBusyFlag = false; app.quit(); } },
            ]));
            appTray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
        } catch { }
    }
}

app.on('second-instance', () => {
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
    }
});

app.whenReady().then(() => {
    try {
        const RECORDER_ALLOWED_PERMS = new Set(['media', 'display-capture', 'audioCapture', 'fullscreen']);
        const isTrustedMainOrWorker = (wc) => {
            if (!wc || wc.isDestroyed?.()) return false;
            if (isTrustedWebContents(wc)) return true;
            const u = typeof wc.getURL === 'function' ? wc.getURL() : '';
            return isTrustedRendererUrl(u, { packaged: app.isPackaged });
        };
        session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => {
            cb(!!(isTrustedMainOrWorker(wc) && RECORDER_ALLOWED_PERMS.has(perm)));
        });
        session.defaultSession.setPermissionCheckHandler((wc, perm) => {
            return !!(isTrustedMainOrWorker(wc) && RECORDER_ALLOWED_PERMS.has(perm));
        });
        if (typeof session.defaultSession.setDisplayMediaRequestHandler === 'function') {
            session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
                if (!isTrustedRendererUrl(request?.frame?.url || '', { packaged: app.isPackaged })) {
                    callback({});
                    return;
                }
                require('./services/screenRecorder').handleDisplayMediaRequest(request, callback);
            });
        }
    } catch (_) { }

    protocol.handle('local-media', async (request) => {
        let resolved = request.url;
        try {
            const reqOrigin = String(request.headers?.get ? (request.headers.get('origin') || '') : '').trim();
            if (reqOrigin && reqOrigin !== 'null' && !/^file:\/\//i.test(reqOrigin) && !/^local-media:\/\//i.test(reqOrigin)
                && !isTrustedRendererUrl(reqOrigin, { packaged: app.isPackaged, port: typeof DEV_SERVER_PORT !== 'undefined' ? DEV_SERVER_PORT : undefined })) {
                return new Response('Access Denied', { status: 403 });
            }
            const mediaPaths = require('./services/mediaPaths');
            const rawTarget = mediaPaths.toPath(request.url);
            if (mediaPaths.isUncOrDevicePath(rawTarget)) {
                console.error('[local-media] Blocked UNC/device path');
                return new Response('Access Denied', { status: 403 });
            }
            resolved = path.resolve(rawTarget);
            // 安全白名单：仅允许媒体、图片、字幕、字体（明确移除 .json/.txt/.xml/.zip 等敏感数据与脚本文件）
            const allowedExtensions = [
                // Video
                '.mp4', '.webm', '.mkv', '.avi', '.mov', '.flv', '.3gp', '.m4v', '.wmv', '.ts',
                // Audio
                '.wav', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.wma', '.aiff', '.aif', '.amr',
                // Image
                '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg', '.ico', '.tiff', '.tif', '.avif',
                // Subtitles
                '.srt', '.vtt', '.ass',
                // Fonts
                '.ttf', '.otf', '.woff', '.woff2'
            ];

            if (!fs.existsSync(resolved)) {
                return new Response('Not Found', { status: 404 });
            }

            // 先解析真实路径（穿透符号链接）再校验扩展名，防止恶意符号链接绕过后缀白名单
            const realPath = fs.realpathSync(resolved);
            if (mediaPaths.isUncOrDevicePath(realPath)) {
                return new Response('Access Denied', { status: 403 });
            }
            const ext = path.extname(realPath).toLowerCase();
            if (!allowedExtensions.includes(ext)) {
                console.error('[local-media] Access blocked for invalid extension:', ext);
                return new Response('Access Denied', { status: 403 });
            }

            const stat = fs.statSync(realPath);
            if (!stat.isFile()) {
                return new Response('Access Denied', { status: 403 });
            }
            resolved = realPath;
            const size = stat.size;
            const mimeTypes = {
                '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
                '.avi': 'video/x-msvideo', '.mov': 'video/quicktime', '.flv': 'video/x-flv', '.3gp': 'video/3gpp',
                '.m4v': 'video/mp4', '.wmv': 'video/x-ms-wmv', '.ts': 'video/mp2t',
                '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
                '.aac': 'audio/aac', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
                '.wma': 'audio/x-ms-wma', '.aiff': 'audio/aiff', '.aif': 'audio/aiff', '.amr': 'audio/amr',
                '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
                '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
                '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.tiff': 'image/tiff', '.tif': 'image/tiff', '.avif': 'image/avif',
                '.srt': 'application/x-subrip', '.vtt': 'text/vtt', '.ass': 'text/plain; charset=utf-8',
                '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2',
            };
            const baseHeaders = {
                'Content-Type': mimeTypes[ext] || 'application/octet-stream',
                'Accept-Ranges': 'bytes',
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-cache',
                ...(ext === '.svg' ? { 'Content-Security-Policy': "sandbox; default-src 'none'" } : {}),
            };

            if (request.method === 'OPTIONS') {
                return new Response(null, { status: 204, headers: baseHeaders });
            }

            const rangeHeader = request.headers.get('range');
            let start = 0;
            let end = Math.max(0, size - 1);
            let status = 200;
            if (rangeHeader) {
                const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
                if (!match) {
                    return new Response(null, {
                        status: 416,
                        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
                    });
                }
                if (match[1] === '' && match[2] !== '') {
                    const suffixLength = Math.min(size, parseInt(match[2], 10));
                    start = Math.max(0, size - suffixLength);
                } else {
                    start = parseInt(match[1] || '0', 10);
                    if (match[2] !== '') end = Math.min(end, parseInt(match[2], 10));
                }
                if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
                    return new Response(null, {
                        status: 416,
                        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
                    });
                }
                status = 206;
            }

            const contentLength = Math.max(0, end - start + 1);
            const headers = {
                ...baseHeaders,
                'Content-Length': String(contentLength),
            };
            if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
            if (request.method === 'HEAD') return new Response(null, { status, headers });

            const nodeStream = fs.createReadStream(resolved, { start, end });
            return new Response(Readable.toWeb(nodeStream), { status, headers });
        } catch (e) {
            console.error('[local-media] Error:', e.message);
            return new Response('Internal Error', { status: 500 });
        }
    });

    // 受保护在线流媒体协议：仅转发主进程已解析的随机 Token 会话，绝不暴露 Cookie/签名 URL，不开放本地端口
    protocol.handle('stream-media', async (request) => {
        return await require('./services/streamPlayer').handleStreamRequest(request);
    });

    setupFFmpegPath();
    require('./downloader-menu.cjs')(() => mainWindow);
    require('./services/binaryWarmup').start(log);
    registerDownloaderIpc();
    registerApiHandlers();
    createWindow();
});

app.on('before-quit', () => {
    try { require('./services/screenRecorder').stopRecordingUi(); } catch { }
    try { require('./services/streamPlayer').closeAllSessions(); } catch { }
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
