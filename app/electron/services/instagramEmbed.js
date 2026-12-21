'use strict';
/**
 * 公开视频免登录辅助解析器（纯本地、零第三方依赖、零云端上传）：
 * 1) Instagram 公开 /embed/captioned/ 官方嵌入式页面解析（未登录 IG 时兜底提取公开 Reels/帖子高清 MP4）
 * 2) Facebook 手机分享短链（/share/r/...、/share/v/...、fb.watch/...）轻量 302 展开为规范视频链接
 * 3) 纯 Node.js 原生 HTTPS 连通性探测（无 curl.exe 精简 Win11 兜底）
 */
const http = require('http');
const https = require('https');
const tls = require('tls');
const dns = require('dns');
const net = require('net');

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function decodeEscapedUrl(raw) {
    if (!raw) return '';
    return String(raw)
        .replace(/\\u0026/gi, '&')
        .replace(/\\u002F/gi, '/')
        .replace(/\\u003D/gi, '=')
        .replace(/\\\//g, '/')
        .replace(/&amp;/gi, '&')
        .replace(/&#x26;/gi, '&')
        .trim();
}

function decodeHtmlText(raw) {
    return String(raw || '')
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\\n/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/\s+/g, ' ')
        .trim();
}

function extractInstagramShortcode(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (!/(^|\.)(instagram\.com|instagr\.am)$/i.test(u.hostname)) return null;
        const m = u.pathname.match(/^\/(reel|reels|p|tv)\/([A-Za-z0-9_-]{5,32})(?:\/|$)/i);
        if (!m) return null;
        const kind = m[1].toLowerCase() === 'reels' ? 'reel' : m[1].toLowerCase();
        return { kind, shortcode: m[2] };
    } catch {
        return null;
    }
}

function isInstagramShareUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (u.protocol !== 'https:') return false;
        return /(^|\.)(instagram\.com|instagr\.am)$/i.test(u.hostname) && /^\/share\//i.test(u.pathname);
    } catch {
        return false;
    }
}

function isFacebookShareUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (u.protocol !== 'https:') return false;
        const h = u.hostname.toLowerCase();
        if (/(^|\.)fb\.watch$/i.test(h)) return true;
        return /(^|\.)(facebook\.com|fb\.com)$/i.test(h) && /^\/share\/[rvp]\//i.test(u.pathname);
    } catch {
        return false;
    }
}

const ALLOWED_IG_HOSTS = ['instagram.com', 'instagr.am', 'cdninstagram.com', 'fbcdn.net'];
const ALLOWED_FB_HOSTS = ['facebook.com', 'fb.com', 'fb.watch', 'fbcdn.net', 'messenger.com'];

function isPrivateIpv4Octets(a, b, c = 0) {
    return a === 0 || a === 10 || a === 127
        || (a === 100 && b >= 64 && b <= 127)
        || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 0 && (c === 0 || c === 2))
        || (a === 192 && b === 168)
        || (a === 198 && (b === 18 || b === 19))
        || (a === 198 && b === 51 && c === 100)
        || (a === 203 && b === 0 && c === 113)
        || a >= 224;
}

function parseIpv6Words(ip) {
    let s = String(ip || '').toLowerCase();
    const zoneIdx = s.indexOf('%');
    if (zoneIdx >= 0) s = s.slice(0, zoneIdx);
    const v4Tail = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4Tail) {
        const octs = v4Tail.slice(2).map(Number);
        if (octs.some(o => o > 255)) return null;
        s = `${v4Tail[1]}${((octs[0] << 8) | octs[1]).toString(16)}:${((octs[2] << 8) | octs[3]).toString(16)}`;
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = 8 - (left.length + right.length);
    if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
    const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
    if (full.length !== 8) return null;
    const words = [];
    for (const part of full) {
        if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
        words.push(parseInt(part, 16));
    }
    return words;
}

function isPrivateWordPair(hi, lo) {
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff);
}

function isPrivateOrLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
    if (h.includes('%')) return true;

    const m4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (m4) {
        const [a, b, c, d] = m4.slice(1).map(Number);
        if (a > 255 || b > 255 || c > 255 || d > 255) return true;
        return isPrivateIpv4Octets(a, b, c);
    }

    if (h.includes(':') || net.isIPv6(h)) {
        const w = parseIpv6Words(h);
        if (!w) return true;
        const isZeroPrefix = (n) => w.slice(0, n).every(x => x === 0);
        if (isZeroPrefix(7) && (w[7] === 0 || w[7] === 1)) return true; // ::/128, ::1/128
        if ((w[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
        if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0) return true; // fe80::/10 & fec0::/10
        if ((w[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
        if (w[0] === 0x0100 && w.slice(1, 4).every(x => x === 0)) return true; // 100::/64 Discard
        if (w[0] === 0x2001 && w[1] === 0x0db8) return true; // 2001:db8::/32 Documentation
        // ::/96 (IPv4-compatible), ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (SIIT)
        if (isZeroPrefix(6)) return isPrivateWordPair(w[6], w[7]);
        if (isZeroPrefix(5) && w[5] === 0xffff) return isPrivateWordPair(w[6], w[7]);
        if (isZeroPrefix(4) && w[4] === 0xffff && w[5] === 0) return isPrivateWordPair(w[6], w[7]);
        // 64:ff9b::/96 & 64:ff9b:1::/48 (RFC 6052 / 8215 NAT64)
        if (w[0] === 0x0064 && w[1] === 0xff9b && (w[2] === 0 || w[2] === 1)) return isPrivateWordPair(w[6], w[7]);
        // 2002::/16 (6to4 内嵌 IPv4 在 w[1], w[2])
        if (w[0] === 0x2002) return isPrivateWordPair(w[1], w[2]);
        // 2001:0000::/32 (Teredo 客户端 IPv4 按位取反在 w[6]^0xffff, w[7]^0xffff)
        if (w[0] === 0x2001 && w[1] === 0x0000) return isPrivateWordPair(w[6] ^ 0xffff, w[7] ^ 0xffff);
    }
    return false;
}

/** 防 DNS Rebinding / nip.io 私网解析钩子：在建立直连 TCP 套接字前校验全部解析出的 IP */
function safeDnsLookup(hostname, options, callback) {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'object' && options ? { ...options } : {};
    if (isPrivateOrLoopbackHost(hostname)) {
        return process.nextTick(() => cb(Object.assign(new Error('安全策略：拒绝解析私网或回环主机'), { code: 'EACCES' })));
    }
    dns.lookup(hostname, { ...opts, all: true }, (err, addrs) => {
        if (err) return cb(err);
        const list = Array.isArray(addrs) ? addrs : [];
        if (!list.length || list.some(item => isPrivateOrLoopbackHost(item?.address || ''))) {
            return cb(Object.assign(new Error('安全策略：目标域名解析到私网或本机回环地址，已拦截连接'), { code: 'EACCES' }));
        }
        if (opts.all) return cb(null, list);
        return cb(null, list[0].address, list[0].family);
    });
}

function isAllowedRedirectTarget(rawUrl, allowedDomains) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (u.protocol !== 'https:') return false;
        const h = u.hostname.toLowerCase();
        if (isPrivateOrLoopbackHost(h)) return false;
        return allowedDomains.some(d => h === d || h.endsWith('.' + d));
    } catch {
        return false;
    }
}

/** 轻量单次 HTTP/HTTPS 请求（不自动跟随重定向；可选走 HTTP 或 SOCKS5 代理） */
async function requestOnce(targetUrl, { method = 'GET', headers = {}, proxy = '', timeoutMs = 12000 } = {}) {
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
        const isHttps = target.protocol === 'https:';
        const reqHeaders = {
            'User-Agent': BROWSER_UA,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
            'Accept-Encoding': 'identity',
            ...headers,
        };

        if (!httpProxy) {
            return await new Promise((resolve, reject) => {
                const mod = isHttps ? https : http;
                const req = mod.request(target, {
                    method,
                    headers: reqHeaders,
                    timeout: timeoutMs,
                    lookup: safeDnsLookup,
                    ...(isHttps ? { servername: target.hostname, rejectUnauthorized: true } : {}),
                }, res => {
                    const chunks = [];
                    let total = 0;
                    res.on('data', c => {
                        total += c.length;
                        if (total <= 4 * 1024 * 1024) chunks.push(c);
                    });
                    res.on('end', () => resolve({
                        status: res.statusCode || 0,
                        headers: res.headers || {},
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('timeout', () => { req.destroy(new Error('请求超时')); });
                req.on('error', reject);
                req.end();
            });
        }

        // 通过 HTTP/HTTPS 代理发起请求（HTTPS 目标走 CONNECT 隧道 + 显式 TLS 校验）
        const pUrl = new URL(httpProxy);
        const proxyIsHttps = pUrl.protocol === 'https:';
        const pPort = parseInt(pUrl.port, 10) || (proxyIsHttps ? 443 : 80);
        const proxyMod = proxyIsHttps ? https : http;
        const effectiveProxyAuth = proxyAuthHeader || ((pUrl.username || pUrl.password)
            ? `Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}`
            : '');
        if (!isHttps) {
            return await new Promise((resolve, reject) => {
                const req = proxyMod.request({
                    host: pUrl.hostname,
                    port: pPort,
                    method,
                    path: target.href,
                    headers: {
                        ...reqHeaders,
                        Host: target.host,
                        ...(effectiveProxyAuth ? { 'Proxy-Authorization': effectiveProxyAuth } : {}),
                    },
                    timeout: timeoutMs,
                    ...(proxyIsHttps ? { servername: pUrl.hostname, rejectUnauthorized: true } : {}),
                }, res => {
                    const chunks = [];
                    let total = 0;
                    res.on('data', c => {
                        total += c.length;
                        if (total > 4 * 1024 * 1024) { req.destroy(new Error('响应体积超限')); return; }
                        chunks.push(c);
                    });
                    res.on('end', () => resolve({
                        status: res.statusCode || 0,
                        headers: res.headers || {},
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('timeout', () => req.destroy(new Error('代理请求超时')));
                req.on('error', reject);
                req.end();
            });
        }

        // HTTPS via HTTP/HTTPS CONNECT tunnel
        const targetPort = parseInt(target.port, 10) || 443;
        return await new Promise((resolve, reject) => {
            const connectReq = proxyMod.request({
                host: pUrl.hostname,
                port: pPort,
                method: 'CONNECT',
                path: `${target.hostname}:${targetPort}`,
                headers: {
                    Host: `${target.hostname}:${targetPort}`,
                    ...(effectiveProxyAuth ? { 'Proxy-Authorization': effectiveProxyAuth } : {}),
                },
                timeout: timeoutMs,
                ...(proxyIsHttps ? { servername: pUrl.hostname, rejectUnauthorized: true } : {}),
            });
            connectReq.on('timeout', () => connectReq.destroy(new Error('代理隧道超时')));
            connectReq.on('error', reject);
            connectReq.on('connect', (res, socket) => {
                if (res.statusCode !== 200) {
                    socket.destroy();
                    return reject(new Error(`代理隧道建立失败 (${res.statusCode})`));
                }
                const tlsSock = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: true });
                tlsSock.on('error', reject);
                const req = https.request({
                    hostname: target.hostname,
                    port: targetPort,
                    path: `${target.pathname || '/'}${target.search || ''}`,
                    method,
                    headers: reqHeaders,
                    createConnection: () => tlsSock,
                    timeout: timeoutMs,
                }, finalRes => {
                    const chunks = [];
                    let total = 0;
                    finalRes.on('data', c => {
                        total += c.length;
                        if (total > 4 * 1024 * 1024) { req.destroy(new Error('响应体积超限')); return; }
                        chunks.push(c);
                    });
                    finalRes.on('end', () => resolve({
                        status: finalRes.statusCode || 0,
                        headers: finalRes.headers || {},
                        body: Buffer.concat(chunks).toString('utf8'),
                    }));
                });
                req.on('timeout', () => req.destroy(new Error('HTTPS 请求超时')));
                req.on('error', reject);
                req.end();
            });
            connectReq.end();
        });
    } finally {
        if (bridge) {
            try { await bridge.close(); } catch { }
        }
    }
}

/** 从 Instagram 官方公开 /embed/captioned/ HTML 中提取视频直链、封面、作者和标题 */
function parseInstagramEmbedHtml(html, shortcode, sourceUrl = '') {
    const text = String(html || '');
    if (!text) return null;

    let videoUrl = '';
    let thumbnail = '';
    let uploader = '';
    let title = '';
    let duration = 0;

    // 1) JSON 字段 video_url（embed captioned 的 gql_data 或 __additionalDataLoaded）
    const vidMatch = text.match(/"video_url"\s*:\s*"(https?:\\\/\\\/[^"]+|https?:\/\/[^"]+)"/i);
    if (vidMatch) videoUrl = decodeEscapedUrl(vidMatch[1]);

    // 2) 回退：HTML <video src="..."> 或 og:video
    if (!videoUrl) {
        const tagMatch = text.match(/<video[^>]+src=["'](https?:\/\/[^"']+)["']/i)
            || text.match(/<meta[^>]+property=["']og:video(?::secure_url)?["'][^>]+content=["'](https?:\/\/[^"']+)["']/i);
        if (tagMatch) videoUrl = decodeEscapedUrl(tagMatch[1]);
    }
    if (!videoUrl || !isAllowedRedirectTarget(videoUrl, ALLOWED_IG_HOSTS)) return null;

    // 提取封面图（严格校验官方 HTTPS 域名，防 SSRF 与恶意追踪地址）
    const thumbMatch = text.match(/"display_url"\s*:\s*"(https?:\\\/\\\/[^"]+|https?:\/\/[^"]+)"/i)
        || text.match(/<img[^>]+class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]+src=["'](https?:\/\/[^"']+)["']/i)
        || text.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https?:\/\/[^"']+)["']/i);
    if (thumbMatch) {
        const candThumb = decodeEscapedUrl(thumbMatch[1]);
        if (isAllowedRedirectTarget(candThumb, ALLOWED_IG_HOSTS)) thumbnail = candThumb;
    }

    // 提取作者用户名
    const userMatch = text.match(/"username"\s*:\s*"([^"\\]{1,64})"/i)
        || text.match(/class=["'][^"']*UsernameText[^"']*["'][^>]*>([^<]+)</i);
    if (userMatch) uploader = decodeHtmlText(userMatch[1]);

    // 提取标题 / 配文
    const capMatch = text.match(/"edge_media_to_caption"\s*:\s*\{\s*"edges"\s*:\s*\[\s*\{\s*"node"\s*:\s*\{\s*"text"\s*:\s*"((?:\\.|[^"\\]){1,240})/i)
        || text.match(/class=["'][^"']*Caption["'][^>]*>[\s\S]*?<a[^>]*>[^<]*<\/a>([\s\S]{1,220}?)<div/i)
        || text.match(/<title>([^<]{1,160})<\/title>/i);
    if (capMatch) {
        title = decodeHtmlText(capMatch[1].replace(/<[^>]+>/g, ' ')).slice(0, 120);
    }

    // 提取视频时长（若有）
    const durMatch = text.match(/"video_duration"\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
    if (durMatch) duration = Math.round(parseFloat(durMatch[1]) || 0);

    return {
        id: shortcode || 'instagram',
        title: title || (uploader ? `Instagram @${uploader} [${shortcode}]` : `Instagram Video [${shortcode}]`),
        uploader,
        thumbnail,
        duration,
        video_url: videoUrl,
        webpage_url: sourceUrl || `https://www.instagram.com/reel/${shortcode}/`,
        platform: 'instagram',
        is_video: true,
    };
}

/** 免登录抓取公开 Instagram 视频直链（失败或私密帖返回 null，不抛打断性异常） */
async function fetchInstagramEmbed(rawUrl, { proxy = '', timeoutMs = 15000 } = {}) {
    let targetUrl = String(rawUrl || '').trim();
    try {
        if (isInstagramShareUrl(targetUrl)) {
            let cur = targetUrl;
            for (let hop = 0; hop < 3; hop++) {
                const res = await requestOnce(cur, { method: 'GET', proxy, timeoutMs: Math.min(timeoutMs, 10000) });
                const loc = res.headers?.location;
                if (res.status >= 300 && res.status < 400 && loc) {
                    const next = new URL(loc, cur).href;
                    if (!isAllowedRedirectTarget(next, ALLOWED_IG_HOSTS)) break;
                    cur = next;
                    if (extractInstagramShortcode(cur)) {
                        targetUrl = cur;
                        break;
                    }
                    continue;
                }
                break;
            }
        }
        const parsed = extractInstagramShortcode(targetUrl);
        if (!parsed) return null;
        const embedUrl = `https://www.instagram.com/${parsed.kind}/${parsed.shortcode}/embed/captioned/`;
        const res = await requestOnce(embedUrl, {
            method: 'GET',
            proxy,
            timeoutMs,
            headers: { Referer: 'https://www.instagram.com/' },
        });
        if (res.status < 200 || res.status >= 400 || !res.body) return null;
        return parseInstagramEmbedHtml(res.body, parsed.shortcode, targetUrl);
    } catch {
        return null;
    }
}

/** 轻量展开 Facebook 分享短链（/share/r/...、/share/v/...、fb.watch/...）为规范视频链接 */
async function resolveFacebookShareUrl(rawUrl, { proxy = '', timeoutMs = 9000 } = {}) {
    const start = String(rawUrl || '').trim();
    if (!isFacebookShareUrl(start)) return start;
    try {
        let cur = start;
        for (let hop = 0; hop < 4; hop++) {
            const res = await requestOnce(cur, { method: 'GET', proxy, timeoutMs });
            const loc = res.headers?.location;
            if (res.status >= 300 && res.status < 400 && loc) {
                const next = new URL(loc, cur).href;
                // 严格限制仅在官方 HTTPS Facebook 域内跳转，防止 3xx SSRF 及跳去 /login
                if (!isAllowedRedirectTarget(next, ALLOWED_FB_HOSTS)) break;
                if (/\/login(?:\.php|\/|\?|$)/i.test(next)) break;
                cur = next;
                if (/\/(reel|videos|watch)\b/i.test(cur)) return cur;
                continue;
            }
            break;
        }
        return cur || start;
    } catch {
        return start;
    }
}

/** 纯 Node 原生 HTTPS 连通性探测（不依赖系统 curl.exe） */
async function probeUrlNode(targetUrl, { proxy = '', timeoutMs = 6000 } = {}) {
    const started = Date.now();
    try {
        const res = await requestOnce(targetUrl, { method: 'HEAD', proxy, timeoutMs });
        const ok = res.status >= 200 && res.status < 500;
        return { ok, status: res.status, ms: Date.now() - started };
    } catch (err) {
        return { ok: false, status: 0, ms: Date.now() - started, error: err?.message || '连接失败' };
    }
}

module.exports = {
    extractInstagramShortcode,
    isInstagramShareUrl,
    isFacebookShareUrl,
    isPrivateOrLoopbackHost,
    safeDnsLookup,
    isAllowedRedirectTarget,
    parseInstagramEmbedHtml,
    fetchInstagramEmbed,
    resolveFacebookShareUrl,
    probeUrlNode,
};
