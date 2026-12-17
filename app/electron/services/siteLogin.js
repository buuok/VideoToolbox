/**
 * 软件内登录 Instagram / Facebook（11-26）
 * 打开独立登录窗口（独立持久会话 persist:vk-site-login，不碰主界面会话、没有任何本软件接口），
 * 用户自己在窗口里登录；关闭窗口时把这两个网站的 cookies 导出为 Netscape cookies.txt，
 * 存在本软件数据目录 backend/site_cookies.txt，下载时自动交给 yt-dlp（--cookies）。
 * 不记录、不上传 cookie 内容。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const cdpClient = require('./cdpClient');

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
        url: 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F',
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

/** 读现有 cookies.txt，判断各站是否已登录（只看 cookie 名字和是否过期，不读值） */
function status(file = cookiesFilePath(), ytFile = null) {
    const defaultPath = cookiesFilePath();
    const resolvedYt = ytFile || (file === defaultPath ? youtubeCookiesFilePath() : youtubeCookiesFilePath(file));
    const result = {};
    const now = Date.now() / 1000;
    const parseRows = f => {
        let text = '';
        try { text = fs.readFileSync(f, 'utf8'); } catch { }
        return text.split(/\r?\n/).filter(l => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_'))).map(l => l.split('\t'));
    };
    const igFbRows = parseRows(file);
    const ytRows = parseRows(resolvedYt);
    for (const [key, site] of Object.entries(SITES)) {
        const rows = key === 'youtube' ? ytRows : igFbRows;
        result[key] = hasValidLoginCookie(rows, site, now);
    }
    return { file: fs.existsSync(file) ? file : '', youtubeFile: fs.existsSync(resolvedYt) ? resolvedYt : '', ...result };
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
        const ytMine = allCookies.filter(c => matchesDomain(c.domain, SITES.youtube.domains));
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

function getLoginBrowserInfo() {
    const b = findSystemChromium();
    return { available: !!b, name: b?.name || '', exe: b?.exe || '' };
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

/**
 * 借用电脑已安装的正版 Chrome / Edge 独立窗口完成登录：
 * - 不碰用户日常浏览器记录与已开窗口（使用独立 profile 目录）
 * - 正版签名浏览器，绝不触发 Google“此浏览器或应用可能不安全”拦截
 * - 通过本地环回 CDP 自动检测登录完成、自动导出 Cookie 并自动关闭登录窗
 */
async function loginWithSystemBrowser(siteKey, { proxy = null, browser = findSystemChromium() } = {}) {
    const site = SITES[siteKey];
    if (!site) throw new Error(`不支持的网站：${siteKey}`);
    if (!browser) return null;
    if (activeBrowserLogin) throw new Error('登录浏览器窗口已经打开，请先在那个窗口里完成登录');

    activeBrowserLogin = true;
    const port = await cdpClient.getFreeLoopbackPort();
    const profileDir = path.join(require('./settings').getBackendDir(), 'login-browser-profile');
    fs.mkdirSync(profileDir, { recursive: true });

    const args = [
        `--user-data-dir=${profileDir}`,
        `--remote-debugging-port=${port}`,
        '--remote-debugging-address=127.0.0.1',
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1060,780',
        ...(proxy ? [`--proxy-server=${proxy.replace(/^socks5h?:\/\//i, 'socks5://')}`] : []),
        site.url,
    ];

    let proc = null;
    let ws = null;
    let exited = false;
    let cancelled = false;
    let latestCookies = [];
    let autoDetected = false;

    activeLoginCanceller = () => {
        cancelled = true;
        exited = true;
        try { if (ws) ws.send('Browser.close', {}, 1500).catch(() => { }); } catch { }
        if (proc && proc.pid && proc.exitCode === null) {
            if (process.platform === 'win32') {
                spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
                    ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            } else {
                try { proc.kill('SIGTERM'); } catch { }
            }
        }
    };

    try {
        proc = spawn(browser.exe, args, { windowsHide: false, stdio: 'ignore' });
        const exitPromise = new Promise(resolve => {
            proc.once('exit', () => { exited = true; resolve(); });
            proc.once('error', () => { exited = true; resolve(); });
        });

        // 等待本地 CDP 端口就绪（最长 12 秒）
        let versionInfo = null;
        const deadline = Date.now() + 12000;
        while (!exited && Date.now() < deadline) {
            try {
                versionInfo = await cdpClient.httpGetJson(`http://127.0.0.1:${port}/json/version`, 800);
                if (versionInfo?.webSocketDebuggerUrl) break;
            } catch { }
            await new Promise(r => setTimeout(r, 250));
        }

        if (!versionInfo?.webSocketDebuggerUrl) {
            await exitPromise;
            throw new Error(`未能连接到 ${browser.name} 登录窗口，请重试或改用备用方式`);
        }

        ws = await cdpClient.connectWs(versionInfo.webSocketDebuggerUrl, 5000);

        // 若该独立浏览器里曾留有旧账号的同站 Cookie 且用户正在重新登录，先清掉该站旧 Cookie 再导航，避免瞬间误判
        const alreadyHadAppCookie = !!status()[siteKey];
        if (alreadyHadAppCookie) {
            try {
                const initRes = await ws.send('Storage.getCookies', {});
                const oldSiteCookies = normalizeCdpCookies(initRes.cookies).filter(c => matchesDomain(c.domain, site.domains));
                if (oldSiteCookies.length) {
                    const targets = await ws.send('Target.getTargets', {});
                    const pageTarget = (targets.targetInfos || []).find(t => t.type === 'page');
                    if (pageTarget) {
                        const att = await ws.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
                        if (att?.sessionId) {
                            // 通过目标页面的 Network.deleteCookies 清理该站旧 Cookie，避免重登秒退
                            const pageWsUrl = `ws://127.0.0.1:${port}/devtools/page/${pageTarget.targetId}`;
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
            } catch { }
        }

        // 轮询登录状态（每 1.2 秒）
        while (!exited) {
            try {
                const cookieRes = await ws.send('Storage.getCookies', {}, 4000);
                latestCookies = normalizeCdpCookies(cookieRes.cookies);
                if (hasSessionSiteLogin(latestCookies, siteKey)) {
                    let urlReady = true;
                    if (siteKey === 'youtube') {
                        const targets = await ws.send('Target.getTargets', {}, 3000).catch(() => ({ targetInfos: [] }));
                        const pages = (targets.targetInfos || []).filter(t => t.type === 'page');
                        urlReady = pages.some(t => /^https:\/\/([^/]+\.)?youtube\.com(\/|$)/i.test(String(t.url || '')));
                    }
                    if (urlReady) {
                        autoDetected = true;
                        // 等待 1.8 秒让站点写齐全部伴随 Cookie（如 __Secure-3PSIDTS / xs / csrftoken）
                        await new Promise(r => setTimeout(r, 1800));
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
        activeLoginCanceller = null;
        activeBrowserLogin = false;
    }
}

/** 打开一体化登录窗口：优先借用本机正版 Chrome/Edge（彻底避免 Google 拦截），无系统浏览器时回退内置窗 */
async function login(siteKey, { proxy = null } = {}) {
    const site = SITES[siteKey];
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
    win.webContents.on('will-navigate', (event, navUrl) => {
        try {
            const parsed = new URL(navUrl);
            if (parsed.protocol !== 'https:' || !matchesDomain(parsed.hostname, allowedHosts)) {
                event.preventDefault();
            }
        } catch {
            event.preventDefault();
        }
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(url)) {
            try {
                const host = new URL(url).hostname;
                if (matchesDomain(host, allowedHosts)) { win.loadURL(url); return { action: 'deny' }; }
            } catch { }
            shell.openExternal(url).catch(() => { });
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
            const urlReady = siteKey !== 'youtube'
                || /^https:\/\/([^/]+\.)?youtube\.com(\/|$)/i.test(currentUrl);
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
        const site = SITES[siteHint];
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

/** 读现有 cookies.txt 的行（保留其它网站的，用新导入的替换同一网站的） */
function readRows(file) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { }
    return text.split(/\r?\n/).filter(l => l && (!l.startsWith('#') || l.startsWith('#HttpOnly_')) && l.split('\t').length >= 7);
}

function writeCookieFile(file, rows) {
    if (!rows.length) {
        try { fs.unlinkSync(file); } catch { }
        return;
    }
    const header = ['# Netscape HTTP Cookie File', '# 由 VideoKit 导入，请勿分享此文件', ''];
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, [...header, ...rows].join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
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

/** 退出登录/清除 Cookie：支持按站点单独清除或全部清除 */
async function logout(site = 'all') {
    const target = String(site || 'all').toLowerCase();
    if (target === 'youtube') {
        try { fs.unlinkSync(youtubeCookiesFilePath()); } catch { }
        return status();
    }
    if (target === 'instagram' || target === 'facebook') {
        const file = cookiesFilePath();
        const keep = readRows(file).filter(l => siteOfDomain(l.split('\t')[0].replace(/^#HttpOnly_/, '')) !== target);
        writeCookieFile(file, keep);
        return status();
    }
    try {
        const { session } = require('electron');
        const ses = session.fromPartition(PARTITION);
        await ses.clearStorageData();
    } catch { }
    try { fs.unlinkSync(cookiesFilePath()); } catch { }
    try { fs.unlinkSync(youtubeCookiesFilePath()); } catch { }
    if (!activeBrowserLogin) {
        try { fs.rmSync(path.join(require('./settings').getBackendDir(), 'login-browser-profile'), { recursive: true, force: true }); } catch { }
    }
    return status();
}

module.exports = { SITES, login, cancelLogin, logout, status, toNetscape, cookiesFilePath, youtubeCookiesFilePath, matchesDomain, parseCookieText, importCookies, hasSessionSiteLogin, findSystemChromium, getLoginBrowserInfo, normalizeCdpCookies };
