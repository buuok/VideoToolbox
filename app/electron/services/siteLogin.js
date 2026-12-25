/**
 * 软件内登录 Instagram / Facebook（11-26）
 * 打开独立登录窗口（独立持久会话 persist:vk-site-login，不碰主界面会话、没有任何本软件接口），
 * 用户自己在窗口里登录；关闭窗口时把这两个网站的 cookies 导出为 Netscape cookies.txt，
 * 存在本软件数据目录 backend/site_cookies.txt，下载时自动交给 yt-dlp（--cookies）。
 * 不记录、不上传 cookie 内容。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const cdpClient = require('./cdpClient');

const COOKIE_ENC_PREFIX = 'VK_SAFE_COOKIE_V1:';

function getSafeStorage() {
    try {
        const { safeStorage } = require('electron');
        if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
            return safeStorage;
        }
    } catch { }
    return null;
}

function encryptedCookiePath(file) {
    return String(file || '').replace(/\.txt$/i, '.enc');
}

function isDefaultManagedCookiePath(file) {
    try {
        const p = path.resolve(file);
        return p === path.resolve(cookiesFilePath()) || p === path.resolve(youtubeCookiesFilePath());
    } catch { return false; }
}

function readCookiePlainText(file) {
    if (!file) return '';
    const ss = getSafeStorage();
    const encPath = encryptedCookiePath(file);
    // 1) 优先读取 DPAPI 加密副本（.enc）
    if (ss && encPath !== file && fs.existsSync(encPath)) {
        try {
            const raw = fs.readFileSync(encPath, 'utf8').trim();
            if (raw.startsWith(COOKIE_ENC_PREFIX)) {
                return ss.decryptString(Buffer.from(raw.slice(COOKIE_ENC_PREFIX.length), 'base64'));
            }
        } catch { return ''; }
    }
    // 2) 读取指定路径（兼容自定义测试文件或旧版明文文件，运行在 Electron 下自动迁移为加密存储并删除旧明文）
    if (!fs.existsSync(file)) return '';
    try {
        const raw = fs.readFileSync(file, 'utf8');
        if (raw.startsWith(COOKIE_ENC_PREFIX)) {
            if (!ss) return '';
            return ss.decryptString(Buffer.from(raw.slice(COOKIE_ENC_PREFIX.length).trim(), 'base64'));
        }
        if (ss && isDefaultManagedCookiePath(file) && encPath !== file) {
            try {
                const enc = COOKIE_ENC_PREFIX + ss.encryptString(raw).toString('base64');
                fs.mkdirSync(path.dirname(encPath), { recursive: true });
                fs.writeFileSync(encPath, enc, { encoding: 'utf8', mode: 0o600 });
                fs.unlinkSync(file);
            } catch { }
        }
        return raw;
    } catch { return ''; }
}

function hasCookieStorage(file) {
    if (!file) return false;
    const encPath = encryptedCookiePath(file);
    return (encPath !== file && fs.existsSync(encPath)) || fs.existsSync(file);
}

let _authTmpSwept = false;
function sweepStaleAuthTempFiles() {
    if (_authTmpSwept) return;
    _authTmpSwept = true;
    try {
        const authDir = require('./settings').getSecureTmpDir('auth');
        const cutoff = Date.now() - 2 * 3600 * 1000;
        for (const entry of fs.readdirSync(authDir, { withFileTypes: true })) {
            if (!entry.isFile() || !/^vk-(?:ck|aria)-[0-9a-f]+\.(?:txt|conf)$/i.test(entry.name)) continue;
            const fp = path.join(authDir, entry.name);
            try {
                if (fs.statSync(fp).mtimeMs < cutoff) fs.unlinkSync(fp);
            } catch { }
        }
    } catch { }
}

/** 解密 Cookie 到应用私有短期随机临时文件供单次 yt-dlp 调用，调用方须在 finally 中执行 cleanup() */
function materializeTempCookieFile(kind = 'site') {
    sweepStaleAuthTempFiles();
    const file = kind === 'youtube' ? youtubeCookiesFilePath() : cookiesFilePath();
    if (!hasCookieStorage(file)) return null;
    const plain = readCookiePlainText(file);
    if (!plain || !plain.trim()) return null;
    const authDir = require('./settings').getSecureTmpDir('auth');
    const tmpFile = path.join(authDir, `vk-ck-${crypto.randomBytes(12).toString('hex')}.txt`);
    fs.writeFileSync(tmpFile, plain, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    return {
        filePath: tmpFile,
        cleanup: () => { try { fs.unlinkSync(tmpFile); } catch { } },
    };
}

function isYoutubeHttpsUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        return u.protocol === 'https:' && matchesDomain(u.hostname, ['youtube.com']);
    } catch { return false; }
}

function pendingClearSitesPath() {
    return path.join(require('./settings').getBackendDir(), 'login_clear_sites.json');
}
function loadPendingClearSites() {
    try {
        const arr = JSON.parse(fs.readFileSync(pendingClearSitesPath(), 'utf8'));
        return new Set(Array.isArray(arr) ? arr.map(String) : []);
    } catch { return new Set(); }
}
function savePendingClearSites(set) {
    try {
        const fp = pendingClearSitesPath();
        if (!set.size) { try { fs.unlinkSync(fp); } catch { } return; }
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        fs.writeFileSync(fp, JSON.stringify([...set]), 'utf8');
    } catch { }
}

