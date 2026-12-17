'use strict';
/**
 * 视频工具箱 · 设置、临时目录与文件管理服务（独立纯净版）
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

function getBackendDir() {
    let dir = null;
    if (process.env.VIDEOKIT_RECOVERY_DATA) {
        dir = path.join(process.env.VIDEOKIT_RECOVERY_DATA, 'backend');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }
    if (process.env.VIDEOKIT_DATA_DIR) {
        dir = path.join(process.env.VIDEOKIT_DATA_DIR, 'backend');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }
    try {
        const { app } = require('electron');
        if (app && typeof app.getPath === 'function') {
            dir = path.join(app.getPath('userData'), 'backend');
        }
    } catch { }
    if (!dir) {
        dir = path.join(os.homedir(), '.videotoolbox', 'backend');
    }
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function getSecureTmpDir(subDir) {
    let baseDir;
    if (process.env.VIDEOKIT_CACHE_DIR) {
        const dir = path.join(process.env.VIDEOKIT_CACHE_DIR, subDir || '');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }
    if (process.env.VIDEOKIT_RECOVERY_DATA) {
        const dir = path.join(process.env.VIDEOKIT_RECOVERY_DATA, 'tmp', subDir || '');
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    }
    try {
        const { app } = require('electron');
        baseDir = path.join(app.getPath('userData'), 'tmp');
    } catch {
        baseDir = path.join(os.tmpdir(), 'videotoolbox_tmp');
    }
    const dir = subDir ? path.join(baseDir, subDir) : baseDir;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function secureTmpFile(prefix, ext) {
    const dir = getSecureTmpDir();
    return path.join(dir, `${prefix}_${crypto.randomUUID()}${ext || ''}`);
}

function readJSON(filePath) {
    if (!fs.existsSync(filePath)) return null;
    try { return JSON.parse(fs.readFileSync(filePath, 'utf-8')); } catch { return null; }
}

function writeJSON(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf-8');
}

const DOWNLOAD_BROWSERS = ['firefox', 'chrome', 'edge', 'brave', 'chromium', 'opera', 'vivaldi'];
function getDownloadSettingsPath() { return path.join(getBackendDir(), 'download_settings.json'); }

function normalizeDownloadSettings(data) {
    const proxyRaw = String(data?.proxy ?? 'none').trim();
    const proxy = proxyRaw === '' || proxyRaw === 'none' ? 'none'
        : proxyRaw === 'auto' ? 'auto'
            : (/^(socks5h?|socks4a?|https?):\/\/[^\s]+$/i.test(proxyRaw) ? proxyRaw : 'none');
    const browser = String(data?.cookies_browser || '').trim().toLowerCase();
    return {
        proxy,
        cookies_browser: DOWNLOAD_BROWSERS.includes(browser) ? browser : '',
        cookies_file: String(data?.cookies_file || '').trim(),
    };
}

function loadDownloadSettings() {
    const raw = readJSON(getDownloadSettingsPath());
    return normalizeDownloadSettings(raw || { proxy: 'none' });
}

function saveDownloadSettings(data) {
    const next = normalizeDownloadSettings({ ...loadDownloadSettings(), ...(data || {}) });
    writeJSON(getDownloadSettingsPath(), next);
    return next;
}

function getDownloadSubscriptionsPath() { return path.join(getBackendDir(), 'download_subscriptions.json'); }
function normalizeSubscriptionItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    const seen = Array.isArray(raw.seen_ids)
        ? [...new Set(raw.seen_ids.map(x => String(x || '').trim()).filter(Boolean))].slice(-600)
        : [];
    return {
        id: String(raw.id || crypto.randomUUID()),
        url,
        title: String(raw.title || url).trim().slice(0, 120),
        platform: String(raw.platform || 'other').trim(),
        hide_shorts: raw.hide_shorts !== false,
        use_subfolder: raw.use_subfolder !== false,
        seen_ids: seen,
        last_checked_at: Number(raw.last_checked_at) || 0,
        last_new_count: Math.max(0, Number(raw.last_new_count) || 0),
        created_at: Number(raw.created_at) || Date.now(),
    };
}
function loadDownloadSubscriptions() {
    const raw = readJSON(getDownloadSubscriptionsPath());
    const list = Array.isArray(raw?.items) ? raw.items.map(normalizeSubscriptionItem).filter(Boolean) : [];
    return { items: list };
}
function saveDownloadSubscriptions(items) {
    const clean = (Array.isArray(items) ? items : []).map(normalizeSubscriptionItem).filter(Boolean).slice(0, 100);
    writeJSON(getDownloadSubscriptionsPath(), { items: clean });
    return { items: clean };
}

function openFolder(folderPath) {
    if (!folderPath || typeof folderPath !== 'string' || !fs.existsSync(folderPath)) {
        return Promise.reject(new Error(`文件夹不存在: ${folderPath}`));
    }
    let realTarget;
    try {
        realTarget = fs.realpathSync(folderPath);
        if (!fs.statSync(realTarget).isDirectory()) {
            return Promise.reject(new Error('安全策略：目标不是文件夹，已拒绝执行 openPath'));
        }
    } catch (err) {
        return Promise.reject(new Error('文件夹校验失败: ' + err.message));
    }
    try {
        const { shell } = require('electron');
        return shell.openPath(realTarget).then((errMsg) => {
            if (errMsg) throw new Error(errMsg);
            return { message: '已打开' };
        });
    } catch (err) {
        return Promise.reject(new Error('打开文件夹失败: ' + err.message));
    }
}

module.exports = {
    getBackendDir,
    getSecureTmpDir,
    secureTmpFile,
    readJSON,
    writeJSON,
    loadDownloadSettings,
    saveDownloadSettings,
    normalizeDownloadSettings,
    loadDownloadSubscriptions,
    saveDownloadSubscriptions,
    openFolder,
};
