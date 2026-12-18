'use strict';
/**
 * 视频工具箱 (VideoToolbox) · Electron 主进程（独立安全沙箱架构）
 * - contextIsolation: true / nodeIntegration: false / sandbox: true / 严格 CSP
 * - 全局拒绝未授权敏感权限请求；local-media:// 仅服务媒体/图片/字幕/字体文件
 * - 由 tools/sync-videotoolbox-github.cjs 从正式版自动生成，IPC 行为与发布版一致
 */
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, protocol, session, Notification, Tray, Menu, nativeImage, powerSaveBlocker } = require('electron');
const path = require('path');
const fs = require('fs');
const { Readable } = require('stream');
const { assertTrustedRenderer, isTrustedRendererUrl } = require('./services/trustedRenderer');
const { registerApiHandlers } = require('./apiRouter');

function handleTrusted(channel, listener) {
    return ipcMain.handle(channel, (event, ...args) => { assertTrustedRenderer(event); return listener(event, ...args); });
}
const log = (...args) => console.log(...args);

if (process.platform === 'win32') {
    app.setAppUserModelId('com.videotoolbox.downloader');
}

try {
    protocol.registerSchemesAsPrivileged([{
        scheme: 'local-media',
        privileges: { secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
    }]);
} catch (e) {
    console.warn('[Protocol] local-media privilege registration skipped:', e.message);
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
                        const real = fs.realpathSync(opts.folderPath);
                        if (fs.statSync(real).isDirectory()) {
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

    // 下载专版沙箱 Preload 配套的窄权限安全 IPC（不开放写文件、不开放读敏感配置、禁止执行可执行文件）
    const DOWNLOADER_SAFE_OPEN_EXTS = new Set([
        '.mp4', '.mkv', '.mov', '.webm', '.avi', '.flv', '.ts', '.m4v', '.wmv',
        '.mp3', '.m4a', '.wav', '.flac', '.opus', '.aac', '.ogg',
        '.srt', '.vtt', '.ass', '.txt', '.jpg', '.jpeg', '.png', '.webp', '.gif',
    ]);
    const DOWNLOADER_TEXT_LIST_EXTS = new Set(['.txt', '.csv', '.m3u', '.m3u8']);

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
            event.returnValue = typeof targetPath === 'string' && targetPath.trim() ? fs.existsSync(targetPath) : false;
        } catch {
            event.returnValue = false;
        }
    });
    ipcMain.on('downloader:is-directory', (event, targetPath) => {
        try {
            assertTrustedRenderer(event);
            event.returnValue = typeof targetPath === 'string' && targetPath.trim() && fs.existsSync(targetPath)
                ? fs.statSync(targetPath).isDirectory()
                : false;
        } catch {
            event.returnValue = false;
        }
    });
    ipcMain.on('downloader:fs-readdir', (event, dirPath) => {
        try {
            assertTrustedRenderer(event);
            if (typeof dirPath !== 'string' || !dirPath.trim() || !fs.statSync(dirPath).isDirectory()) {
                event.returnValue = [];
                return;
            }
            event.returnValue = fs.readdirSync(dirPath).slice(0, 1000);
        } catch {
            event.returnValue = [];
        }
    });
    ipcMain.on('downloader:read-text-list', (event, filePath) => {
        try {
            assertTrustedRenderer(event);
            if (typeof filePath !== 'string' || !filePath.trim()) { event.returnValue = null; return; }
            const resolved = path.resolve(filePath);
            const ext = path.extname(resolved).toLowerCase();
            if (!DOWNLOADER_TEXT_LIST_EXTS.has(ext)) { event.returnValue = null; return; }
            const st = fs.statSync(resolved);
            if (!st.isFile() || st.size > 2 * 1024 * 1024) { event.returnValue = null; return; }
            event.returnValue = fs.readFileSync(resolved, 'utf-8');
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
        if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, error: '路径无效' };
        try {
            const real = fs.realpathSync(targetPath);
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

    // 安全把压缩前的原视频移入系统回收站（仅允许普通文件，强制二次弹窗确认，可随时还原）
    handleTrusted('downloader:trash-file', async (_event, targetPath) => {
        if (typeof targetPath !== 'string' || !targetPath.trim() || !path.isAbsolute(targetPath)) {
            return { trashed: false, error: '无效的文件路径' };
        }
        try {
            if (!fs.existsSync(targetPath)) return { trashed: false, error: '原文件已不存在' };
            const st = fs.statSync(targetPath);
            if (!st.isFile()) return { trashed: false, error: '仅支持将单个文件移入回收站' };
            const sizeMb = (st.size / (1024 * 1024)).toFixed(1);
            const res = await dialog.showMessageBox(mainWindow, {
                type: 'question',
                buttons: ['取消', '移入回收站'],
                defaultId: 0,
                cancelId: 0,
                title: '确认将原文件移入回收站',
                message: `确定将原视频移入系统回收站以释放约 ${sizeMb} MB 空间吗？`,
                detail: `${path.basename(targetPath)}\n\n此操作不会永久删除文件，您随时可以从 Windows 回收站中还原。`,
            });
            if (res.response !== 1) return { trashed: false, canceled: true };
            await shell.trashItem(targetPath);
            return { trashed: true, freedBytes: st.size };
        } catch (err) {
            return { trashed: false, error: err?.message || '移入回收站失败' };
        }
    });

    // 批量把已压缩完成的多个原视频安全移入系统回收站（一次原生二次确认，可随时在回收站还原）
    handleTrusted('downloader:trash-files', async (_event, targetPaths) => {
        const list = [...new Set(Array.isArray(targetPaths) ? targetPaths : [])]
            .filter(p => typeof p === 'string' && p.trim() && path.isAbsolute(p));
        const valid = [];
        let totalBytes = 0;
        for (const fp of list) {
            try {
                if (fs.existsSync(fp)) {
                    const st = fs.statSync(fp);
                    if (st.isFile()) {
                        valid.push({ fp, size: st.size });
                        totalBytes += st.size;
                    }
                }
            } catch { }
        }
        if (!valid.length) return { trashedPaths: [], freedBytes: 0, error: '没有可清理的原视频文件' };
        const sizeLabel = totalBytes >= 1024 * 1024 * 1024
            ? `${(totalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
            : `${(totalBytes / (1024 * 1024)).toFixed(1)} MB`;
        const previewNames = valid.slice(0, 6).map(v => `· ${path.basename(v.fp)}`).join('\n')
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
            const ok = shell.writeShortcutLink(shortcutPath, 'replace', {
                target: process.execPath,
                cwd: exeDir,
                description: '视频工具箱 · 高速视频下载与智能压缩',
                icon: iconPath,
                iconIndex: 0,
                ...(edition.isDownloader ? { appUserModelId: 'com.videotoolbox.downloader' } : {}),
            });
            if (!ok) return { ok: false, error: '写入桌面快捷方式失败' };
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

    handleTrusted('select-directories', async () => {
        const result = await dialog.showOpenDialog(mainWindow, {
            properties: ['openDirectory', 'multiSelections'],
            title: '选择多个视频文件夹（每个文件夹创建一个任务）'
        });
        return !result.canceled ? result.filePaths : [];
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
            return result.filePaths;
        }
        return null;
    });

    handleTrusted('save-file', async (_event, options = {}) => {
        const dialogOpts = {
            title: options.title || '保存文件',
        };
        if (options.defaultPath) dialogOpts.defaultPath = options.defaultPath;
        if (options.filters) dialogOpts.filters = options.filters;
        const result = await dialog.showSaveDialog(mainWindow, dialogOpts);
        if (result.canceled || !result.filePath) {
            return { success: false, canceled: true };
        }
        if (typeof options.content === 'string' || Buffer.isBuffer(options.content)) {
            const fs = require('fs');
            await fs.promises.writeFile(result.filePath, options.content);
        }
        return { success: true, filePath: result.filePath };
    });

    handleTrusted('get-downloads-path', async () => {
        try { return require('./services/outputRoot').defaultOutputRoot(); } catch { return null; }
    });

    handleTrusted('show-item-in-folder', (event, fullPath) => {
        if (fullPath && typeof fullPath === 'string') shell.showItemInFolder(fullPath);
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
    mainWindow.setMenuBarVisibility(false);
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (!isTrustedRendererUrl(url, { packaged: app.isPackaged })) event.preventDefault();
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
        session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
        session.defaultSession.setPermissionCheckHandler(() => false);
    } catch (_) { }

    protocol.handle('local-media', async (request) => {
        let resolved = request.url;
        try {
            resolved = path.resolve(require('./services/mediaPaths').toPath(request.url));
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
            const ext = path.extname(resolved).toLowerCase();
            if (!allowedExtensions.includes(ext)) {
                console.error('[local-media] Access blocked for invalid extension:', ext);
                return new Response('Access Denied', { status: 403 });
            }

            if (!fs.existsSync(resolved)) {
                return new Response('Not Found', { status: 404 });
            }

            const stat = fs.statSync(resolved);
            if (!stat.isFile()) {
                return new Response('Access Denied', { status: 403 });
            }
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
            console.error('[local-media] Error:', e.message, 'File:', resolved);
            return new Response('Internal Error: ' + e.message, { status: 500 });
        }
    });

    setupFFmpegPath();
    require('./services/binaryWarmup').start(log);
    registerDownloaderIpc();
    registerApiHandlers();
    createWindow();
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});
