'use strict';
/**
 * 视频工具箱 · GitHub Releases 安全更新检测服务
 * - 严格仅访问官方 https://api.github.com 与 https://github.com（零非官方源、零无签名自动覆盖）
 * - 支持 API 限流（403/429）自动降级至 github.com/.../releases/latest 302 重定向探测
 * - 严格校验外部跳转 URL 必须属于配置的 GitHub 仓库官方发布页
 * - 代理 CONNECT 隧道强制显式 TLS 握手与证书校验，支持 https:// 代理防明文泄露凭据
 */
const https = require('https');
const http = require('http');
const tls = require('tls');
const fs = require('fs');
const { getEdition } = require('./edition');

const DEFAULT_REPO = 'buuok/VideoToolbox';
const DEFAULT_VERSION = '3.3.0';

function normalizeRepo(raw) {
    const val = String(raw || DEFAULT_REPO).trim();
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(val)) return DEFAULT_REPO;
    const [, repoName] = val.split('/');
    if (!repoName || repoName === '.' || repoName === '..' || repoName.includes('..')) return DEFAULT_REPO;
    return val;
}

function getAppUpdateInfo() {
    const ed = getEdition();
    const repo = normalizeRepo(ed.githubRepo || DEFAULT_REPO);
    const currentVersion = String(ed.version || DEFAULT_VERSION).replace(/^v/i, '') || DEFAULT_VERSION;
    return {
        appName: ed.appName || '视频工具箱',
        currentVersion,
        repo,
        releasesUrl: `https://github.com/${repo}/releases`,
        latestUrl: `https://github.com/${repo}/releases/latest`,
    };
}

function compareSemver(a, b) {
    const parse = (v) => String(v || '0').replace(/^v/i, '').replace(/-.+$/, '').split('.').map(n => parseInt(n, 10) || 0);
    const pa = parse(a);
    const pb = parse(b);
    const len = Math.max(pa.length, pb.length, 3);
    for (let i = 0; i < len; i++) {
        const na = pa[i] || 0;
        const nb = pb[i] || 0;
        if (na !== nb) return na > nb ? 1 : -1;
    }
    const aPre = String(a || '').includes('-');
    const bPre = String(b || '').includes('-');
    if (aPre && !bPre) return -1;
    if (!aPre && bPre) return 1;
    return 0;
}

function assertSafeGithubReleaseUrl(rawUrl, repo = getAppUpdateInfo().repo) {
    const safeRepo = normalizeRepo(repo);
    const rawStr = String(rawUrl || '').trim();
    let parsed;
    try { parsed = new URL(rawStr); } catch {
        throw new Error('无效的 GitHub 发布链接');
    }
    if (parsed.protocol !== 'https:') {
        throw new Error('安全策略：仅允许通过 HTTPS 打开 GitHub 发布页');
    }
    if (parsed.username || parsed.password || (parsed.port && parsed.port !== '443')) {
        throw new Error('安全策略：拒绝含凭据或非标准端口的 GitHub 链接');
    }
    if (/%2e|%2f|%5c|\.\./i.test(rawStr)) {
        throw new Error('安全策略：拒绝含路径穿越特征的链接');
    }
    const host = parsed.hostname.toLowerCase();
    const expectedPrefix = `/${safeRepo.toLowerCase()}`;
    const pLower = parsed.pathname.toLowerCase().replace(/\/+$/, '');
    const allowedPath = pLower === expectedPrefix
        || pLower === `${expectedPrefix}/releases`
        || pLower === `${expectedPrefix}/releases/latest`
        || pLower.startsWith(`${expectedPrefix}/releases/tag/`);
    if (host === 'github.com' && allowedPath) {
        return parsed.href;
    }
    throw new Error('安全策略：拒绝打开非本软件官方 GitHub 发布页');
}

async function resolveOptionalProxy() {
    try {
        const ytdlp = require('./ytdlp');
        if (typeof ytdlp.networkArgs === 'function') {
            const net = await ytdlp.networkArgs();
            return String(net?.proxy || '').trim();
        }
    } catch { }
    return '';
}

