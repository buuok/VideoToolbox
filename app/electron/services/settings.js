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
const PROXY_ENC_PREFIX = 'VK_SAFE_PROXY_V1:';
const ALLOWED_PROXY_SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);
function getDownloadSettingsPath() { return path.join(getBackendDir(), 'download_settings.json'); }

function parseStrictDownloadProxy(raw) {
    const s = String(raw || '').trim();
    if (!s || /[\s"'\\`<>|\r\n\0\x00-\x1f\x7f]/.test(s)) return null;
    try {
        const u = new URL(s);
        if (!ALLOWED_PROXY_SCHEMES.has(u.protocol.toLowerCase()) || !u.hostname) return null;
        if (u.port) {
            const p = Number(u.port);
            if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
        }
        if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return null;
        return u.href.replace(/\/$/, '');
    } catch { return null; }
}

function getSafeStorageForProxy() {
    try {
        const { safeStorage } = require('electron');
        if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) return safeStorage;
    } catch { }
    return null;
}

function normalizeDownloadSettings(data) {
    const proxyRaw = String(data?.proxy ?? 'none').trim();
    const proxy = proxyRaw === '' || proxyRaw === 'none' ? 'none'
        : proxyRaw === 'auto' ? 'auto'
            : (parseStrictDownloadProxy(proxyRaw) || 'none');
    const browser = String(data?.cookies_browser || '').trim().toLowerCase();
    const cfRaw = String(data?.cookies_file || '').trim();
    const mp = require('./mediaPaths');
    let safeCf = '';
    if (cfRaw && !mp.isUncOrDevicePath(cfRaw) && path.extname(cfRaw).toLowerCase() === '.txt') {
        const resolvedCf = path.resolve(cfRaw);
        if (!mp.isUncOrDevicePath(resolvedCf)) {
            const underBackend = mp.isPathInsideDir(resolvedCf, getBackendDir());
            const isSymlink = (() => { try { return fs.existsSync(resolvedCf) && fs.lstatSync(resolvedCf).isSymbolicLink(); } catch { return true; } })();
            if (!underBackend && !isSymlink) safeCf = resolvedCf;
        }
    }
    return {
        proxy,
        cookies_browser: DOWNLOAD_BROWSERS.includes(browser) ? browser : '',
        cookies_file: safeCf,
    };
}

function loadDownloadSettings() {
    const raw = readJSON(getDownloadSettingsPath());
    if (!raw) return normalizeDownloadSettings({ proxy: 'none' });
    let decrypted = '';
    if (typeof raw.proxy_enc === 'string' && raw.proxy_enc.startsWith(PROXY_ENC_PREFIX)) {
        const ss = getSafeStorageForProxy();
        if (ss) {
            try { decrypted = ss.decryptString(Buffer.from(raw.proxy_enc.slice(PROXY_ENC_PREFIX.length), 'base64')); } catch { }
        }
    }
    const normalized = normalizeDownloadSettings(decrypted ? { ...raw, proxy: decrypted } : raw);
    if (!raw.proxy_enc && /:\/\/[^@\s]+@/.test(normalized.proxy) && getSafeStorageForProxy()) {
        try { saveDownloadSettings(normalized); } catch { }
    }
    return normalized;
}

function saveDownloadSettings(data) {
    const prev = loadDownloadSettings();
    const incoming = { ...(data || {}) };
    if (typeof incoming.proxy === 'string' && /:\/\/\*\*\*@/.test(incoming.proxy) && /:\/\/[^@\s]+@/.test(prev.proxy)) {
        try {
            const mu = new URL(incoming.proxy.replace('***@', ''));
            const pu = new URL(prev.proxy);
            if (mu.protocol === pu.protocol && mu.host === pu.host) incoming.proxy = prev.proxy;
        } catch { }
    }
    const next = normalizeDownloadSettings({ ...prev, ...incoming });
    const toDisk = { ...next };
    const ss = getSafeStorageForProxy();
    if (ss && /:\/\/[^@\s]+@/.test(next.proxy)) {
        toDisk.proxy = '';
        toDisk.proxy_enc = PROXY_ENC_PREFIX + ss.encryptString(next.proxy).toString('base64');
    } else {
        delete toDisk.proxy_enc;
    }
    writeJSON(getDownloadSettingsPath(), toDisk);
    return next;
}

function getDownloadSubscriptionsPath() { return path.join(getBackendDir(), 'download_subscriptions.json'); }
function normalizeSubscriptionItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const url = String(raw.url || '').trim();
    if (!/^https?:\/\//i.test(url)) return null;
    try {
        const u = new URL(url);
        if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
        if (require('./instagramEmbed').isPrivateOrLoopbackHost(u.hostname)) return null;
    } catch {
        return null;
    }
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
    if (!folderPath || typeof folderPath !== 'string' || !folderPath.trim()) {
        return Promise.reject(new Error('文件夹路径无效'));
    }
    const mp = require('./mediaPaths');
    let expandedPath = folderPath.trim();
    if (expandedPath === '~') {
        expandedPath = os.homedir();
    } else if (expandedPath.startsWith('~/') || expandedPath.startsWith('~\\')) {
        expandedPath = path.join(os.homedir(), expandedPath.slice(2));
    }
    if (mp.isUncOrDevicePath(expandedPath)) {
        return Promise.reject(new Error('安全策略：拒绝打开网络共享（UNC）或设备路径'));
    }
    if (!fs.existsSync(expandedPath)) {
        try {
            fs.mkdirSync(expandedPath, { recursive: true });
        } catch {
            return Promise.reject(new Error(`文件夹不存在且创建失败: ${expandedPath}`));
        }
    }
    let realTarget;
    try {
        realTarget = fs.realpathSync(expandedPath);
        if (mp.isUncOrDevicePath(realTarget) || !fs.statSync(realTarget).isDirectory()) {
            return Promise.reject(new Error('安全策略：目标不是本地文件夹，已拒绝执行 openPath'));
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