const SITES = {
    instagram: {
        name: 'Instagram',
        url: 'https://www.instagram.com/accounts/login/',
        domains: ['instagram.com'],
        allowedLoginHosts: ['instagram.com', 'facebook.com', 'fbcdn.net', 'meta.com'],
        loginCookie: 'sessionid',
    },
    facebook: {
        name: 'Facebook',
        url: 'https://www.facebook.com/login/',
        domains: ['facebook.com'],
        allowedLoginHosts: ['facebook.com', 'fb.com', 'meta.com', 'messenger.com'],
        loginCookies: ['c_user'],
        requiredAll: ['c_user', 'xs'],
        loginCookie: 'c_user',
    },
    youtube: {
        name: 'YouTube',
        url: 'https://www.youtube.com/signin?action_handle_signin=true&app=desktop&next=%2F',
        domains: ['youtube.com', 'youtu.be'],
        allowedLoginHosts: ['youtube.com', 'youtu.be', 'google.com', 'accounts.google.com', 'accounts.youtube.com', 'myaccount.google.com'],
        loginCookies: ['SAPISID', '__Secure-3PAPISID', 'LOGIN_INFO', 'SID'],
        loginCookie: 'SAPISID',
    },
};
const PARTITION = 'persist:vk-site-login';
const ALL_DOMAINS = Object.values(SITES).flatMap(s => s.domains);

function cookiesFilePath() {
    return path.join(require('./settings').getBackendDir(), 'site_cookies.txt');
}

function youtubeCookiesFilePath(baseFile) {
    if (!baseFile) return path.join(require('./settings').getBackendDir(), 'youtube_cookies.txt');
    return baseFile.replace(/(\.[^.\\/]+)?$/, '.youtube$1');
}

