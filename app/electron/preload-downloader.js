'use strict';
/**
 * 独立下载专版（视频工具箱）最小特权 Preload（完全兼容 Chromium sandbox: true）
 * - 零 Node.js `fs` / `path` / `child_process` 暴露
 * - 仅开放下载、压缩、实用工具实际使用的窄接口，文件读写均受主进程严格校验
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

let lastDroppedFilePaths = [];
function isWinPath(p) {
    return /^[a-zA-Z]:[\\/]/.test(p) || p.includes('\\');
}
function sepFor(p) {
    return isWinPath(String(p || '')) ? '\\' : '/';
}
function pathJoin(...parts) {
    const cleaned = parts.map(p => String(p || '')).filter(Boolean);
    if (!cleaned.length) return '';
    const sep = sepFor(cleaned[0]);
    return cleaned.map((part, i) => {
        if (i === 0) return part.replace(/[\\/]+$/, '');
        return part.replace(/^[\\/]+|[\\/]+$/g, '');
    }).filter(Boolean).join(sep);
}
function pathBasename(p) {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return idx >= 0 ? s.slice(idx + 1) : s;
}
function pathDirname(p) {
    const s = String(p || '').replace(/[\\/]+$/, '');
    const idx = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    if (idx < 0) return '';
    if (idx === 0) return s[0];
    if (idx === 2 && /^[a-zA-Z]:/.test(s)) return s.slice(0, 3);
    return s.slice(0, idx);
}
function toFileUrl(filePath) {
    if (!filePath || typeof filePath !== 'string') return '';
    const normalized = filePath.replace(/\\/g, '/');
    const prefixed = normalized.startsWith('/') ? normalized : `/${normalized}`;
    return 'local-media://' + prefixed.split('/').map(seg => encodeURIComponent(seg)).join('/');
}

window.addEventListener('drop', (e) => {
    try {
        const files = e.dataTransfer && e.dataTransfer.files;
        if (!files || !files.length) return;
        const paths = Array.from(files)
            .map((file) => {
                try { return webUtils.getPathForFile(file); } catch { return ''; }
            })
            .filter(Boolean);
        if (paths.length) {
            lastDroppedFilePaths = paths;
            try { ipcRenderer.sendSync('downloader:authorize-dropped-paths', paths); } catch { }
        }
    } catch { }
}, true);

const autoSavePath = (() => {
    try { return ipcRenderer.sendSync('downloader:get-autosave-path') || ''; } catch { return ''; }
})();

contextBridge.exposeInMainWorld('electronAPI', {
    isElectron: true,
    platform: process.platform,
    autoSavePath,

    apiCall: (endpoint, data = {}) => ipcRenderer.invoke('api-call', endpoint, data),

    selectDirectory: () => ipcRenderer.invoke('select-directory'),
    selectFiles: (options) => ipcRenderer.invoke('select-files', options),
    saveFile: (options) => ipcRenderer.invoke('save-file', options),
    getDownloadsPath: () => ipcRenderer.invoke('get-downloads-path'),

    // 窄化安全文件系统查询（主进程严格限制范围，绝不开放写文件或读配置文件）
    fsExists: (filePath) => {
        try { return !!ipcRenderer.sendSync('downloader:fs-exists', String(filePath || '')); } catch { return false; }
    },
    isDirectory: (filePath) => {
        try { return !!ipcRenderer.sendSync('downloader:is-directory', String(filePath || '')); } catch { return false; }
    },
    fsReaddir: (dirPath) => {
        try { return ipcRenderer.sendSync('downloader:fs-readdir', String(dirPath || '')) || []; } catch { return []; }
    },
    // 仅允许读取拖入的 .txt/.csv/.m3u/.m3u8 链接清单（<=2MB），拒绝一切密钥/配置/二进制文件
    readFileText: (filePath) => {
        try { return ipcRenderer.sendSync('downloader:read-text-list', String(filePath || '')) || null; } catch { return null; }
    },

    pathJoin,
    pathBasename,
    pathDirname,
    toFileUrl,

    getFilePath: (file) => {
        try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
    },
    consumeDroppedFilePaths: () => {
        const res = lastDroppedFilePaths.slice();
        lastDroppedFilePaths = [];
        return res;
    },

    // 安全打开媒体/文件夹（主进程强制校验目录或安全媒体扩展名，禁止执行脚本/可执行程序）
    openPath: (targetPath) => ipcRenderer.invoke('downloader:open-safe-path', String(targetPath || '')),
    showItemInFolder: (filePath) => {
        if (typeof filePath === 'string' && filePath.trim()) {
            ipcRenderer.invoke('show-item-in-folder', filePath).catch(() => {});
        }
    },

    readClipboardText: () => {
        try { return ipcRenderer.sendSync('downloader:read-clipboard') || ''; } catch { return ''; }
    },
    writeClipboardText: (text) => {
        try { ipcRenderer.sendSync('downloader:write-clipboard', String(text || '')); return true; } catch { return false; }
    },

    onVideoDownloadProgress: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('video-download-progress', handler);
        return () => ipcRenderer.removeListener('video-download-progress', handler);
    },
    onVideoCompressProgress: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('video-compress-progress', handler);
        return () => ipcRenderer.removeListener('video-compress-progress', handler);
    },
    onVideoToolProgress: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('video-tool-progress', handler);
        return () => ipcRenderer.removeListener('video-tool-progress', handler);
    },
    onVideoEditorProgress: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('video-editor-progress', handler);
        return () => ipcRenderer.removeListener('video-editor-progress', handler);
    },
    onRecorderUiEvent: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('recorder:ui-event', handler);
        return () => ipcRenderer.removeListener('recorder:ui-event', handler);
    },
    onRecorderCursor: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('recorder:cursor', handler);
        return () => ipcRenderer.removeListener('recorder:cursor', handler);
    },
    onMenuAction: (callback) => {
        const handler = (_e, data) => callback(data);
        ipcRenderer.on('downloader:menu-action', handler);
        return () => ipcRenderer.removeListener('downloader:menu-action', handler);
    },

    recorderAppendChunk: (sessionId, chunk) => ipcRenderer.invoke('recorder:append-chunk', sessionId, chunk),
    recorderRunCountdown: (opts) => ipcRenderer.invoke('recorder:countdown', opts || {}),
    recorderStartUi: (opts) => ipcRenderer.invoke('recorder:start-ui', opts || {}),
    recorderUpdateOverlayRegion: (region) => ipcRenderer.send('recorder:update-overlay-region', region),
    recorderStopUi: () => ipcRenderer.invoke('recorder:stop-ui'),
    recorderSetPaused: (paused) => ipcRenderer.invoke('recorder:set-paused', !!paused).catch(() => {}),
    recorderMinimizeMain: () => ipcRenderer.invoke('recorder:window-minimize').catch(() => {}),
    recorderRestoreMain: () => ipcRenderer.invoke('recorder:window-restore').catch(() => {}),
    recorderSetEditorWindowMode: (expanded) => ipcRenderer.invoke('recorder:set-editor-window-mode', !!expanded).catch(() => {}),

    setDownloaderBusy: (busy) => ipcRenderer.invoke('downloader:set-busy', !!busy).catch(() => {}),
    setTaskbarProgress: (progress, mode = 'normal') => ipcRenderer.invoke('downloader:set-progress', progress, mode).catch(() => {}),
    setWindowFullscreen: (flag) => ipcRenderer.invoke('downloader:set-fullscreen', flag).catch(() => ({ ok: false, fullscreen: false })),
    trashFileWithConfirm: (filePath) => ipcRenderer.invoke('downloader:trash-file', filePath),
    trashFilesWithConfirm: (filePaths) => ipcRenderer.invoke('downloader:trash-files', filePaths),
    createDesktopShortcut: () => ipcRenderer.invoke('downloader:create-desktop-shortcut'),
    notifyDownloadDone: (opts) => ipcRenderer.invoke('downloader:notify', opts || {}).catch(() => {}),
});