async function httpsRequestOnce(targetUrl, { method = 'GET', headers = {}, proxy = '', timeoutMs = 12000, maxBytes = 1024 * 1024 } = {}) {
    let bridge = null;
    let httpProxy = '';
    let proxyAuthHeader = '';
    if (proxy) {
        if (/^https?:\/\//i.test(proxy)) {
            httpProxy = proxy;
        } else if (/^socks5h?:\/\//i.test(proxy)) {
            bridge = await require('./socksHttpBridge').createSocksHttpBridge(proxy, { requireAuth: true });
            httpProxy = bridge.httpProxyUrl;
            proxyAuthHeader = bridge.proxyAuthHeader || '';
        }
    }
    try {
        const target = new URL(targetUrl);
        if (target.protocol !== 'https:') throw new Error('仅允许 HTTPS 请求');
        const reqHeaders = {
            'User-Agent': 'VideoToolbox-Updater/3.1',
            'Accept': 'application/vnd.github+json',
            ...headers,
        };
        const collectResponse = (req, res, resolve, reject, wallTimer) => {
            const chunks = [];
            let total = 0;
            res.on('data', c => {
                total += c.length;
                if (total > maxBytes) {
                    clearTimeout(wallTimer);
                    req.destroy(new Error('响应体积超过安全上限'));
                    return;
                }
                chunks.push(c);
            });
            res.on('end', () => {
                clearTimeout(wallTimer);
                resolve({
                    status: res.statusCode || 0,
                    headers: res.headers || {},
                    body: Buffer.concat(chunks).toString('utf8'),
                });
            });
            res.on('error', err => {
                clearTimeout(wallTimer);
                reject(err);
            });
        };

        if (!httpProxy) {
            return await new Promise((resolve, reject) => {
                let settled = false;
                const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(wallTimer); fn(v); } };
                const req = https.request(target, { method, headers: reqHeaders, timeout: timeoutMs, rejectUnauthorized: true }, res => {
                    collectResponse(req, res, v => done(resolve, v), e => done(reject, e), wallTimer);
                });
                const wallTimer = setTimeout(() => req.destroy(new Error('连接 GitHub 总耗时超时')), timeoutMs + 3000);
                wallTimer.unref?.();
                req.on('timeout', () => req.destroy(new Error('连接 GitHub 超时')));
                req.on('error', e => done(reject, e));
                req.end();
            });
        }
        // 通过 HTTP/HTTPS 代理或本地 SOCKS5 代理桥建立 CONNECT 隧道，并显式做端到端 TLS 握手与证书校验
        const pUrl = new URL(httpProxy);
        const proxyIsHttps = pUrl.protocol === 'https:';
        const pPort = parseInt(pUrl.port, 10) || (proxyIsHttps ? 443 : 80);
        const targetPort = parseInt(target.port, 10) || 443;
        return await new Promise((resolve, reject) => {
            let settled = false;
            const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(wallTimer); fn(v); } };
            const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
            if (proxyAuthHeader) connectHeaders['Proxy-Authorization'] = proxyAuthHeader;
            else if (pUrl.username || pUrl.password) {
                connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}`;
            }
            const proxyMod = proxyIsHttps ? https : http;
            let activeReq = null;
            const connectReq = proxyMod.request({
                host: pUrl.hostname,
                port: pPort,
                method: 'CONNECT',
                path: `${target.hostname}:${targetPort}`,
                headers: connectHeaders,
                timeout: timeoutMs,
                ...(proxyIsHttps ? { servername: pUrl.hostname, rejectUnauthorized: true } : {}),
            });
            const wallTimer = setTimeout(() => {
                try { connectReq.destroy(new Error('代理总耗时超时')); } catch { }
                try { activeReq?.destroy(new Error('连接 GitHub 总耗时超时')); } catch { }
            }, timeoutMs + 4000);
            wallTimer.unref?.();

            connectReq.on('connect', (cRes, socket) => {
                if (cRes.statusCode !== 200) {
                    socket.destroy();
                    return done(reject, new Error(`代理隧道失败 (${cRes.statusCode})`));
                }
                const tlsSock = tls.connect({
                    socket,
                    servername: target.hostname,
                    rejectUnauthorized: true,
                });
                tlsSock.on('error', e => done(reject, e));
                const req = https.request({
                    hostname: target.hostname,
                    port: targetPort,
                    path: `${target.pathname || '/'}${target.search || ''}`,
                    method,
                    headers: reqHeaders,
                    createConnection: () => tlsSock,
                    timeout: timeoutMs,
                }, res => {
                    collectResponse(req, res, v => done(resolve, v), e => done(reject, e), wallTimer);
                });
                activeReq = req;
                req.on('timeout', () => req.destroy(new Error('连接 GitHub 超时')));
                req.on('error', e => done(reject, e));
                req.end();
            });
            connectReq.on('timeout', () => connectReq.destroy(new Error('代理连接超时')));
            connectReq.on('error', e => done(reject, e));
            connectReq.end();
        });
    } finally {
        if (bridge) await bridge.close().catch(() => { });
    }
}

/** 受限官方 HTTPS 文本拉取（仅允许白名单域名、强制 HTTPS、最多 5 跳重定向；供 yt-dlp SHA2-256SUMS 校验复用） */
async function fetchOfficialHttpsText(startUrl, { allowedHosts = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'], proxy = '', timeoutMs = 15000, maxBytes = 1024 * 1024, maxRedirects = 5 } = {}) {
    const isAllowed = (raw) => {
        try {
            const u = new URL(raw);
            if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
            const h = u.hostname.toLowerCase();
            return allowedHosts.some(d => h === d || h.endsWith('.' + d));
        } catch { return false; }
    };
    let current = String(startUrl || '').trim();
    for (let hop = 0; hop <= maxRedirects; hop++) {
        if (!isAllowed(current)) throw new Error('安全策略：拒绝访问非官方校验源地址');
        const res = await httpsRequestOnce(current, {
            method: 'GET',
            headers: { Accept: 'text/plain,*/*' },
            proxy,
            timeoutMs,
            maxBytes,
        });
        if (res.status >= 300 && res.status < 400 && res.headers?.location) {
            current = new URL(res.headers.location, current).href;
            continue;
        }
        if (res.status !== 200) throw new Error(`拉取校验文件失败 (HTTP ${res.status})`);
        return res.body;
    }
    throw new Error('拉取校验文件重定向次数过多');
}

/** 受限官方 HTTPS 二进制流式下载（强制 HTTPS、域名白名单、体积上限与 TLS 证书校验，先落临时文件供调用方做 SHA-256 校验） */
async function downloadOfficialHttpsBinary(startUrl, destFilePath, {
    allowedHosts = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
    proxy = '',
    timeoutMs = 120000,
    maxBytes = 64 * 1024 * 1024,
    maxRedirects = 5,
} = {}) {
    const isAllowed = (raw) => {
        try {
            const u = new URL(raw);
            if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
            const h = u.hostname.toLowerCase();
            return allowedHosts.some(d => h === d || h.endsWith('.' + d));
        } catch { return false; }
    };

    const requestBinaryOnce = async (targetUrl) => {
        let bridge = null;
        let httpProxy = '';
        let proxyAuthHeader = '';
        if (proxy) {
            if (/^https?:\/\//i.test(proxy)) {
                httpProxy = proxy;
            } else if (/^socks5h?:\/\//i.test(proxy)) {
                bridge = await require('./socksHttpBridge').createSocksHttpBridge(proxy, { requireAuth: true });
                httpProxy = bridge.httpProxyUrl;
                proxyAuthHeader = bridge.proxyAuthHeader || '';
            }
        }
        try {
            const target = new URL(targetUrl);
            const reqHeaders = {
                'User-Agent': 'VideoToolbox-Updater/3.3',
                'Accept': 'application/octet-stream,*/*',
            };
            const pipeToFileOrRedirect = (req, res, resolve, reject, wallTimer) => {
                const status = res.statusCode || 0;
                if (status >= 300 && status < 400 && res.headers?.location) {
                    res.resume();
                    clearTimeout(wallTimer);
                    resolve({ status, location: res.headers.location });
                    return;
                }
                if (status !== 200) {
                    res.resume();
                    clearTimeout(wallTimer);
                    reject(new Error(`下载官方引擎二进制失败 (HTTP ${status})`));
                    return;
                }
                const out = fs.createWriteStream(destFilePath, { flags: 'w', mode: 0o600 });
                let total = 0;
                let failed = false;
                const fail = (err) => {
                    if (failed) return;
                    failed = true;
                    clearTimeout(wallTimer);
                    try { req.destroy(); } catch { }
                    try { out.destroy(); } catch { }
                    try { if (fs.existsSync(destFilePath)) fs.unlinkSync(destFilePath); } catch { }
                    reject(err);
                };
                res.on('data', chunk => {
                    if (failed) return;
                    total += chunk.length;
                    if (total > maxBytes) {
                        fail(new Error('下载体积超过安全上限'));
                        return;
                    }
                    if (!out.write(chunk)) res.pause();
                });
                out.on('drain', () => { try { res.resume(); } catch { } });
                out.on('error', fail);
                res.on('error', fail);
                res.on('end', () => {
                    if (failed) return;
                    out.end(() => {
                        clearTimeout(wallTimer);
                        resolve({ status: 200, bytes: total });
                    });
                });
            };

            if (!httpProxy) {
                return await new Promise((resolve, reject) => {
                    let settled = false;
                    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(wallTimer); fn(v); } };
                    const req = https.request(target, {
                        method: 'GET',
                        headers: reqHeaders,
                        timeout: timeoutMs,
                        servername: target.hostname,
                        rejectUnauthorized: true,
                        lookup: require('./instagramEmbed').safeDnsLookup,
                    }, res => pipeToFileOrRedirect(req, res, v => done(resolve, v), e => done(reject, e), wallTimer));
                    const wallTimer = setTimeout(() => req.destroy(new Error('下载官方二进制总耗时超时')), timeoutMs + 5000);
                    wallTimer.unref?.();
                    req.on('timeout', () => req.destroy(new Error('下载官方二进制超时')));
                    req.on('error', e => done(reject, e));
                    req.end();
                });
            }

            const pUrl = new URL(httpProxy);
            const proxyIsHttps = pUrl.protocol === 'https:';
            const pPort = parseInt(pUrl.port, 10) || (proxyIsHttps ? 443 : 80);
            const targetPort = parseInt(target.port, 10) || 443;
            return await new Promise((resolve, reject) => {
                let settled = false;
                const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(wallTimer); fn(v); } };
                const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
                if (proxyAuthHeader) connectHeaders['Proxy-Authorization'] = proxyAuthHeader;
                else if (pUrl.username || pUrl.password) {
                    connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}`;
                }
                const proxyMod = proxyIsHttps ? https : http;
                let activeReq = null;
                const connectReq = proxyMod.request({
                    host: pUrl.hostname,
                    port: pPort,
                    method: 'CONNECT',
                    path: `${target.hostname}:${targetPort}`,
                    headers: connectHeaders,
                    timeout: timeoutMs,
                    ...(proxyIsHttps ? { servername: pUrl.hostname, rejectUnauthorized: true } : {}),
                });
                const wallTimer = setTimeout(() => {
                    try { connectReq.destroy(new Error('代理下载总耗时超时')); } catch { }
                    try { activeReq?.destroy(new Error('代理下载总耗时超时')); } catch { }
                }, timeoutMs + 5000);
                wallTimer.unref?.();
                connectReq.on('connect', (cRes, socket) => {
                    if (cRes.statusCode !== 200) {
                        socket.destroy();
                        return done(reject, new Error(`代理隧道失败 (${cRes.statusCode})`));
                    }
                    const tlsSock = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: true });
                    tlsSock.on('error', e => done(reject, e));
                    const req = https.request({
                        hostname: target.hostname,
                        port: targetPort,
                        path: `${target.pathname || '/'}${target.search || ''}`,
                        method: 'GET',
                        headers: reqHeaders,
                        createConnection: () => tlsSock,
                        timeout: timeoutMs,
                    }, res => pipeToFileOrRedirect(req, res, v => done(resolve, v), e => done(reject, e), wallTimer));
                    activeReq = req;
                    req.on('timeout', () => req.destroy(new Error('下载官方二进制超时')));
                    req.on('error', e => done(reject, e));
                    req.end();
                });
                connectReq.on('timeout', () => connectReq.destroy(new Error('代理连接超时')));
                connectReq.on('error', e => done(reject, e));
                connectReq.end();
            });
        } finally {
            if (bridge) await bridge.close().catch(() => { });
        }
    };

    let current = String(startUrl || '').trim();
    for (let hop = 0; hop <= maxRedirects; hop++) {
        if (!isAllowed(current)) throw new Error('安全策略：拒绝访问非官方二进制下载源地址');
        const res = await requestBinaryOnce(current);
        if (res.status >= 300 && res.status < 400 && res.location) {
            current = new URL(res.location, current).href;
            continue;
        }
        return res;
    }
    throw new Error('下载官方二进制重定向次数过多');
}