function hasValidLoginCookie(rows, site, now) {
    const names = Array.isArray(site.loginCookies) ? site.loginCookies : [site.loginCookie];
    return rows.some(r => r.length >= 7
        && matchesDomain(r[0].replace(/^#HttpOnly_/, ''), site.domains)
        && names.includes(r[5])
        && (r[4] === '0' || Number(r[4]) > now));
}

const matchesDomain = (cookieDomain, domains) => {
    const d = String(cookieDomain || '').replace(/^\./, '').toLowerCase();
    return domains.some(x => d === x || d.endsWith('.' + x));
};

/** Electron cookie 列表 → Netscape cookies.txt 文本（yt-dlp 可读） */
function toNetscape(cookies) {
    const lines = ['# Netscape HTTP Cookie File', '# 由 VideoKit 软件内登录生成，请勿分享此文件', ''];
    for (const c of cookies) {
        if (!c || !c.name || /[\t\r\n]/.test(`${c.name}${c.value}${c.domain}${c.path}`)) continue;
        const hostOnly = c.hostOnly === true;
        const domain = hostOnly ? String(c.domain).replace(/^\./, '') : (String(c.domain).startsWith('.') ? c.domain : '.' + c.domain);
        lines.push([
            c.httpOnly ? `#HttpOnly_${domain}` : domain,
            hostOnly ? 'FALSE' : 'TRUE',
            c.path || '/',
            c.secure ? 'TRUE' : 'FALSE',
            c.session || !c.expirationDate ? '0' : String(Math.floor(c.expirationDate)),
            c.name,
            c.value ?? '',
        ].join('\t'));
    }
    return lines.join('\n') + '\n';
}

/** 读现有 Cookie（自动透明解密），判断各站是否已登录（只看 cookie 名字和是否过期，不读值） */
function status(file = cookiesFilePath(), ytFile = null) {
    const defaultPath = cookiesFilePath();
    const resolvedYt = ytFile || (file === defaultPath ? youtubeCookiesFilePath() : youtubeCookiesFilePath(file));
    const result = {};
    const now = Date.now() / 1000;
    const parseRows = f => {
        const text = readCookiePlainText(f);
        return text.split(/\r?\n/).filter(l => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_'))).map(l => l.split('\t'));
    };
    const igFbRows = parseRows(file);
    const ytRows = parseRows(resolvedYt);
    for (const [key, site] of Object.entries(SITES)) {
        const rows = key === 'youtube' ? ytRows : igFbRows;
        result[key] = hasValidLoginCookie(rows, site, now);
    }
    return { file: hasCookieStorage(file) ? file : '', youtubeFile: hasCookieStorage(resolvedYt) ? resolvedYt : '', ...result };
}

function hasSessionSiteLogin(allCookies, siteKey) {
    const site = SITES[siteKey];
    if (!site) return false;
    const now = Date.now() / 1000;
    const siteCookies = allCookies.filter(c => c && matchesDomain(c.domain, site.domains)
        && (c.session || !c.expirationDate || Number(c.expirationDate) > now));
    const names = new Set(siteCookies.map(c => c.name));
    if (Array.isArray(site.requiredAll) && site.requiredAll.length) {
        return site.requiredAll.every(k => names.has(k));
    }
    const candidates = Array.isArray(site.loginCookies) ? site.loginCookies : [site.loginCookie];
    return candidates.some(k => names.has(k));
}

function normalizeCdpCookies(cdpCookies) {
    return (Array.isArray(cdpCookies) ? cdpCookies : []).map(c => {
        const exp = Number(c.expires) || 0;
        const domain = String(c.domain || '');
        return {
            domain,
            hostOnly: !domain.startsWith('.'),
            path: c.path || '/',
            secure: !!c.secure,
            httpOnly: !!c.httpOnly,
            session: !!c.session || exp <= 0,
            expirationDate: exp > 0 ? exp : 0,
            name: String(c.name || ''),
            value: String(c.value ?? ''),
        };
    });
}

function saveSiteCookieList(allCookies, targetSiteKey = '') {
    const igFbFile = cookiesFilePath();
    const ytFile = youtubeCookiesFilePath();
    const igFbSites = targetSiteKey
        ? (targetSiteKey === 'youtube' ? [] : [targetSiteKey])
        : ['instagram', 'facebook'];
    if (igFbSites.length) {
        const targetDomains = igFbSites.flatMap(k => SITES[k].domains);
        const mine = allCookies.filter(c => matchesDomain(c.domain, targetDomains));
        if (mine.length) {
            const keep = readRows(igFbFile).filter(l => !igFbSites.includes(siteOfDomain(l.split('\t')[0].replace(/^#HttpOnly_/, ''))));
            const fresh = toNetscape(mine).split('\n').filter(l => l && !l.startsWith('# ') && l !== '');
            writeCookieFile(igFbFile, [...keep, ...fresh]);
        }
    }
    if (!targetSiteKey || targetSiteKey === 'youtube') {
        const hasYtAuth = hasSessionSiteLogin(allCookies, 'youtube');
        const ytSaveDomains = hasYtAuth ? [...SITES.youtube.domains, 'google.com'] : SITES.youtube.domains;
        const ytMine = allCookies.filter(c => matchesDomain(c.domain, ytSaveDomains));
        if (ytMine.length) {
            const freshYt = toNetscape(ytMine).split('\n').filter(l => l && !l.startsWith('# ') && l !== '');
            writeCookieFile(ytFile, freshYt);
        }
    }
    const count = targetSiteKey
        ? allCookies.filter(c => matchesDomain(c.domain, SITES[targetSiteKey].domains)).length
        : allCookies.filter(c => matchesDomain(c.domain, ALL_DOMAINS)).length;
    return { count, ...status(igFbFile, ytFile) };
}

async function exportCookies(ses, targetSiteKey = '') {
    const all = await ses.cookies.get({});
    return saveSiteCookieList(all, targetSiteKey);
}

/** 查找本机已安装的正版 Chromium 系浏览器（Chrome 优先，其次 Windows 自带 Edge / Brave） */
function findSystemChromium() {
    if (process.platform === 'win32') {
        const pf = process.env.ProgramFiles || 'C:\\Program Files';
        const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
        const local = process.env.LOCALAPPDATA || '';
        const candidates = [
            { name: 'Google Chrome', exe: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe') },
            { name: 'Google Chrome', exe: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe') },
            { name: 'Google Chrome', exe: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe') },
            { name: 'Microsoft Edge', exe: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
            { name: 'Microsoft Edge', exe: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
            { name: 'Brave', exe: path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
            { name: 'Brave', exe: path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
        ];
        return candidates.find(c => fs.existsSync(c.exe)) || null;
    }
    if (process.platform === 'darwin') {
        const candidates = [
            { name: 'Google Chrome', exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
            { name: 'Microsoft Edge', exe: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
            { name: 'Brave', exe: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' },
        ];
        return candidates.find(c => fs.existsSync(c.exe)) || null;
    }
    return null;
}

let openWindow = null;
let activeBrowserLogin = false;
let activeLoginCanceller = null;
let activeLoginFinisher = null;

function getLoginBrowserInfo() {
    const b = findSystemChromium();
    return { available: !!b, name: b?.name || '', exe: b?.exe || '' };
}

function finishLogin() {
    if (typeof activeLoginFinisher === 'function') {
        try { activeLoginFinisher(); } catch { }
        return { finishing: true };
    }
    if (openWindow && !openWindow.isDestroyed()) {
        try { openWindow.close(); } catch { }
        return { finishing: true };
    }
    return { finishing: false };
}

function cancelLogin() {
    if (typeof activeLoginCanceller === 'function') {
        try { activeLoginCanceller(); } catch { }
        return { cancelled: true };
    }
    if (openWindow && !openWindow.isDestroyed()) {
        try { openWindow.close(); } catch { }
        return { cancelled: true };
    }
    return { cancelled: false };
}

/** 构造剥离了 Electron / Crashpad / 应用临时目录污染的纯净系统环境变量，使正版浏览器与用户桌面双击启动完全一致 */
function buildCleanBrowserEnv() {
    const clean = { ...process.env };
    for (const k of Object.keys(clean)) {
        if (/^(CHROME_|ELECTRON_|VIDEOKIT_|GOOGLE_API_KEY|NODE_OPTIONS|PYTHONPYCACHEPREFIX)/i.test(k)) {
            delete clean[k];
        }
    }
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
        const sysTmp = path.join(process.env.LOCALAPPDATA, 'Temp');
        if (fs.existsSync(sysTmp)) {
            clean.TEMP = sysTmp;
            clean.TMP = sysTmp;
        }
    }
    return clean;
}

function sanitizeBrowserProxyArg(proxy) {
    if (!proxy) return '';
    try {
        const pu = new URL(String(proxy).trim());
        if (/^(https?|socks[45]h?):$/i.test(pu.protocol) && pu.hostname && !/[\s"'\\]/.test(pu.host)) {
            const proto = pu.protocol.toLowerCase().replace(/^socks5h:$/, 'socks5:');
            return `${proto}//${pu.host}`;
        }
    } catch { }
    return '';
}

function requestGracefulProcessClose(proc) {
    if (!proc || !proc.pid || proc.exitCode !== null) return;
    if (process.platform === 'win32') {
        const tk = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        // 不加 /F：向浏览器顶层窗口发送 WM_CLOSE，确保 Chromium 将内存中的 Cookie SQLite WAL 完整刷盘后正常退出
        spawn(tk, ['/PID', String(proc.pid)], { windowsHide: true, stdio: 'ignore' });
        setTimeout(() => {
            if (proc.exitCode === null) {
                spawn(tk, ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            }
        }, 4500).unref?.();
    } else {
        try { proc.kill('SIGTERM'); } catch { }
    }
}

function forceKillProcessTree(proc) {
    if (!proc || !proc.pid || proc.exitCode !== null) return;
    if (process.platform === 'win32') {
        spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
        try { proc.kill('SIGKILL'); } catch { }
    }
}

async function waitForCdpWsUrl(activePortFile, isExitedFn, timeoutMs = 12000) {
    let activePort = 0;
    let wsUrl = '';
    const deadline = Date.now() + timeoutMs;
    while (!isExitedFn() && Date.now() < deadline) {
        try {
            if (fs.existsSync(activePortFile)) {
                const lines = fs.readFileSync(activePortFile, 'utf8').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
                const pNum = parseInt(lines[0], 10);
                if (Number.isInteger(pNum) && pNum >= 1 && pNum <= 65535) {
                    activePort = pNum;
                    if (lines[1] && /^\/devtools\/browser\/[0-9a-fA-F-]+$/.test(lines[1])) {
                        wsUrl = `ws://127.0.0.1:${activePort}${lines[1]}`;
                        break;
                    }
                    const info = await cdpClient.httpGetJson(`http://127.0.0.1:${activePort}/json/version`, 800);
                    if (info?.webSocketDebuggerUrl) { wsUrl = info.webSocketDebuggerUrl; break; }
                }
            }
        } catch { }
        await new Promise(r => setTimeout(r, 150));
    }
    return { activePort, wsUrl };
}

/**
 * YouTube 专属两阶段零调试纯净登录（彻底根治 Google accounts.google.com/v3/signin/rejected “此浏览器或应用可能不安全”）：
 *  - 第一阶段（用户输密码登录期间）：不带 --remote-debugging-port 等任何调试或自动化标志，清理被拒旧缓存后以 100% 纯净正常浏览器打开 YouTube 登录页；
 *  - 第二阶段（用户关窗或点击「我已登录完成」优雅刷盘退出后）：后台无界面（--headless=new）启动同款浏览器打开 about:blank 0.5 秒，
 *    通过本机 127.0.0.1 读取已落盘的 YouTube Cookie 并用 Windows DPAPI 加密保存。
 */
async function loginYoutubeTwoPhase(site, { proxy = null, browser } = {}) {
    activeBrowserLogin = true;
    const profileDir = path.join(require('./settings').getBackendDir(), 'youtube-login-profile');
    const pendingClear = loadPendingClearSites();
    // 每次启动 YouTube 纯净登录或重登前均清空独立临时 profile，彻底消除历史 signin/rejected 风控 Cookie 残留并支持随时换号重登
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { }
    if (pendingClear.delete('youtube')) savePendingClearSites(pendingClear);
    fs.mkdirSync(profileDir, { recursive: true });
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    try { fs.unlinkSync(activePortFile); } catch { }

    const safeBrowserProxy = sanitizeBrowserProxyArg(proxy);
    const cleanEnv = buildCleanBrowserEnv();
    const phase1Args = [
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1060,780',
        ...(safeBrowserProxy ? [`--proxy-server=${safeBrowserProxy}`] : []),
        site.url,
    ];

    let p1 = null;
    let p2 = null;
    let ws = null;
    let cancelled = false;
    let finishRequested = false;

    activeLoginFinisher = () => {
        finishRequested = true;
        requestGracefulProcessClose(p1);
    };
    activeLoginCanceller = () => {
        cancelled = true;
        forceKillProcessTree(p1);
        forceKillProcessTree(p2);
    };

    try {
        p1 = spawn(browser.exe, phase1Args, { env: cleanEnv, windowsHide: false, stdio: 'ignore' });
        await new Promise((resolve, reject) => {
            p1.once('exit', () => resolve());
            p1.once('error', err => reject(err));
        });

        if (cancelled) {
            return { site: 'youtube', logged_in: false, cancelled: true, browser: browser.name, ...status() };
        }

        // 等待操作系统释放 Cookies SQLite 文件句柄后执行后台 0.5 秒无头提取
        await new Promise(r => setTimeout(r, 250));
        try { fs.unlinkSync(activePortFile); } catch { }

        const phase2Args = [
            `--user-data-dir=${profileDir}`,
            '--headless=new',
            '--disable-gpu',
            '--no-first-run',
            '--no-default-browser-check',
            '--remote-debugging-port=0',
            '--remote-debugging-address=127.0.0.1',
            ...(safeBrowserProxy ? [`--proxy-server=${safeBrowserProxy}`] : []),
            'about:blank',
        ];
        let p2Exited = false;
        p2 = spawn(browser.exe, phase2Args, { env: cleanEnv, windowsHide: true, stdio: 'ignore' });
        const p2ExitPromise = new Promise(resolve => {
            p2.once('exit', () => { p2Exited = true; resolve(); });
            p2.once('error', () => { p2Exited = true; resolve(); });
        });

        const { wsUrl } = await waitForCdpWsUrl(activePortFile, () => p2Exited || cancelled, 10000);
        if (!wsUrl) {
            forceKillProcessTree(p2);
            await p2ExitPromise;
            throw new Error(`未能读取 ${browser.name} 登录数据，请确认已关闭弹出的登录浏览器窗口后重试`);
        }

        ws = await cdpClient.connectWs(wsUrl, 4000);
        const cookieRes = await ws.send('Storage.getCookies', {}, 4000);
        const latestCookies = normalizeCdpCookies(cookieRes.cookies);
        try { await ws.send('Browser.close', {}, 2000); } catch { }
        ws.close();
        ws = null;
        await Promise.race([p2ExitPromise, new Promise(r => setTimeout(r, 2500))]);
        if (!p2Exited) forceKillProcessTree(p2);

        if (cancelled) {
            return { site: 'youtube', logged_in: false, cancelled: true, browser: browser.name, ...status() };
        }
        const result = saveSiteCookieList(latestCookies, 'youtube');
        return {
            site: 'youtube',
            logged_in: !!result.youtube,
            auto_detected: finishRequested,
            two_phase: true,
            browser: browser.name,
            ...result,
        };
    } finally {
        if (ws) { try { ws.close(); } catch { } }
        forceKillProcessTree(p1);
        forceKillProcessTree(p2);
        activeLoginFinisher = null;
        activeLoginCanceller = null;
        activeBrowserLogin = false;
        // 阅后即焚：加密提取完 YouTube Cookie 后立即销毁临时浏览器 profile，避免明文 Google 会话数据库留存磁盘
        const wipeOnce = () => {
            try { fs.rmSync(profileDir, { recursive: true, force: true }); return !fs.existsSync(profileDir); } catch { return false; }
        };
        if (!wipeOnce()) {
            setTimeout(() => {
                if (!wipeOnce()) setTimeout(wipeOnce, 900).unref?.();
            }, 250).unref?.();
        }
    }
}

/**
 * 借用电脑已安装的正版 Chrome / Edge 独立窗口完成登录：
 * - 不碰用户日常浏览器记录与已开窗口（使用独立 profile 目录）
 * - 正版签名浏览器，绝不触发 Google“此浏览器或应用可能不安全”拦截
 * - 通过本地环回 CDP 自动检测登录完成、自动导出 Cookie 并自动关闭登录窗
 */
async function loginWithSystemBrowser(siteKey, { proxy = null, browser = findSystemChromium() } = {}) {
    const site = Object.hasOwn(SITES, siteKey) ? SITES[siteKey] : null;
    if (!site) throw new Error(`不支持的网站：${siteKey}`);
    if (!browser) return null;
    if (activeBrowserLogin) throw new Error('登录浏览器窗口已经打开，请先在那个窗口里完成登录');

    if (siteKey === 'youtube') {
        return await loginYoutubeTwoPhase(site, { proxy, browser });
    }

    activeBrowserLogin = true;
    const profileDir = path.join(require('./settings').getBackendDir(), 'login-browser-profile');
    fs.mkdirSync(profileDir, { recursive: true });
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    try { fs.unlinkSync(activePortFile); } catch { }

    const safeBrowserProxy = sanitizeBrowserProxyArg(proxy);
    const cleanEnv = buildCleanBrowserEnv();

    const args = [
        `--user-data-dir=${profileDir}`,
        '--remote-debugging-port=0',
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1060,780',
        ...(safeBrowserProxy ? [`--proxy-server=${safeBrowserProxy}`] : []),
        site.url,
    ];

    let proc = null;
    let ws = null;
    let exited = false;
    let cancelled = false;
    let finishRequested = false;
    let latestCookies = [];
    let autoDetected = false;
    let activePort = 0;

    activeLoginFinisher = () => {
        finishRequested = true;
    };
    activeLoginCanceller = () => {
        cancelled = true;
        exited = true;
        try { if (ws) ws.send('Browser.close', {}, 1500).catch(() => { }); } catch { }
        forceKillProcessTree(proc);
    };

    try {
        proc = spawn(browser.exe, args, { env: cleanEnv, windowsHide: false, stdio: 'ignore' });
        const exitPromise = new Promise(resolve => {
            proc.once('exit', () => { exited = true; resolve(); });
            proc.once('error', () => { exited = true; resolve(); });
        });

        // 从 Chromium 写入的 DevToolsActivePort 读取系统分配端口与 WS 路径（消除预占端口 TOCTOU 竞态）
        const cdpInfo = await waitForCdpWsUrl(activePortFile, () => exited, 14000);
        activePort = cdpInfo.activePort;
        const wsUrl = cdpInfo.wsUrl;

        if (!wsUrl || !activePort) {
            await exitPromise;
            throw new Error(`未能连接到 ${browser.name} 登录窗口，请重试或改用备用方式`);
        }

        ws = await cdpClient.connectWs(wsUrl, 5000);

        // 若正在重登、或该站此前执行过单站退出（pendingClear），先清掉浏览器 profile 中该站旧 Cookie，避免幽灵秒登
        const pendingClear = loadPendingClearSites();
        const shouldClearOld = !!status()[siteKey] || pendingClear.has(siteKey);
        if (shouldClearOld) {
            try {
                const initRes = await ws.send('Storage.getCookies', {});
                const oldSiteCookies = normalizeCdpCookies(initRes.cookies).filter(c => matchesDomain(c.domain, site.domains));
                if (oldSiteCookies.length) {
                    const targets = await ws.send('Target.getTargets', {});
                    const pageTarget = (targets.targetInfos || []).find(t => t.type === 'page');
                    if (pageTarget) {
                        const att = await ws.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
                        if (att?.sessionId) {
                            const pageWsUrl = `ws://127.0.0.1:${activePort}/devtools/page/${pageTarget.targetId}`;
                            let pageWs = null;
                            try {
                                pageWs = await cdpClient.connectWs(pageWsUrl, 3000);
                                for (const c of oldSiteCookies) {
                                    await pageWs.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path }).catch(() => { });
                                }
                                await pageWs.send('Page.navigate', { url: site.url }).catch(() => { });
                            } catch { } finally {
                                if (pageWs) pageWs.close();
                            }
                        }
                    }
                }
                if (pendingClear.delete(siteKey)) savePendingClearSites(pendingClear);
            } catch { }
        }

        // 轮询登录状态（每 1.2 秒）
        while (!exited) {
            try {
                const cookieRes = await ws.send('Storage.getCookies', {}, 4000);
                latestCookies = normalizeCdpCookies(cookieRes.cookies);
                if (finishRequested || hasSessionSiteLogin(latestCookies, siteKey)) {
                    let urlReady = true;
                    if (!finishRequested && siteKey === 'youtube') {
                        const targets = await ws.send('Target.getTargets', {}, 3000).catch(() => ({ targetInfos: [] }));
                        const pages = (targets.targetInfos || []).filter(t => t.type === 'page');
                        urlReady = pages.some(t => isYoutubeHttpsUrl(t.url));
                    }
                    if (urlReady) {
                        autoDetected = true;
                        await new Promise(r => setTimeout(r, finishRequested ? 400 : 1800));
                        try {
                            const finalRes = await ws.send('Storage.getCookies', {}, 4000);
                            latestCookies = normalizeCdpCookies(finalRes.cookies);
                        } catch { }
                        try { await ws.send('Browser.close', {}, 2500); } catch { }
                        break;
                    }
                }
            } catch {
                if (exited) break;
            }
            await Promise.race([exitPromise, new Promise(r => setTimeout(r, 1200))]);
        }

        // 等待浏览器进程安全退出（最多 3 秒）
        await Promise.race([exitPromise, new Promise(r => setTimeout(r, 3000))]);
        if (cancelled) {
            return { site: siteKey, logged_in: false, cancelled: true, browser: browser.name, ...status() };
        }
        const result = saveSiteCookieList(latestCookies, siteKey);
        return { site: siteKey, logged_in: !!result[siteKey], auto_detected: autoDetected, browser: browser.name, ...result };
    } finally {
        if (ws) ws.close();
        activeLoginFinisher = null;
        activeLoginCanceller = null;
        activeBrowserLogin = false;
    }
}

/** 打开一体化登录窗口：优先借用本机正版 Chrome/Edge（彻底避免 Google 拦截），无系统浏览器时回退内置窗 */
async function login(siteKey, { proxy = null } = {}) {
    const site = Object.hasOwn(SITES, siteKey) ? SITES[siteKey] : null;
    if (!site) throw new Error(`不支持的网站：${siteKey}`);
    const sysBrowser = findSystemChromium();
    if (sysBrowser) {
        return await loginWithSystemBrowser(siteKey, { proxy, browser: sysBrowser });
    }

    const { BrowserWindow, session, shell } = require('electron');
    if (openWindow && !openWindow.isDestroyed()) {
        openWindow.focus();
        throw new Error('登录窗口已经打开，请先在那个窗口里完成登录');
    }
    const ses = session.fromPartition(PARTITION);
    try {
        ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
        ses.setPermissionCheckHandler(() => false);
    } catch { }
    const cleanUa = ses.getUserAgent().replace(/\s*(VideoKit\w*|Electron)\/\S+/gi, '');
    ses.setUserAgent(cleanUa);
    await ses.setProxy(proxy ? { proxyRules: proxy.replace(/^socks5h?:\/\//i, 'socks5://') } : { mode: 'direct' });

    const win = new BrowserWindow({
        width: 1020,
        height: 760,
        title: `登录 ${site.name}（登录成功后将自动保存并关闭此窗口）`,
        autoHideMenuBar: true,
        backgroundColor: '#111827',
        webPreferences: { partition: PARTITION, nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    openWindow = win;

    const allowedHosts = site.allowedLoginHosts || ALL_DOMAINS;
    const isAllowedLoginUrl = (raw) => {
        try {
            const parsed = new URL(raw);
            return parsed.protocol === 'https:' && matchesDomain(parsed.hostname, allowedHosts);
        } catch { return false; }
    };
    win.webContents.on('will-navigate', (event, navUrl) => {
        if (!isAllowedLoginUrl(navUrl)) event.preventDefault();
    });
    win.webContents.on('will-redirect', (event, navUrl) => {
        if (!isAllowedLoginUrl(navUrl)) event.preventDefault();
    });
    win.webContents.on('will-attach-webview', (event) => {
        event.preventDefault();
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (isAllowedLoginUrl(url)) {
            win.loadURL(url);
        }
        return { action: 'deny' };
    });
    win.on('page-title-updated', e => e.preventDefault());

    let autoDetected = false;
    let pollBusy = false;
    const pollTimer = setInterval(async () => {
        if (pollBusy || autoDetected || win.isDestroyed()) return;
        pollBusy = true;
        try {
            const currentUrl = win.webContents.getURL() || '';
            const all = await ses.cookies.get({});
            const loggedIn = hasSessionSiteLogin(all, siteKey);
            const urlReady = siteKey !== 'youtube' || isYoutubeHttpsUrl(currentUrl);
            if (loggedIn && urlReady) {
                autoDetected = true;
                clearInterval(pollTimer);
                if (!win.isDestroyed()) win.setTitle(`✅ ${site.name} 登录成功！正在自动保存…`);
                setTimeout(async () => {
                    try { await exportCookies(ses, siteKey); } catch { }
                    if (!win.isDestroyed()) win.close();
                }, 1500);
            }
        } catch { } finally {
            pollBusy = false;
        }
    }, 1200);

    const closed = new Promise(resolve => win.once('closed', resolve));
    await win.loadURL(site.url).catch(() => { });
    await closed;
    clearInterval(pollTimer);
    openWindow = null;
    const result = await exportCookies(ses, siteKey);
    return { site: siteKey, logged_in: !!result[siteKey], auto_detected: autoDetected, browser: '内置窗口', ...result };
}

// ---------- 导入 Cookie（11-29，用户主推方式；软件内登录窗口容易触发账号异常，已从界面撤下） ----------
// 支持三种粘贴内容：① cookies.txt（Netscape，Tab 分隔 7 列）② Cookie-Editor / EditThisCookie 导出的 JSON 数组
// ③ 浏览器开发者工具里复制的一行 “c_user=…; xs=…; datr=…”（需要指定网站）。
function siteOfDomain(domain) {
    for (const [key, site] of Object.entries(SITES)) if (matchesDomain(domain, site.domains)) return key;
    return null;
}

// ④ Chrome 扩展「Share Your Cookies」(Loc Mai) 的导出码：base64( 每条 chrome.cookies 对象的 JSON 用 “;” 连起来 )
//    读自该扩展 1.0.3 版 popup.js：e.value = btoa(cookies.map(JSON.stringify).join(";"))
function decodeShareYourCookies(raw) {
    const compact = raw.replace(/\s+/g, '');
    if (compact.length < 24 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
    let decoded;
    try { decoded = Buffer.from(compact, 'base64').toString('latin1'); } catch { return null; }
    if (!decoded.startsWith('{')) return null;
    // 扩展用 btoa（Latin-1），值里如有 UTF-8 字节按原样还原
    try { decoded = Buffer.from(decoded, 'latin1').toString('utf8'); } catch { }
    const parts = decoded.split(/;(?=\{")/);
    const out = [];
    for (const p of parts) { try { out.push(JSON.parse(p)); } catch { return null; } }
    return out;
}

function parseCookieText(text, siteHint = '') {
    const raw = String(text || '').replace(/^﻿/, '').trim();
    if (!raw) throw new Error('没有内容：请粘贴 Cookie');
    const cookies = [];
    const push = c => { if (c.name && siteOfDomain(c.domain)) cookies.push(c); };
    const fromObjects = arr => {
        for (const c of arr) {
            if (!c || typeof c !== 'object') continue;
            const exp = Number(c.expirationDate ?? c.expires ?? c.expiry ?? 0);
            push({
                domain: String(c.domain || ''), hostOnly: c.hostOnly === true, path: c.path || '/',
                secure: c.secure !== false, httpOnly: !!(c.httpOnly ?? c.httponly), name: String(c.name || ''), value: String(c.value ?? ''),
                session: !(exp > 0), expirationDate: exp > 1e11 ? exp / 1000 : exp,
            });
        }
    };
    const shared = decodeShareYourCookies(raw);
    if (shared) {
        fromObjects(shared);
        if (!cookies.length) {
            const other = shared.map(c => String(c.domain || '').replace(/^\./, '')).find(Boolean) || '其它网站';
            throw new Error(`这是 ${other} 的 Cookie。请先在浏览器打开 youtube.com / facebook.com / instagram.com（已登录），再点 Share Your Cookies 的「Export Cookies」，复制框里的内容粘贴过来`);
        }
        return cookies;
    }
    if (/^[\[{]/.test(raw)) {
        let arr;
        try { arr = JSON.parse(raw); } catch { throw new Error('JSON 格式不对：请用 Cookie-Editor 的 “Export → JSON” 原样粘贴'); }
        if (!Array.isArray(arr)) arr = Array.isArray(arr.cookies) ? arr.cookies : [arr];
        fromObjects(arr);
    } else if (raw.split(/\r?\n/).some(l => l.split('\t').length >= 7)) {
        for (const line of raw.split(/\r?\n/)) {
            let l = line.trim();
            const httpOnly = l.startsWith('#HttpOnly_');
            if (httpOnly) l = l.slice('#HttpOnly_'.length);
            else if (!l || l.startsWith('#')) continue;
            const f = l.split('\t');
            if (f.length < 7) continue;
            const exp = Number(f[4]) || 0;
            push({ domain: f[0], hostOnly: f[1] === 'FALSE', path: f[2] || '/', secure: f[3] === 'TRUE', httpOnly, session: !exp, expirationDate: exp, name: f[5], value: f.slice(6).join('\t') });
        }
    } else {
        // 一整段 base64（没有分号），不是 “名字=值; …”，别把它拆成假 Cookie
        if (!raw.includes(';') && /^[A-Za-z0-9+/\s]+={0,2}$/.test(raw) && raw.length > 30) {
            throw new Error('认不出这段编码：如果是 Share Your Cookies 导出的，请确认是在 youtube.com / facebook.com / instagram.com 页面点「Export Cookies」后复制的完整内容；也可改用 Cookie-Editor「Export → JSON」或 Get cookies.txt LOCALLY');
        }
        const site = Object.hasOwn(SITES, siteHint) ? SITES[siteHint] : null;
        if (!site) throw new Error('这是一行 “名字=值; …” 格式，请先选是 Instagram 还是 Facebook（或 YouTube）的');
        const body = raw.replace(/^cookie\s*:\s*/i, '');
        const year = Date.now() / 1000 + 365 * 86400;
        for (const part of body.split(/;\s*/)) {
            const i = part.indexOf('=');
            if (i <= 0 || !/^[A-Za-z0-9_.\-]{1,64}$/.test(part.slice(0, i).trim())) continue;
            push({ domain: '.' + site.domains[0], path: '/', secure: true, httpOnly: false, session: false, expirationDate: year, name: part.slice(0, i).trim(), value: part.slice(i + 1).trim() });
        }
    }
    if (!cookies.length) throw new Error('认不出这段内容里的 YouTube / Instagram / Facebook Cookie。可以用：① Share Your Cookies 在对应网站页面点「Export Cookies」后复制的整段码；② Cookie-Editor「Export → JSON」；③ Get cookies.txt LOCALLY 导出的 cookies.txt 内容；④ 一行 c_user=…; xs=…（FB）/ sessionid=…（IG）/ SAPISID=…（YouTube）');
    return cookies;
}

/** 读现有 Cookie 的行（自动透明解密，保留其它网站的，用新导入的替换同一网站的） */
function readRows(file) {
    const text = readCookiePlainText(file);
    return text.split(/\r?\n/).filter(l => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_')) && l.split('\t').length >= 7);
}

function writeCookieFile(file, rows) {
    const encPath = encryptedCookiePath(file);
    if (!rows.length) {
        try { fs.unlinkSync(file); } catch { }
        if (encPath !== file) try { fs.unlinkSync(encPath); } catch { }
        return;
    }
    const header = ['# Netscape HTTP Cookie File', '# 由 VideoKit 导入，请勿分享此文件', ''];
    const plain = [...header, ...rows].join('\n') + '\n';
    const ss = getSafeStorage();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (ss) {
        const encrypted = COOKIE_ENC_PREFIX + ss.encryptString(plain).toString('base64');
        const dst = (isDefaultManagedCookiePath(file) && encPath !== file) ? encPath : file;
        fs.writeFileSync(dst, encrypted, { encoding: 'utf8', mode: 0o600 });
        if (dst !== file) {
            try { fs.unlinkSync(file); } catch { }
        }
        return;
    }
    fs.writeFileSync(file, plain, { encoding: 'utf8', mode: 0o600 });
}

function importCookies(text, siteHint = '', file = cookiesFilePath(), ytFile = null) {
    const defaultPath = cookiesFilePath();
    const resolvedYt = ytFile || (file === defaultPath ? youtubeCookiesFilePath() : youtubeCookiesFilePath(file));
    const cookies = parseCookieText(text, siteHint);
    const sites = new Set(cookies.map(c => siteOfDomain(c.domain)));
    const igFbCookies = cookies.filter(c => siteOfDomain(c.domain) !== 'youtube');
    const ytCookies = cookies.filter(c => siteOfDomain(c.domain) === 'youtube');

    if (igFbCookies.length) {
        const igFbSites = new Set(igFbCookies.map(c => siteOfDomain(c.domain)));
        const keep = readRows(file).filter(l => !igFbSites.has(siteOfDomain(l.split('\t')[0].replace(/^#HttpOnly_/, ''))));
        const fresh = toNetscape(igFbCookies).split('\n').filter(l => l && !l.startsWith('# ') && l !== '');
        writeCookieFile(file, [...keep, ...fresh]);
    }
    if (ytCookies.length) {
        const freshYt = toNetscape(ytCookies).split('\n').filter(l => l && !l.startsWith('# ') && l !== '');
        writeCookieFile(resolvedYt, freshYt);
    }

    const st = status(file, resolvedYt);
    const missing = [...sites].filter(s => !st[s]).map(s => `${SITES[s].name} 缺少 ${SITES[s].loginCookie}（可能没登录或复制不全）`);
    return { imported: cookies.length, sites: [...sites], warning: missing.join('；'), ...st };
}

async function clearElectronPartitionCookiesForSite(siteKey) {
    const site = SITES[siteKey];
    if (!site) return;
    try {
        const { session } = require('electron');
        const ses = session.fromPartition(PARTITION);
        const all = await ses.cookies.get({});
        for (const c of all) {
            if (!c || !matchesDomain(c.domain, site.domains)) continue;
            const host = String(c.domain || '').replace(/^\./, '');
            const url = `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`;
            await ses.cookies.remove(url, c.name).catch(() => { });
        }
    } catch { }
}

/** 退出登录/清除 Cookie：支持按站点单独清除（同步清加密文件 + 内置会话 + 标记下次系统浏览器清站）或全部清除 */
async function logout(site = 'all') {
    const target = String(site || 'all').toLowerCase();
    if (target === 'youtube') {
        writeCookieFile(youtubeCookiesFilePath(), []);
        await clearElectronPartitionCookiesForSite('youtube');
        const pending = loadPendingClearSites();
        pending.add('youtube');
        savePendingClearSites(pending);
        if (!activeBrowserLogin) {
            try { fs.rmSync(path.join(require('./settings').getBackendDir(), 'youtube-login-profile'), { recursive: true, force: true }); } catch { }
        }
        return status();
    }
    if (target === 'instagram' || target === 'facebook') {
        const file = cookiesFilePath();
        const keep = readRows(file).filter(l => siteOfDomain(l.split('\t')[0].replace(/^#HttpOnly_/, '')) !== target);
        writeCookieFile(file, keep);
        await clearElectronPartitionCookiesForSite(target);
        const pending = loadPendingClearSites();
        pending.add(target);
        savePendingClearSites(pending);
        return status();
    }
    try {
        const { session } = require('electron');
        const ses = session.fromPartition(PARTITION);
        await ses.clearStorageData();
    } catch { }
    writeCookieFile(cookiesFilePath(), []);
    writeCookieFile(youtubeCookiesFilePath(), []);
    savePendingClearSites(new Set());
    if (!activeBrowserLogin) {
        try { fs.rmSync(path.join(require('./settings').getBackendDir(), 'login-browser-profile'), { recursive: true, force: true }); } catch { }
        try { fs.rmSync(path.join(require('./settings').getBackendDir(), 'youtube-login-profile'), { recursive: true, force: true }); } catch { }
    }
    return status();
}

module.exports = { SITES, login, finishLogin, cancelLogin, logout, status, toNetscape, cookiesFilePath, youtubeCookiesFilePath, encryptedCookiePath, hasCookieStorage, readCookiePlainText, materializeTempCookieFile, isYoutubeHttpsUrl, matchesDomain, parseCookieText, importCookies, hasSessionSiteLogin, findSystemChromium, getLoginBrowserInfo, normalizeCdpCookies, buildCleanBrowserEnv };
