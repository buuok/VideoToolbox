'use strict';
/**
 * 视频工具箱 (VideoToolbox) · Electron 主进程（独立安全沙箱架构）
 * - contextIsolation: true / nodeIntegration: false / sandbox: true / 严格 CSP
 * - 全局拒绝未授权敏感权限请求，收紧 local-media:// 仅服务媒体与图片文件
 * - 适配 Windows 11 GPU 兼容安全模式（--videokit-safe-mode）、单实例唤起、托盘与任务栏进度
 */
const { app, BrowserWindow, ipcMain, dialog, shell, clipboard, protocol, session, Notification, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { assertTrustedRenderer, isTrustedRendererUrl } = require('./services/trustedRenderer');
const { registerApiHandlers } = require('./apiRouter');
const binaryWarmup = require('./services/binaryWarmup');

if (process.argv.includes('--videokit-safe-mode')) {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
}

if (process.platform === 'win32') {
    app.setAppUserModelId('com.videotoolbox.app');
}

protocol.registerSchemesAsPrivileged([
    { scheme: 'local-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

let mainWindow = null;
let appTray = null;
let downloaderBusy = false;

const SAFE_MEDIA_MIME = {
    '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
    '.mov': 'video/quicktime', '.avi': 'video/x-msvideo', '.m4v': 'video/x-m4v', '.ts': 'video/mp2t',
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg', '.opus': 'audio/opus',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
};
const SAFE_OPEN_EXTS = new Set([...Object.keys(SAFE_MEDIA_MIME), '.srt', '.ass', '.ssa', '.vtt', '.lrc', '.txt']);

function resolveIconPath(name) {
    const candidates = [
        path.join(process.resourcesPath || '', name),
        path.join(path.dirname(process.execPath), name),
        path.join(__dirname, '..', 'assets', 'downloader-icons', name),
    ];
    return candidates.find(p => p && fs.existsSync(p)) || '';
}

function setupLocalMediaProtocol() {
    protocol.handle('local-media', async (request) => {
        try {
            const parsed = new URL(request.url);
            let filePath = decodeURIComponent(parsed.pathname);
            if (process.platform === 'win32' && /^\/[a-zA-Z]:/.test(filePath)) filePath = filePath.slice(1);
            const ext = path.extname(filePath).toLowerCase();
            const mimeType = SAFE_MEDIA_MIME[ext];
            if (!mimeType) return new Response('Forbidden file type', { status: 403 });
            const realPath = fs.realpathSync(filePath);
            const stat = fs.statSync(realPath);
            if (!stat.isFile()) return new Response('Not a file', { status: 403 });

            const extraHeaders = ext === '.svg' ? { 'Content-Security-Policy': 'sandbox' } : {};
            const range = request.headers.get('range');
            if (range) {
                const match = range.match(/bytes=(\d+)-(\d*)/);
                if (match) {
                    const start = parseInt(match[1], 10);
                    const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
                    if (start > end || start >= stat.size) {
                        return new Response('Range Not Satisfiable', { status: 416 });
                    }
                    const stream = fs.createReadStream(realPath, { start, end });
                    return new Response(stream, {
                        status: 206,
                        headers: {
                            'Content-Type': mimeType,
                            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
                            'Accept-Ranges': 'bytes',
                            'Content-Length': String(end - start + 1),
                            ...extraHeaders,
                        },
                    });
                }
            }
            const stream = fs.createReadStream(realPath);
            return new Response(stream, {
                status: 200,
                headers: {
                    'Content-Type': mimeType,
                    'Content-Length': String(stat.size),
                    'Accept-Ranges': 'bytes',
                    ...extraHeaders,
                },
            });
        } catch {
            return new Response('Not Found', { status: 404 });
        }
    });
}

function registerSafeIpc() {
    const handleTrusted = (ch, fn) => ipcMain.handle(ch, (event, ...args) => {
        assertTrustedRenderer(event);
        return fn(event, ...args);
    });
    const onSyncTrusted = (ch, fn) => ipcMain.on(ch, (event, ...args) => {
        try {
            assertTrustedRenderer(event);
            event.returnValue = fn(event, ...args);
        } catch {
            event.returnValue = null;
        }
    });

    onSyncTrusted('downloader:get-autosave-path', () => {
        const base = process.env.VIDEOKIT_RECOVERY_DATA || app.getPath('userData');
        return path.join(base, 'autosave');
    });
    onSyncTrusted('downloader:fs-exists', (_e, p) => {
        try { return !!(typeof p === 'string' && p.trim() && fs.existsSync(p)); } catch { return false; }
    });
    onSyncTrusted('downloader:is-directory', (_e, p) => {
        try { return !!(typeof p === 'string' && p.trim() && fs.statSync(p).isDirectory()); } catch { return false; }
    });
    onSyncTrusted('downloader:fs-readdir', (_e, p) => {
        try {
            if (typeof p !== 'string' || !p.trim()) return [];
            const real = fs.realpathSync(p);
            if (!fs.statSync(real).isDirectory()) return [];
            return fs.readdirSync(real).slice(0, 5000);
        } catch { return []; }
    });
    onSyncTrusted('downloader:read-text-list', (_e, p) => {
        try {
            if (typeof p !== 'string' || !p.trim()) return null;
            const ext = path.extname(p).toLowerCase();
            if (!['.txt', '.csv', '.m3u', '.m3u8'].includes(ext)) return null;
            const real = fs.realpathSync(p);
            const st = fs.statSync(real);
            if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
            return fs.readFileSync(real, 'utf8');
        } catch { return null; }
    });
    onSyncTrusted('downloader:read-clipboard', () => {
        try { return clipboard.readText() || ''; } catch { return ''; }
    });
    onSyncTrusted('downloader:write-clipboard', (_e, t) => {
        try { clipboard.writeText(String(t || '')); return true; } catch { return false; }
    });

    handleTrusted('downloader:open-safe-path', async (_e, targetPath) => {
        const p = String(targetPath || '').trim();
        if (!p || !fs.existsSync(p)) return '文件或文件夹不存在';
        const real = fs.realpathSync(p);
        const st = fs.statSync(real);
        if (st.isDirectory()) return await shell.openPath(real);
        if (st.isFile() && SAFE_OPEN_EXTS.has(path.extname(real).toLowerCase())) {
            return await shell.openPath(real);
        }
        return '安全策略：仅允许打开文件夹或安全的音视频/字幕/图片文件';
    });

    handleTrusted('select-directory', async () => {
        const r = await dialog.showOpenDialog(mainWindow, { properties: ['openDirectory'] });
        return r.canceled ? null : r.filePaths[0];
    });
    handleTrusted('select-files', async (_e, options = {}) => {
        const props = ['openFile'];
        if (options.multiple) props.push('multiSelections');
        const r = await dialog.showOpenDialog(mainWindow, {
            title: options.title || '选择文件',
            properties: props,
            filters: Array.isArray(options.filters) ? options.filters : undefined,
        });
        return r.canceled ? [] : r.filePaths;
    });
    handleTrusted('save-file', async (_e, options = {}) => {
        const r = await dialog.showSaveDialog(mainWindow, {
            title: options.title || '保存文件',
            defaultPath: options.defaultPath,
            filters: Array.isArray(options.filters) ? options.filters : undefined,
        });
        return r.canceled ? null : r.filePath;
    });
    handleTrusted('get-downloads-path', () => require('./services/outputRoot').defaultOutputRoot());
    handleTrusted('show-item-in-folder', (_e, p) => {
        if (typeof p === 'string' && p.trim() && fs.existsSync(p)) shell.showItemInFolder(p);
    });
    handleTrusted('downloader:set-busy', (_e, busy) => { downloaderBusy = !!busy; });
    handleTrusted('downloader:set-progress', (_e, progress, mode = 'normal') => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const p = Number(progress);
        if (!Number.isFinite(p) || p < 0) mainWindow.setProgressBar(-1);
        else mainWindow.setProgressBar(Math.max(0, Math.min(1, p)), { mode });
    });
    handleTrusted('downloader:trash-file', async (_e, fp) => {
        if (!fp || !fs.existsSync(fp)) return { ok: false, error: '文件不存在' };
        await shell.trashItem(path.resolve(fp));
        return { ok: true };
    });
    handleTrusted('downloader:trash-files', async (_e, list) => {
        let count = 0;
        for (const fp of (Array.isArray(list) ? list : [])) {
            if (fp && fs.existsSync(fp)) { await shell.trashItem(path.resolve(fp)); count++; }
        }
        return { ok: true, count };
    });
    handleTrusted('downloader:notify', (_e, opts = {}) => {
        if (!Notification.isSupported()) return;
        const n = new Notification({
            title: String(opts.title || '视频工具箱'),
            body: String(opts.body || ''),
            icon: resolveIconPath('app-icon-256.png') || undefined,
        });
        if (opts.openDir && typeof opts.openDir === 'string') {
            n.on('click', () => {
                try {
                    const real = fs.realpathSync(opts.openDir);
                    if (fs.statSync(real).isDirectory()) shell.openPath(real);
                } catch { }
            });
        }
        n.show();
    });
    handleTrusted('downloader:create-desktop-shortcut', async () => {
        if (process.platform !== 'win32') return { ok: false, error: '仅支持 Windows 创建桌面快捷方式' };
        const desktop = app.getPath('desktop');
        const lnk = path.join(desktop, '视频工具箱.lnk');
        const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const script = '$ws=New-Object -ComObject WScript.Shell; $s=$ws.CreateShortcut($env:VT_LNK); $s.TargetPath=$env:VT_EXE; $s.WorkingDirectory=$env:VT_DIR; $s.Description="视频工具箱"; $s.Save()';
        return new Promise((resolve) => {
            execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
                windowsHide: true,
                env: { ...process.env, VT_LNK: lnk, VT_EXE: process.execPath, VT_DIR: path.dirname(process.execPath) },
            }, (err) => resolve(err ? { ok: false, error: err.message } : { ok: true, path: lnk }));
        });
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
        if (downloaderBusy && !process.env.VIDEOKIT_RECOVERY_SMOKE) {
            const ans = dialog.showMessageBoxSync(mainWindow, {
                type: 'warning',
                buttons: ['继续后台完成', '强制退出'],
                defaultId: 0,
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
            const img = nativeImage.createFromPath(trayIconPath);
            appTray = new Tray(img);
            appTray.setToolTip('视频工具箱');
            appTray.setContextMenu(Menu.buildFromTemplate([
                { label: '显示主窗口', click: () => { mainWindow?.show(); mainWindow?.focus(); } },
                { type: 'separator' },
                { label: '退出视频工具箱', click: () => { downloaderBusy = false; app.quit(); } },
            ]));
            appTray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
        } catch { }
    }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
        }
    });
    app.whenReady().then(() => {
        session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
        session.defaultSession.setPermissionCheckHandler(() => false);
        setupLocalMediaProtocol();
        registerSafeIpc();
        registerApiHandlers();
        binaryWarmup.start(console.log);
        createWindow();
    });
    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') app.quit();
    });
}