async function openOfficialGithubUrl(rawUrl) {
    const info = getAppUpdateInfo();
    const safeUrl = assertSafeGithubReleaseUrl(rawUrl || info.releasesUrl, info.repo);
    await require('electron').shell.openExternal(safeUrl);
    return safeUrl;
}

async function checkGithubUpdate() {
    const info = getAppUpdateInfo();
    const proxy = await resolveOptionalProxy();
    const apiUrl = `https://api.github.com/repos/${info.repo}/releases/latest`;

    let latestVersion = '';
    let releasePageUrl = info.latestUrl;
    let publishedAt = '';
    let releaseNotes = '';
    let zipName = '';
    let zipSize = 0;
    let source = 'github-api';

    const apiRes = await httpsRequestOnce(apiUrl, { proxy, timeoutMs: 12000 }).catch(() => null);
    let apiParsed = null;
    if (apiRes && apiRes.status === 200) {
        try { apiParsed = JSON.parse(apiRes.body || '{}'); } catch { apiParsed = null; }
    }
    if (apiParsed && typeof apiParsed === 'object') {
        latestVersion = String(apiParsed.tag_name || '').replace(/^v/i, '').trim();
        if (apiParsed.html_url) {
            try { releasePageUrl = assertSafeGithubReleaseUrl(apiParsed.html_url, info.repo); } catch { }
        }
        publishedAt = String(apiParsed.published_at || '');
        releaseNotes = String(apiParsed.body || '').slice(0, 1200);
        const zipAsset = (Array.isArray(apiParsed.assets) ? apiParsed.assets : []).find(a => /\.zip$/i.test(String(a?.name || '')));
        if (zipAsset) {
            zipName = String(zipAsset.name || '');
            zipSize = Number(zipAsset.size) || 0;
        }
    } else if (apiRes && apiRes.status === 404) {
        return {
            ...info,
            latestVersion: info.currentVersion,
            hasUpdate: false,
            releasePageUrl: info.releasesUrl,
            releaseNotes: '',
            message: 'GitHub 仓库暂无正式发布版本',
        };
    } else {
        // API 限流（403/429）或超时时，回退至 github.com/releases/latest 302 探测（先严格校验跳转域，再提取版本号）
        source = 'github-redirect';
        const headRes = await httpsRequestOnce(info.latestUrl, {
            method: 'HEAD',
            headers: { Accept: 'text/html' },
            proxy,
            timeoutMs: 12000,
        });
        const loc = String(headRes.headers?.location || '').trim();
        let safeLoc = '';
        if (loc) {
            try { safeLoc = assertSafeGithubReleaseUrl(loc, info.repo); } catch { safeLoc = ''; }
        }
        const tagMatch = safeLoc ? safeLoc.match(/\/releases\/tag\/v?([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[A-Za-z0-9._-]+)?)/i) : null;
        if (tagMatch) {
            latestVersion = tagMatch[1];
            releasePageUrl = safeLoc;
        } else if (headRes.status === 404) {
            return {
                ...info,
                latestVersion: info.currentVersion,
                hasUpdate: false,
                releasePageUrl: info.releasesUrl,
                releaseNotes: '',
                message: 'GitHub 仓库暂无正式发布版本',
            };
        } else {
            throw new Error(`无法连接 GitHub 检查更新（HTTP ${headRes.status || apiRes?.status || '网络错误'}），若所在网络无法直连 GitHub 请先在上方配置代理`);
        }
    }

    const hasUpdate = !!(latestVersion && compareSemver(latestVersion, info.currentVersion) > 0);
    return {
        ...info,
        latestVersion: latestVersion || info.currentVersion,
        hasUpdate,
        releasePageUrl,
        zipName,
        zipSize,
        publishedAt,
        releaseNotes,
        source,
    };
}

module.exports = {
    getAppUpdateInfo,
    compareSemver,
    assertSafeGithubReleaseUrl,
    normalizeRepo,
    fetchOfficialHttpsText,
    downloadOfficialHttpsBinary,
    openOfficialGithubUrl,
    checkGithubUpdate,
};
