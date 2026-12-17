'use strict';
// IPC 来源校验（严禁通配信任任意 data:text/html；受控隐藏窗口必须由主进程显式登记 webContents.id）。
const path = require('path');
const { fileURLToPath } = require('url');

const TRUSTED_PAGES = [
    'dist/index.html',
    'dist/downloader.html',
    'src/index.html',
    'electron/isolated-wysiwyg-renderer.html',
    'electron/shadow-renderer.html',
    'electron/audio-renderer.html',
];

const trustedWorkerIds = new Set();

function registerTrustedWebContents(wc) {
    if (!wc || typeof wc.id !== 'number') return;
    trustedWorkerIds.add(wc.id);
    if (typeof wc.once === 'function') {
        wc.once('destroyed', () => { trustedWorkerIds.delete(wc.id); });
    }
}

function isTrustedWebContents(wc) {
    return !!(wc && typeof wc.id === 'number' && trustedWorkerIds.has(wc.id));
}

function samePath(a, b) {
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isTrustedRendererUrl(value, { packaged = true, port = 5173 } = {}) {
    try {
        const url = new URL(value);
        if (url.username || url.password) return false;
        if (!packaged && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
            && url.port === String(port) && ['/', '/index.html'].includes(url.pathname)) return true;
        if (url.protocol !== 'file:') return false;
        const target = path.resolve(fileURLToPath(url));
        const root = path.resolve(__dirname, '../..');
        return TRUSTED_PAGES.some(page => samePath(path.resolve(root, page), target));
    } catch {
        return false;
    }
}

function assertTrustedRenderer(event) {
    const { app } = require('electron');
    const frame = event?.senderFrame;
    if (!frame || frame !== event.sender.mainFrame) {
        throw new Error('拒绝不受信任的页面调用桌面接口');
    }
    if (isTrustedWebContents(event.sender)) return;
    if (!isTrustedRendererUrl(frame.url, {
        packaged: app?.isPackaged ?? true,
        port: Number(process.env.VITE_PORT) || 5173,
    })) {
        throw new Error('拒绝不受信任的页面调用桌面接口');
    }
}

function guardIpcMain(ipcMain) {
    const guarded = Object.create(ipcMain);
    guarded.handle = (channel, listener) => ipcMain.handle(channel, (event, ...args) => {
        assertTrustedRenderer(event);
        return listener(event, ...args);
    });
    return guarded;
}

module.exports = {
    isTrustedRendererUrl,
    assertTrustedRenderer,
    guardIpcMain,
    registerTrustedWebContents,
    isTrustedWebContents,
};
