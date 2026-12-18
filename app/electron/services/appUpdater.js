'use strict';
/**
 * 视频工具箱 · GitHub Releases 安全更新检测服务
 * - 严格仅访问官方 https://api.github.com 与 https://github.com（零非官方源、零无签名自动覆盖）
 * - 支持 API 限流（403/429）自动降级至 github.com/.../releases/latest 302 重定向探测
 * - 严格校验外部跳转 URL 必须属于配置的 GitHub 仓库官方发布页
 */
const https = require('https');
const http = require('http');
const { getEdition } = require('./edition');

const DEFAULT_REPO = 'buuok/VideoToolbox';
const DEFAULT_VERSION = '3.1.4';

function normalizeRepo(raw) {
    const val = String(raw || DEFAULT_REPO).trim();
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(val) ? val : DEFAULT_REPO;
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
    let parsed;
    try { parsed = new URL(String(rawUrl || '').trim()); } catch {
        throw new Error('无效的 GitHub 发布链接');
    }
    if (parsed.protocol !== 'https:') {
        throw new Error('安全策略：仅允许通过 HTTPS 打开 GitHub 发布页');
    }
    const host = parsed.hostname.toLowerCase();
    const expectedPrefix = `/${safeRepo.toLowerCase()}`;
    const pLower = parsed.pathname.toLowerCase();
    if (host === 'github.com' && (pLower === expectedPrefix || pLower.startsWith(`${expectedPrefix}/releases`))) {
        return parsed.href;
    }
    throw new Error('安全策略：拒绝打开非本软件官方 GitHub 发布页');
}

async function resolveOptionalProxy() {
    try {
        const ytdlp = require('./ytdlp');
        if (typeof ytdlp.resolveNetwork === 'function') {
            const net = await ytdlp.resolveNetwork();
            return String(net?.proxy || '').trim();
        }
    } catch { }
    return '';
}

async function httpsRequestOnce(targetUrl, { method = 'GET', headers = {}, proxy = '', timeoutMs = 12000 } = {}) {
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
        if (!httpProxy) {
            return await new Promise((resolve, reject) => {
                const req = https.request(target, { method, headers: reqHeaders, timeout: timeoutMs }, res => {
                    const chunks = [];
                    let total = 0;
                    res.on('data', c => {
                        total += c.length;
                        if (total <= 1024 * 1024) chunks.push(c);
                    });
                    res.on('end', () => resolve({
                        status: res.statusCode || 0,
                        headers: res.headers || {},
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('timeout', () => req.destroy(new Error('连接 GitHub 超时')));
                req.on('error', reject);
                req.end();
            });
        }
        // 通过 HTTP / 本地 SOCKS5 代理桥建立 HTTPS CONNECT 隧道
        const pUrl = new URL(httpProxy);
        const pPort = parseInt(pUrl.port, 10) || 80;
        const targetPort = parseInt(target.port, 10) || 443;
        return await new Promise((resolve, reject) => {
            const connectHeaders = { Host: `${target.hostname}:${targetPort}` };
            if (proxyAuthHeader) connectHeaders['Proxy-Authorization'] = proxyAuthHeader;
            else if (pUrl.username || pUrl.password) {
                connectHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}`;
            }
            const connectReq = http.request({
                host: pUrl.hostname,
                port: pPort,
                method: 'CONNECT',
                path: `${target.hostname}:${targetPort}`,
                headers: connectHeaders,
                timeout: timeoutMs,
            });
            connectReq.on('connect', (cRes, socket) => {
                if (cRes.statusCode !== 200) {
                    socket.destroy();
                    return reject(new Error(`代理隧道失败 (${cRes.statusCode})`));
                }
                const req = https.request({
                    host: target.hostname,
                    port: targetPort,
                    path: `${target.pathname}${target.search}`,
                    method,
                    headers: reqHeaders,
                    socket,
                    servername: target.hostname,
                    timeout: timeoutMs,
                }, res => {
                    const chunks = [];
                    let total = 0;
                    res.on('data', c => {
                        total += c.length;
                        if (total <= 1024 * 1024) chunks.push(c);
                    });
                    res.on('end', () => resolve({
                        status: res.statusCode || 0,
                        headers: res.headers || {},
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('timeout', () => req.destroy(new Error('连接 GitHub 超时')));
                req.on('error', reject);
                req.end();
            });
            connectReq.on('timeout', () => connectReq.destroy(new Error('代理连接超时')));
            connectReq.on('error', reject);
            connectReq.end();
        });
    } finally {
        if (bridge) await bridge.close().catch(() => { });
    }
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
    if (apiRes && apiRes.status === 200) {
        const data = JSON.parse(apiRes.body || '{}');
        latestVersion = String(data.tag_name || '').replace(/^v/i, '').trim();
        if (data.html_url) {
            try { releasePageUrl = assertSafeGithubReleaseUrl(data.html_url, info.repo); } catch { }
        }
        publishedAt = String(data.published_at || '');
        releaseNotes = String(data.body || '').slice(0, 1200);
        const zipAsset = (Array.isArray(data.assets) ? data.assets : []).find(a => /\.zip$/i.test(String(a?.name || '')));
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
        // API 限流（403/429）或超时时，回退至 github.com/releases/latest 302 探测（不受 API 限流影响）
        source = 'github-redirect';
        const headRes = await httpsRequestOnce(info.latestUrl, {
            method: 'HEAD',
            headers: { Accept: 'text/html' },
            proxy,
            timeoutMs: 12000,
        });
        const loc = String(headRes.headers?.location || '').trim();
        const tagMatch = loc.match(/\/releases\/tag\/v?([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:-[A-Za-z0-9._-]+)?)/i);
        if (tagMatch) {
            latestVersion = tagMatch[1];
            try { releasePageUrl = assertSafeGithubReleaseUrl(loc, info.repo); } catch { }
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
    checkGithubUpdate,
};
