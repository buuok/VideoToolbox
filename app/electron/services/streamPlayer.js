'use strict';
/**
 * 在线流媒体解析与受保护本地流代理服务（零第三方依赖、不开放本地 TCP 端口）
 * - 专供自定义协议 stream-media://play/<token>/<track> 使用
 * - 原始签名流地址、Cookie 与代理凭据仅留在主进程内存，绝不暴露给渲染进程或写入磁盘
 * - 支持单流直放（IG/FB/合流）与高清音画分离同步双轨（YouTube/FB 720p~4K），零转码秒开秒拖
 * - 仅针对极少数纯 HLS (.m3u8) 源自动走内置 FFmpeg 无损 fMP4 封装兜底
 * - 严格安全校验：192-bit 随机 Token、TTL 过期回收、重定向逐跳 SSRF 拦截、TLS 强制校验证书、Header CRLF 防注入
 */
const http = require('http');
const https = require('https');
const tls = require('tls');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ytdlp = require('./ytdlp');
const instagramEmbed = require('./instagramEmbed');
const socksHttpBridge = require('./socksHttpBridge');

const SESSION_TTL_MS = 30 * 60 * 1000; // 30 分钟空闲自动过期
const MAX_SESSIONS = 20;
const MAX_REDIRECTS = 5;
const YT_VIDEO_CHUNK_BYTES = 8 * 1024 * 1024; // YouTube 视频 8MB 透明分块，彻底避开开放连接限速（实测 0.75 -> 8.2+ MB/s）
const YT_AUDIO_CHUNK_BYTES = 2 * 1024 * 1024; // YouTube 音频 2MB 透明分块（实测 0.09 -> 8.3+ MB/s）
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const sessions = new Map(); // token -> sessionState

// ==================== 安全校验与 Header / Cookie 处理 ====================

function stripCrlf(value) {
    return String(value || '').replace(/[\r\n\0]+/g, '').trim();
}

function assertSafeStreamUrl(rawUrl, { allowPrivateTargets = false } = {}) {
    const s = String(rawUrl || '').trim();
    let u;
    try {
        u = new URL(s);
    } catch {
        throw new Error('无效的媒体流地址');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
        throw new Error(`安全策略：拒绝非 HTTP/HTTPS 媒体流协议 (${u.protocol})`);
    }
    if (u.username || u.password) {
        throw new Error('安全策略：拒绝含内嵌凭据的媒体流地址');
    }
    if (!allowPrivateTargets && instagramEmbed.isPrivateOrLoopbackHost(u.hostname)) {
        throw new Error('安全策略：拒绝访问本机回环或局域网私有媒体地址');
    }
    return u;
}

const HOP_BY_HOP_HEADERS = new Set([
    'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
    'accept-encoding', 'cookie',
]);

function sanitizeUpstreamHeaders(rawHeaders) {
    const out = {};
    if (!rawHeaders || typeof rawHeaders !== 'object') return out;
    for (const [rawKey, rawVal] of Object.entries(rawHeaders)) {
        const key = stripCrlf(rawKey);
        if (!key || !/^[A-Za-z0-9-]+$/.test(key)) continue;
        if (HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
        const val = stripCrlf(rawVal);
        if (!val) continue;
        out[key] = val;
    }
    return out;
}

/** 将 Netscape cookies.txt 文本解析为内存条目（绝不落盘、绝不输出日志） */
function parseNetscapeCookies(text) {
    const out = [];
    const lines = String(text || '').split(/\r?\n/);
    const nowSec = Math.floor(Date.now() / 1000);
    for (const raw of lines) {
        let line = raw.trim();
        if (!line) continue;
        if (line.startsWith('#HttpOnly_')) {
            line = line.slice('#HttpOnly_'.length);
        } else if (line.startsWith('#')) {
            continue;
        }
        const parts = line.split('\t');
        if (parts.length < 7) continue;
        const domain = parts[0].trim().toLowerCase();
        const includeSub = parts[1].trim().toUpperCase() === 'TRUE';
        const cookiePath = parts[2].trim() || '/';
        const secure = parts[3].trim().toUpperCase() === 'TRUE';
        const expires = Number(parts[4].trim()) || 0;
        const name = stripCrlf(parts[5]);
        const value = stripCrlf(parts.slice(6).join('\t'));
        if (!domain || !name) continue;
        if (expires > 0 && expires < nowSec) continue;
        out.push({ domain, includeSub, path: cookiePath, secure, expires, name, value });
    }
    return out;
}

function cookieMatchesUrl(cookie, urlObj) {
    if (!cookie || !urlObj) return false;
    if (cookie.secure && urlObj.protocol !== 'https:') return false;
    const host = urlObj.hostname.toLowerCase().replace(/\.+$/, '');
    const cDomain = cookie.domain.replace(/^\./, '');
    const domainOk = host === cDomain || ((cookie.includeSub || cookie.domain.startsWith('.')) && host.endsWith('.' + cDomain));
    if (!domainOk) return false;
    const reqPath = urlObj.pathname || '/';
    if (cookie.path === '/' || reqPath === cookie.path) return true;
    const prefix = cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`;
    return reqPath.startsWith(prefix);
}

function buildCookieHeaderForUrl(cookies, urlObj) {
    if (!Array.isArray(cookies) || !cookies.length || !urlObj) return '';
    const matched = [];
    const seen = new Set();
    for (const c of cookies) {
        if (!cookieMatchesUrl(c, urlObj)) continue;
        if (seen.has(c.name)) continue;
        seen.add(c.name);
        matched.push(`${c.name}=${c.value}`);
    }
    return matched.join('; ');
}

function loadMemoryCookiesForUrl(pageUrl, route) {
    if (!route || route.isPublic) return [];
    try {
        const siteLogin = require('./siteLogin');
        const settings = require('./settings').loadDownloadSettings();
        const plat = ytdlp.detectPlatform(pageUrl);
        let text = '';
        if (plat === 'youtube') {
            const ytFile = siteLogin.youtubeCookiesFilePath();
            if (siteLogin.hasCookieStorage(ytFile)) text = siteLogin.readCookiePlainText(ytFile);
        } else if (plat === 'instagram' || plat === 'facebook') {
            const siteFile = siteLogin.cookiesFilePath();
            if (siteLogin.hasCookieStorage(siteFile)) text = siteLogin.readCookiePlainText(siteFile);
        }
        if (!text && settings?.cookies_file) {
            const mp = require('./mediaPaths');
            const fs = require('fs');
            if (!mp.isUncOrDevicePath(settings.cookies_file) && fs.existsSync(settings.cookies_file)) {
                text = fs.readFileSync(settings.cookies_file, 'utf8');
            }
        }
        return text ? parseNetscapeCookies(text) : [];
    } catch {
        return [];
    }
}

const TWO_LEVEL_PUBLIC_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'com.br', 'com.au', 'com.tw', 'com.hk',
    'com.sg', 'com.my', 'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.tr', 'co.jp',
    'ne.jp', 'or.jp', 'co.kr', 'co.in', 'co.id', 'co.za', 'co.nz', 'com.cn', 'net.cn', 'org.cn',
]);

function getRootDomain(hostname) {
    const parts = String(hostname || '').toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
    if (parts.length <= 2) return parts.join('.');
    const tail2 = parts.slice(-2).join('.');
    if (parts.length >= 3 && TWO_LEVEL_PUBLIC_SUFFIXES.has(tail2)) {
        return parts.slice(-3).join('.');
    }
    return tail2;
}

// ==================== 格式筛选（支持 YouTube / FB / IG / 通用站点） ====================

const QUALITY_TIERS = [2160, 1440, 1080, 720, 480, 360];
const AUDIO_EXT_RE = /^(m4a|mp3|ogg|opus|wav|aac|flac)$/i;

function isHlsProtocol(proto, url) {
    const p = String(proto || '').toLowerCase();
    if (p.includes('m3u8')) return true;
    return /\.m3u8(?:$|\?)/i.test(String(url || ''));
}

function isDirectHttpFormat(f) {
    if (!f || !f.url || f.has_drm) return false;
    if (!/^https?:\/\//i.test(String(f.url))) return false;
    const ext = String(f.ext || '').toLowerCase();
    const proto = String(f.protocol || '').toLowerCase();
    if (ext === 'mhtml' || proto === 'mhtml' || proto.includes('dash')) return false;
    if (isHlsProtocol(proto, f.url)) return false;
    return proto === '' || proto === 'https' || proto === 'http';
}

function isHlsFormat(f) {
    if (!f || !f.url || f.has_drm) return false;
    if (!/^https?:\/\//i.test(String(f.url))) return false;
    return isHlsProtocol(f.protocol, f.url);
}

const MAX_DASH_FRAGMENTS = 10000;

function resolveDashFragmentUrls(f) {
    if (!f || !Array.isArray(f.fragments) || !f.fragments.length) return [];
    const base = typeof f.fragment_base_url === 'string' && /^https?:\/\//i.test(f.fragment_base_url) ? f.fragment_base_url : '';
    const urls = [];
    const cap = Math.min(f.fragments.length, MAX_DASH_FRAGMENTS);
    for (let i = 0; i < cap; i++) {
        const fr = f.fragments[i];
        if (!fr) continue;
        let candidate = '';
        if (typeof fr.url === 'string' && /^https?:\/\//i.test(fr.url)) {
            candidate = fr.url;
        } else if (base && typeof fr.path === 'string') {
            try { candidate = new URL(fr.path, base).href; } catch { }
        }
        if (!candidate || /[\r\n\0\s]/.test(candidate)) continue;
        try {
            const u = new URL(candidate);
            if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) {
                urls.push(u.href);
            }
        } catch { }
    }
    return urls;
}

function isDashSegmentsFormat(f) {
    if (!f || f.has_drm) return false;
    const proto = String(f.protocol || '').toLowerCase();
    if (!proto.includes('dash')) return false;
    const ext = String(f.ext || '').toLowerCase();
    if (ext !== 'mp4' && ext !== 'm4a') return false;
    return resolveDashFragmentUrls(f).length > 0;
}

function classifyTrackFlags(f) {
    const ext = String(f?.ext || '').toLowerCase();
    const vcodec = f?.vcodec == null ? '' : String(f.vcodec).toLowerCase();
    const acodec = f?.acodec == null ? '' : String(f.acodec).toLowerCase();
    const note = String(f?.format_note || '').toLowerCase();
    const hasVideo = vcodec !== 'none'
        && ext !== 'mhtml'
        && !(vcodec === '' && AUDIO_EXT_RE.test(ext))
        && !/\baudio only\b/.test(note);
    const hasAudio = acodec !== 'none'
        && !/\bvideo only\b/.test(note)
        && !(acodec === '' && vcodec !== '' && vcodec !== 'none' && /dash[-_ ]?video/i.test(String(f?.format_id || '')));
    return { hasVideo, hasAudio };
}

function videoCodecScore(f) {
    const vc = String(f?.vcodec || '').toLowerCase();
    const ext = String(f?.ext || '').toLowerCase();
    if (/^hev1|^hvc1|hevc|h265/i.test(vc)) return -50; // Win11 未装 HEVC 扩展时可能黑屏
    let score = 0;
    if (/^avc1|h264/.test(vc)) score += 40;
    else if (/^vp0?9|vp8/.test(vc)) score += 30;
    else if (/^av01|av1/.test(vc)) score += 22;
    else if (!vc) score += 25; // FB/IG 常见未标 vcodec 的标准 H.264 MP4
    else score += 5;
    if (ext === 'mp4') score += 8;
    else if (ext === 'webm') score += 4;
    return score;
}

function audioCodecScore(f) {
    const ac = String(f?.acodec || '').toLowerCase();
    const ext = String(f?.ext || '').toLowerCase();
    let score = 0;
    if (/^mp4a|aac/.test(ac)) score += 40;
    else if (/opus/.test(ac)) score += 30;
    else if (/mp3|vorbis/.test(ac)) score += 20;
    else if (!ac) score += 15;
    if (ext === 'm4a' || ext === 'mp4') score += 6;
    else if (ext === 'webm') score += 3;
    const ch = Number(f?.audio_channels) || 0;
    const abr = Number(f?.abr) || Number(f?.tbr) || 0;
    // 在线流畅播放优先标准立体声高效码率（如 YouTube itag=140 128k AAC），避开 3 倍体积的 5.1 环绕音轨（itag=258）
    if (ch > 2) score -= 22;
    if (abr >= 96 && abr <= 192) score += 16;
    else if (abr > 192) score += 8;
    else score += Math.min(12, abr / 10);
    return score;
}

function formatShortHeight(f) {
    const w = Number(f?.width) || 0;
    const h = Number(f?.height) || 0;
    if (w > 0 && h > 0) return Math.round(Math.min(w, h));
    if (h > 0) return Math.round(h);
    const idOrNote = `${f?.format_id || ''} ${f?.format_note || ''}`.toLowerCase();
    if (/\b2160p|4k\b/.test(idOrNote)) return 2160;
    if (/\b1440p|2k\b/.test(idOrNote)) return 1440;
    if (/\b1080p\b/.test(idOrNote)) return 1080;
    if (/\b720p|\bhd\b/.test(idOrNote)) return 720;
    if (/\b480p\b/.test(idOrNote)) return 480;
    if (/\b360p|\bsd\b/.test(idOrNote)) return 360;
    return 0;
}

function snapToTier(height) {
    if (!(height > 0)) return 0;
    return QUALITY_TIERS.find(t => Math.abs(height - t) <= Math.max(40, t * 0.14)) || 0;
}

function mimeForFormat(f, isAudioOnly = false) {
    const ext = String(f?.ext || '').toLowerCase();
    if (isAudioOnly) {
        if (ext === 'webm' || /opus/i.test(String(f?.acodec || ''))) return 'audio/webm';
        if (ext === 'mp3') return 'audio/mpeg';
        if (ext === 'ogg') return 'audio/ogg';
        return 'audio/mp4';
    }
    if (ext === 'webm') return 'video/webm';
    if (ext === 'mov') return 'video/quicktime';
    return 'video/mp4';
}

function pickBestAudioStream(audioFormats, { audioFormatId = '', audioLang = 'original' } = {}) {
    if (!audioFormats.length) return null;
    if (audioFormatId) {
        const exact = audioFormats.find(f => String(f.format_id || '') === String(audioFormatId));
        if (exact) return exact;
    }
    const lang = String(audioLang || 'original').trim().toLowerCase();
    let best = null;
    let bestScore = -Infinity;
    for (const f of audioFormats) {
        let score = audioCodecScore(f);
        const note = String(f.format_note || '');
        const fLang = String(f.language || '').trim().toLowerCase();
        const isDubbed = /dubbed|auto[- ]?dub/i.test(note);
        const isOriginal = !isDubbed && (/original/i.test(note) || Number(f.language_preference) > 0 || !!f.audio_track?.original);
        if (lang === 'original') {
            if (isOriginal) score += 200;
            else if (!isDubbed) score += 60;
            else score -= 120;
        } else if (lang && lang !== 'default') {
            const base = lang.split('-')[0];
            if (fLang === lang) score += 200;
            else if (fLang.startsWith(base)) score += 140;
        }
        if (score > bestScore) {
            bestScore = score;
            best = f;
        }
    }
    return best;
}

function parseQualityHeight(quality) {
    const q = String(quality || 'auto').trim().toLowerCase();
    if (!q || q === 'auto') return 1080; // 自动档默认优先 1080p，兼顾画质与加载速度
    if (q === 'best' || q === '4k') return 2160;
    const n = parseInt(q.replace(/p$/i, ''), 10);
    return Number.isFinite(n) && n >= 144 ? n : 1080;
}

function selectStreamFormats(info, options = {}) {
    if (info?.live_status === 'is_upcoming') {
        throw new Error('该直播/首播尚未开播，请等待主播正式开播后再播放');
    }
    const formats = Array.isArray(info?.formats) ? info.formats : [];
    const directCombined = [];
    const directVideoOnly = [];
    const directAudioOnly = [];
    const hlsMuxed = [];
    const hlsVideoOnly = [];
    const hlsAudioOnly = [];
    const dashVideoOnly = [];
    const dashAudioOnly = [];

    for (const f of formats) {
        if (!f || (!f.url && !Array.isArray(f.fragments))) continue;
        const { hasVideo, hasAudio } = classifyTrackFlags(f);
        if (isDirectHttpFormat(f)) {
            if (hasVideo && hasAudio) directCombined.push(f);
            else if (hasVideo) directVideoOnly.push(f);
            else if (hasAudio) directAudioOnly.push(f);
        } else if (isHlsFormat(f)) {
            if (hasVideo && hasAudio) hlsMuxed.push(f);
            else if (hasVideo) hlsVideoOnly.push(f);
            else if (hasAudio) hlsAudioOnly.push(f);
        } else if (isDashSegmentsFormat(f)) {
            if (hasVideo) dashVideoOnly.push(f);
            else if (hasAudio) dashAudioOnly.push(f);
        }
    }

    // 若 info 根级有直链（部分单流站点），补充兜底
    if (!directCombined.length && !directVideoOnly.length && !hlsMuxed.length && !dashVideoOnly.length && info?.url && /^https?:\/\//i.test(info.url)) {
        if (isHlsProtocol(info.protocol, info.url)) {
            hlsMuxed.push({ url: info.url, ext: info.ext || 'mp4', width: info.width, height: info.height, http_headers: info.http_headers });
        } else {
            directCombined.push({ url: info.url, ext: info.ext || 'mp4', width: info.width, height: info.height, vcodec: info.vcodec, acodec: info.acodec, http_headers: info.http_headers });
        }
    }

    // 优先使用带音轨的完整 HLS；若分离 HLS 同时具备画面与音轨，也可由内置 FFmpeg 零转码合流
    const hlsCandidates = hlsMuxed.length
        ? hlsMuxed
        : ((hlsAudioOnly.length || (!directCombined.length && !directVideoOnly.length && !dashVideoOnly.length)) ? hlsVideoOnly : []);

    // 整理可供用户切换的画质列表（涵盖直链、高画质 HLS 与刚下播 post_live DASH 分片流）
    const availableTiersSet = new Set();
    const hasAudioTrack = directAudioOnly.length > 0;
    const hasDashAudio = dashAudioOnly.length > 0 || hasAudioTrack;
    const allPlayableVideos = [
        ...directCombined,
        ...(hasAudioTrack ? directVideoOnly : []),
        ...hlsCandidates,
        ...(hasDashAudio ? dashVideoOnly : []),
    ];
    for (const f of allPlayableVideos) {
        if (videoCodecScore(f) < 0) continue;
        const tier = snapToTier(formatShortHeight(f));
        if (tier) availableTiersSet.add(tier);
    }
    const availableQualities = QUALITY_TIERS.filter(t => availableTiersSet.has(t)).map(t => `${t}p`);

    const targetH = parseQualityHeight(options.quality);
    const customAudioRequested = !!(options.audioFormatId && String(options.audioFormatId).trim());
    const audioTracks = ytdlp.extractAudioTracks(info || {});
    const multiAudioVideo = audioTracks.length > 1;

    const scoreVideoForTarget = (f) => {
        const h = formatShortHeight(f) || 360;
        const cScore = videoCodecScore(f);
        if (cScore < 0) return -10000 + h;
        // 优先 <= targetH 且尽量贴近 targetH；若所有画质都大于 targetH，取最接近的最小者
        const dist = h <= targetH ? (targetH - h) : (h - targetH) * 2.5 + 400;
        const fpsBonus = (Number(f.fps) || 0) >= 48 ? 3 : 0;
        const tbrBonus = Math.min(10, (Number(f.vbr) || Number(f.tbr) || 0) / 1000);
        return 5000 - dist + cScore + fpsBonus + tbrBonus;
    };

    const pickTop = (list) => {
        let best = null;
        let bestS = -Infinity;
        for (const f of list) {
            const s = scoreVideoForTarget(f);
            if (s > bestS) { bestS = s; best = f; }
        }
        return best;
    };

    const bestCombined = pickTop(directCombined);
    const bestVideoOnly = pickTop(directVideoOnly);
    const bestHls = pickTop(hlsCandidates);
    const bestDashVideo = pickTop(dashVideoOnly);
    const bestAudioOnly = pickBestAudioStream(directAudioOnly, {
        audioFormatId: options.audioFormatId,
        audioLang: options.audioLang || 'original',
    });
    const bestHlsAudio = pickBestAudioStream(hlsAudioOnly, {
        audioFormatId: options.audioFormatId,
        audioLang: options.audioLang || 'original',
    });
    const bestDashAudio = pickBestAudioStream(dashAudioOnly, {
        audioFormatId: options.audioFormatId,
        audioLang: options.audioLang || 'original',
    });

    // 判断使用「单流直放」、「高清音画分离双轨同步」、「post_live DASH 分片流」还是「高画质 HLS 无损封装」
    const combH = bestCombined ? formatShortHeight(bestCombined) : 0;
    const splitH = bestVideoOnly ? formatShortHeight(bestVideoOnly) : 0;
    const hlsH = bestHls ? formatShortHeight(bestHls) : 0;
    const dashH = bestDashVideo ? formatShortHeight(bestDashVideo) : 0;
    const canDual = !!(bestVideoOnly && bestAudioOnly);
    const canDashDual = !!(bestDashVideo && (bestDashAudio || bestAudioOnly));
    const maxAltH = Math.max(canDual ? splitH : 0, hlsH, canDashDual ? dashH : 0);
    const combinedMatchesGoal = !!bestCombined
        && !customAudioRequested
        && !multiAudioVideo
        && (maxAltH === 0 || combH >= Math.min(targetH, maxAltH) * 0.9);

    if (combinedMatchesGoal) {
        const h = formatShortHeight(bestCombined);
        return {
            mode: 'single',
            quality: snapToTier(h) ? `${snapToTier(h)}p` : (h ? `${h}p` : '标清'),
            availableQualities,
            video: {
                url: bestCombined.url,
                mime: mimeForFormat(bestCombined, false),
                headers: sanitizeUpstreamHeaders(bestCombined.http_headers || info?.http_headers),
                filesize: Number(bestCombined.filesize) || Number(bestCombined.filesize_approx) || 0,
                height: h,
                fps: Math.round(Number(bestCombined.fps) || 0),
                formatId: String(bestCombined.format_id || ''),
            },
            audio: null,
        };
    }

    if (canDual) {
        const h = formatShortHeight(bestVideoOnly);
        return {
            mode: 'dual',
            quality: snapToTier(h) ? `${snapToTier(h)}p` : (h ? `${h}p` : '高清'),
            availableQualities,
            video: {
                url: bestVideoOnly.url,
                mime: mimeForFormat(bestVideoOnly, false),
                headers: sanitizeUpstreamHeaders(bestVideoOnly.http_headers || info?.http_headers),
                filesize: Number(bestVideoOnly.filesize) || Number(bestVideoOnly.filesize_approx) || 0,
                height: h,
                fps: Math.round(Number(bestVideoOnly.fps) || 0),
                formatId: String(bestVideoOnly.format_id || ''),
            },
            audio: {
                url: bestAudioOnly.url,
                mime: mimeForFormat(bestAudioOnly, true),
                headers: sanitizeUpstreamHeaders(bestAudioOnly.http_headers || info?.http_headers),
                filesize: Number(bestAudioOnly.filesize) || Number(bestAudioOnly.filesize_approx) || 0,
                formatId: String(bestAudioOnly.format_id || ''),
                lang: String(bestAudioOnly.language || ''),
            },
        };
    }

    // YouTube 刚结束尚在归档期的直播回放（live_status === 'post_live'，全流为 http_dash_segments fMP4 分片）
    if (canDashDual && (!bestCombined || dashH > combH * 1.15) && dashH >= hlsH) {
        const h = formatShortHeight(bestDashVideo);
        const vFrags = resolveDashFragmentUrls(bestDashVideo);
        const totalDur = Number(info?.duration) || 0;
        const vFragDur = Number(bestDashVideo.target_duration) || (totalDur > 0 && vFrags.length ? totalDur / vFrags.length : 5);
        const audioFmt = bestDashAudio || bestAudioOnly;
        const aFrags = bestDashAudio ? resolveDashFragmentUrls(bestDashAudio) : [];
        const aFragDur = bestDashAudio
            ? (Number(bestDashAudio.target_duration) || (totalDur > 0 && aFrags.length ? totalDur / aFrags.length : vFragDur))
            : 0;
        return {
            mode: 'dash_segments',
            quality: snapToTier(h) ? `${snapToTier(h)}p` : (h ? `${h}p` : '高清'),
            availableQualities: availableQualities.length ? availableQualities : (snapToTier(h) ? [`${snapToTier(h)}p`] : []),
            video: {
                url: vFrags[0],
                fragments: vFrags,
                targetDuration: vFragDur,
                mime: 'video/mp4',
                headers: sanitizeUpstreamHeaders(bestDashVideo.http_headers || info?.http_headers),
                filesize: 0,
                height: h,
                fps: Math.round(Number(bestDashVideo.fps) || 0),
                formatId: String(bestDashVideo.format_id || ''),
            },
            audio: audioFmt ? {
                url: aFrags[0] || audioFmt.url,
                fragments: aFrags.length ? aFrags : null,
                targetDuration: aFragDur || vFragDur,
                mime: 'audio/mp4',
                headers: sanitizeUpstreamHeaders(audioFmt.http_headers || info?.http_headers),
                filesize: Number(audioFmt.filesize) || Number(audioFmt.filesize_approx) || 0,
                formatId: String(audioFmt.format_id || ''),
                lang: String(audioFmt.language || ''),
            } : null,
        };
    }

    // 若无分离双轨但存在更高清的 HLS（例如直播流或 SABR 场景下直链仅 360p，而 HLS 有 720p/1080p），优先高画质 HLS 无损封装
    if (bestHls && (!bestCombined || hlsH > combH * 1.15)) {
        const h = formatShortHeight(bestHls);
        const hlsHasOwnAudio = classifyTrackFlags(bestHls).hasAudio;
        return {
            mode: 'hls_remux',
            quality: snapToTier(h) ? `${snapToTier(h)}p` : (h ? `${h}p` : '流媒体'),
            availableQualities: availableQualities.length ? availableQualities : (snapToTier(h) ? [`${snapToTier(h)}p`] : []),
            video: {
                url: bestHls.url,
                hlsAudioUrl: (!hlsHasOwnAudio && bestHlsAudio?.url) ? bestHlsAudio.url : '',
                mime: 'video/mp4',
                headers: sanitizeUpstreamHeaders(bestHls.http_headers || info?.http_headers),
                filesize: 0,
                height: h,
                fps: Math.round(Number(bestHls.fps) || 0),
                formatId: String(bestHls.format_id || ''),
            },
            audio: null,
        };
    }

    if (bestCombined) {
        const h = formatShortHeight(bestCombined);
        return {
            mode: 'single',
            quality: snapToTier(h) ? `${snapToTier(h)}p` : (h ? `${h}p` : '标清'),
            availableQualities,
            video: {
                url: bestCombined.url,
                mime: mimeForFormat(bestCombined, false),
                headers: sanitizeUpstreamHeaders(bestCombined.http_headers || info?.http_headers),
                filesize: Number(bestCombined.filesize) || Number(bestCombined.filesize_approx) || 0,
                height: h,
                fps: Math.round(Number(bestCombined.fps) || 0),
                formatId: String(bestCombined.format_id || ''),
            },
            audio: null,
        };
    }

    // HLS (.m3u8) 兜底（由主进程内置 FFmpeg 无损转 fMP4 流）
    if (hlsCandidates.length) {
        const picked = bestHls || hlsCandidates[0];
        const h = formatShortHeight(picked);
        const hlsHasOwnAudio = classifyTrackFlags(picked).hasAudio;
        return {
            mode: 'hls_remux',
            quality: snapToTier(h) ? `${snapToTier(h)}p` : (h ? `${h}p` : '流媒体'),
            availableQualities: availableQualities.length ? availableQualities : (snapToTier(h) ? [`${snapToTier(h)}p`] : []),
            video: {
                url: picked.url,
                hlsAudioUrl: (!hlsHasOwnAudio && bestHlsAudio?.url) ? bestHlsAudio.url : '',
                mime: 'video/mp4',
                headers: sanitizeUpstreamHeaders(picked.http_headers || info?.http_headers),
                filesize: 0,
                height: h,
                fps: Math.round(Number(picked.fps) || 0),
                formatId: String(picked.format_id || ''),
            },
            audio: null,
        };
    }

    throw new Error('该链接未返回可供播放器解码的视频流（可能是纯图片帖、私密视频或加密直播）');
}

// ==================== 字幕提取、清洗解析与抗 429 受保护拉取 ====================

const SUB_LANG_PRIORITY = ['zh-hans', 'zh-cn', 'zh', 'zh-orig', 'zh-hant', 'zh-tw', 'en-orig', 'en', 'en-us', 'en-gb', 'pt', 'pt-br', 'es', 'ja', 'ko', 'fr', 'de'];
const SUB_LANG_LABELS = {
    'zh-hans': '简体中文', 'zh-cn': '简体中文', 'zh-hant': '繁体中文', 'zh-tw': '繁体中文', 'zh': '中文', 'zh-orig': '中文（原声）',
    'en': '英语', 'en-orig': '英语（原声）', 'en-us': '英语 (美)', 'en-gb': '英语 (英)',
    'pt': '葡萄牙语', 'pt-br': '葡萄牙语 (巴)', 'es': '西班牙语',
    'ja': '日语', 'ko': '韩语', 'fr': '法语', 'de': '德语',
};
const SUB_EXT_PREF = ['vtt', 'json3', 'srv3', 'srt'];

function extractPlayableSubtitles(info) {
    const found = [];
    const seen = new Set();
    const scan = (bag, isAuto) => {
        if (!bag || typeof bag !== 'object') return;
        for (const [lang, entries] of Object.entries(bag)) {
            if (!Array.isArray(entries)) continue;
            const low = String(lang || '').toLowerCase();
            if (!low || seen.has(`${low}|${isAuto ? 'auto' : 'man'}`)) continue;

            // 收集安全可用的字幕候选源（优先非 M3U8 直链 vtt，同时保留 json3 / srv3 / srt 作抗限流备选）
            const validEntries = [];
            for (const ext of SUB_EXT_PREF) {
                for (const e of entries) {
                    if (!e || String(e.ext || '').toLowerCase() !== ext || !/^https:\/\//i.test(String(e.url || ''))) continue;
                    try { assertSafeStreamUrl(e.url); } catch { continue; }
                    const isM3u = isHlsProtocol(e.protocol, e.url) || /manifest\.googlevideo\.com/i.test(String(e.url));
                    validEntries.push({
                        ext,
                        url: e.url,
                        name: e.name || '',
                        isM3u,
                        headers: sanitizeUpstreamHeaders(e.http_headers || info?.http_headers),
                    });
                }
            }
            if (!validEntries.length) continue;
            validEntries.sort((a, b) => (a.isM3u ? 1 : 0) - (b.isM3u ? 1 : 0));
            const primary = validEntries[0];

            seen.add(`${low}|${isAuto ? 'auto' : 'man'}`);
            const base = low.split('-')[0];
            const baseName = SUB_LANG_LABELS[low] || SUB_LANG_LABELS[base] || String(primary.name || lang).slice(0, 24);
            const priIdx = SUB_LANG_PRIORITY.indexOf(low);
            const basePriIdx = SUB_LANG_PRIORITY.indexOf(base);
            const isTranslated = /[?&]tlang=/i.test(String(primary.url || ''));
            const rank = (isAuto ? (isTranslated ? 120 : 80) : 0) + (priIdx >= 0 ? priIdx : (basePriIdx >= 0 ? basePriIdx + 20 : 60));

            let label;
            if (!isAuto) {
                label = baseName.includes('（') ? baseName : `${baseName}（原版）`;
            } else if (low.endsWith('-orig')) {
                label = `${baseName.replace(/（原声）$/, '')}（原声自动）`;
            } else {
                label = `${baseName}（自动）`;
            }

            found.push({
                id: `${isAuto ? 'auto' : 'sub'}_${low.replace(/[^a-z0-9_-]/g, '')}`,
                lang,
                baseLang: base,
                label,
                auto: isAuto,
                isTranslated,
                ext: primary.ext,
                url: primary.url,
                headers: primary.headers,
                altEntries: validEntries.slice(1).map(({ ext, url, headers }) => ({ ext, url, headers })),
                _rank: rank,
            });
        }
    };
    scan(info?.subtitles, false);
    scan(info?.automatic_captions, true);
    return found.sort((a, b) => a._rank - b._rank).slice(0, 14);
}

function decodeHtmlEntities(str) {
    return String(str || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;|&#x27;/gi, "'")
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&amp;/gi, '&')
        .replace(/&#(\d+);/g, (_, code) => {
            const n = parseInt(code, 10);
            return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : _;
        });
}

function cleanCueLineText(raw) {
    return decodeHtmlEntities(
        String(raw || '')
            .replace(/<\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}>/g, '')
            .replace(/<\/?c(?:\.[^>]*)?>/gi, '')
            .replace(/<[^>]+>/g, '')
            .replace(/\{\\[^}]*\}/g, '')
    )
        .split(/\r?\n/)
        .map(l => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .trim();
}

function parseVttTimestamp(ts) {
    const parts = String(ts || '').trim().replace(',', '.').split(':');
    if (parts.length === 3) {
        return (parseInt(parts[0], 10) || 0) * 3600 + (parseInt(parts[1], 10) || 0) * 60 + (parseFloat(parts[2]) || 0);
    }
    if (parts.length === 2) {
        return (parseInt(parts[0], 10) || 0) * 60 + (parseFloat(parts[1]) || 0);
    }
    return NaN;
}

/** 归一化与去重（消除 YouTube 自动字幕 10ms 闪帧及双行滚屏上下重复行） */
function normalizeAndDedupeCues(rawCues) {
    const sorted = rawCues
        .filter(c => c && Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start && c.text)
        .sort((a, b) => a.start - b.start || a.end - b.end);
    const out = [];
    for (let i = 0; i < sorted.length; i++) {
        const cur = { start: sorted[i].start, end: sorted[i].end, text: sorted[i].text };
        const next = sorted[i + 1];
        // 丢弃 YouTube 滚屏过渡的 <45ms 瞬闪重复帧
        if (cur.end - cur.start < 0.045 && next && next.start <= cur.end + 0.05 && next.text.includes(cur.text)) {
            continue;
        }
        const prev = out[out.length - 1];
        if (prev) {
            if (prev.text === cur.text && cur.start <= prev.end + 0.15) {
                prev.end = Math.max(prev.end, cur.end);
                continue;
            }
            // YouTube 双行滚屏：当前块首行等于上一块末行时，剥去重复首行，只展示新说出的句子
            const curLines = cur.text.split('\n');
            const prevLines = prev.text.split('\n');
            const prevLast = prevLines[prevLines.length - 1];
            if (curLines.length >= 2 && curLines[0] === prevLast && cur.start <= prev.end + 0.4) {
                cur.text = curLines.slice(1).join('\n').trim();
                if (!cur.text) continue;
            }
            if (prev.end > cur.start) {
                prev.end = cur.start;
                if (prev.end - prev.start < 0.04) out.pop();
            }
        }
        out.push({
            start: Math.round(cur.start * 1000) / 1000,
            end: Math.round(cur.end * 1000) / 1000,
            text: cur.text,
        });
    }
    return out;
}

/** 解析 WebVTT / SRT / YouTube JSON3 / SRV3 XML 为干净统一的 [{ start, end, text }] 队列 */
function parseSubtitleCues(rawText, formatHint = 'vtt') {
    const body = String(rawText || '').replace(/^\uFEFF/, '').trim();
    if (!body || /^\s*<!DOCTYPE\s+html|^\s*<html[\s>]/i.test(body)) return [];

    // 1) YouTube JSON3
    if (formatHint === 'json3' || (body.startsWith('{') && body.includes('"events"'))) {
        try {
            const parsed = JSON.parse(body);
            if (Array.isArray(parsed?.events)) {
                const rawCues = [];
                for (const ev of parsed.events) {
                    if (!ev || !Array.isArray(ev.segs)) continue;
                    const start = (Number(ev.tStartMs) || 0) / 1000;
                    const dur = (Number(ev.dDurationMs) || 2500) / 1000;
                    const text = cleanCueLineText(ev.segs.map(s => s?.utf8 || '').join(''));
                    if (text) rawCues.push({ start, end: start + Math.max(0.2, dur), text });
                }
                return normalizeAndDedupeCues(rawCues);
            }
        } catch { }
    }

    // 2) YouTube SRV3 / TimedText XML
    if (formatHint === 'srv3' || /^<\?xml|^<(?:timedtext|transcript)[\s>]/i.test(body)) {
        const rawCues = [];
        const pRe = /<(?:p|text)\b([^>]*)>([\s\S]*?)<\/(?:p|text)>/gi;
        let m;
        while ((m = pRe.exec(body)) !== null) {
            const attrs = m[1] || '';
            const inner = m[2] || '';
            const tMs = /\bt="(\d+)"/i.exec(attrs);
            const dMs = /\bd="(\d+)"/i.exec(attrs);
            const sSec = /\bstart="([0-9.]+)"/i.exec(attrs);
            const durSec = /\bdur="([0-9.]+)"/i.exec(attrs);
            const start = tMs ? Number(tMs[1]) / 1000 : (sSec ? Number(sSec[1]) : NaN);
            const dur = dMs ? Number(dMs[1]) / 1000 : (durSec ? Number(durSec[1]) : 2.5);
            const text = cleanCueLineText(inner);
            if (Number.isFinite(start) && text) {
                rawCues.push({ start, end: start + Math.max(0.2, dur), text });
            }
        }
        if (rawCues.length) return normalizeAndDedupeCues(rawCues);
    }

    // 3) 标准 WebVTT & SRT
    const lines = body.split(/\r?\n/);
    const rawCues = [];
    const timeRe = /^((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i].trim();
        if (!line || /^WEBVTT\b/i.test(line) || /^(?:Kind|Language):/i.test(line)) {
            i++;
            continue;
        }
        if (/^(?:NOTE|STYLE|REGION)\b/i.test(line)) {
            i++;
            while (i < lines.length && lines[i].trim()) i++;
            continue;
        }
        const tm = timeRe.exec(line);
        if (!tm) {
            i++;
            continue;
        }
        const start = parseVttTimestamp(tm[1]);
        const end = parseVttTimestamp(tm[2]);
        i++;
        const textLines = [];
        while (i < lines.length && lines[i].trim() !== '') {
            if (timeRe.test(lines[i].trim())) break;
            textLines.push(lines[i]);
            i++;
        }
        const text = cleanCueLineText(textLines.join('\n'));
        if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) {
            rawCues.push({ start, end, text });
        }
    }
    return normalizeAndDedupeCues(rawCues);
}

// ==================== 会话管理（仅主进程内存 + TTL 回收） ====================

function cleanupSessionResources(sess) {
    if (!sess) return;
    if (sess.timer) { clearTimeout(sess.timer); sess.timer = null; }
    for (const abortFn of sess.activeAborts || []) {
        try { abortFn(); } catch { }
    }
    if (sess.activeAborts) sess.activeAborts.clear();
}

function touchSession(sess) {
    if (!sess) return;
    sess.expires = Date.now() + SESSION_TTL_MS;
    if (sess.timer) clearTimeout(sess.timer);
    sess.timer = setTimeout(() => {
        if (sessions.get(sess.token) === sess) {
            sessions.delete(sess.token);
            cleanupSessionResources(sess);
        }
    }, SESSION_TTL_MS);
    sess.timer.unref?.();
}

function evictOverflowSessions() {
    while (sessions.size >= MAX_SESSIONS) {
        const oldestKey = sessions.keys().next().value;
        const old = sessions.get(oldestKey);
        sessions.delete(oldestKey);
        cleanupSessionResources(old);
    }
}

function buildPublicSessionPayload(sess) {
    const base = `stream-media://play/${sess.token}`;
    return {
        is_playlist: false,
        token: sess.token,
        mode: sess.selected.mode,
        quality: sess.selected.quality,
        available_qualities: sess.selected.availableQualities,
        frag_duration: Number(sess.selected?.video?.targetDuration) || 0,
        video_url: `${base}/video`,
        audio_url: sess.selected.audio ? `${base}/audio` : '',
        subtitles: (sess.subtitles || []).map(s => ({
            id: s.id,
            lang: s.lang,
            label: s.label,
            auto: s.auto,
            url: `${base}/sub/${encodeURIComponent(s.id)}`,
        })),
        meta: {
            id: sess.summary.id || '',
            title: sess.summary.title || '未知视频',
            url: sess.summary.url || sess.pageUrl,
            webpage_url: sess.summary.webpage_url || sess.pageUrl,
            duration: Number(sess.summary.duration) || 0,
            thumbnail: sess.summary.thumbnail || '',
            uploader: sess.summary.uploader || '',
            platform: sess.summary.platform || 'other',
            audio_tracks: sess.summary.audio_tracks || [],
            chapters: sess.summary.chapters || [],
            is_live: !!sess.summary.is_live,
            anonymous_embed: !!sess.summary.anonymous_embed,
            route_label: sess.proxy ? '代理加速' : (sess.summary.anonymous_embed ? '免登录直解' : '高速直连'),
        },
    };
}

async function resolvePlayerSession(url, options = {}) {
    const resolved = await ytdlp.resolvePlayableInfo(url, {
        maxEntries: options.maxEntries !== undefined ? options.maxEntries : 50,
        singleOnly: !!options.singleOnly,
        forceRefresh: !!options.forceRefresh,
        forceIpv4: !!options.forceIpv4,
        referer: options.referer || '',
        clientFallback: true,
    });

    if (resolved.is_playlist) {
        return resolved;
    }

    let selected;
    let subtitles = [];
    if (resolved.igEmbed && resolved.igEmbed.video_url) {
        assertSafeStreamUrl(resolved.igEmbed.video_url);
        selected = {
            mode: 'single',
            quality: '高清',
            availableQualities: [],
            video: {
                url: resolved.igEmbed.video_url,
                mime: 'video/mp4',
                headers: { Referer: 'https://www.instagram.com/' },
                filesize: 0,
                height: 0,
                fps: 0,
                formatId: 'ig_embed',
            },
            audio: null,
        };
    } else {
        selected = selectStreamFormats(resolved.info, {
            quality: options.quality || 'auto',
            audioFormatId: options.audioFormatId || '',
            audioLang: options.audioLang || 'original',
        });
        assertSafeStreamUrl(selected.video.url);
        if (Array.isArray(selected.video.fragments) && selected.video.fragments.length > 1) {
            assertSafeStreamUrl(selected.video.fragments[selected.video.fragments.length - 1]);
        }
        if (selected.audio) {
            assertSafeStreamUrl(selected.audio.url);
            if (Array.isArray(selected.audio.fragments) && selected.audio.fragments.length > 1) {
                assertSafeStreamUrl(selected.audio.fragments[selected.audio.fragments.length - 1]);
            }
        }
        subtitles = extractPlayableSubtitles(resolved.info);
    }

    const pageUrl = resolved.summary?.webpage_url || resolved.summary?.url || url;
    const proxy = resolved.route?.effectiveProxy || '';
    const cookies = loadMemoryCookiesForUrl(pageUrl, resolved.route);

    evictOverflowSessions();
    const token = crypto.randomBytes(24).toString('hex');
    const sess = {
        token,
        pageUrl,
        summary: resolved.summary,
        rawInfo: resolved.info || null,
        igEmbed: resolved.igEmbed || null,
        route: resolved.route || { isPublic: true, direct: !proxy, effectiveProxy: proxy },
        proxy,
        cookies,
        selected,
        subtitles,
        subtitlesMap: new Map(subtitles.map(s => [s.id, s])),
        subtitleCache: new Map(),
        allowPrivateTargets: false,
        activeAborts: new Set(),
        createdAt: Date.now(),
        expires: Date.now() + SESSION_TTL_MS,
        timer: null,
    };
    sessions.set(token, sess);
    touchSession(sess);

    return buildPublicSessionPayload(sess);
}

/** 秒切清晰度 / 音轨：直接从会话已缓存 formats 重新选流（免重新跑 yt-dlp） */
async function switchSessionVariant(token, options = {}) {
    const sess = sessions.get(String(token || ''));
    if (!sess || sess.expires <= Date.now()) {
        if (options.url) {
            return await resolvePlayerSession(options.url, { ...options, singleOnly: true });
        }
        throw new Error('播放会话已过期，请刷新重新解析');
    }
    if (!sess.rawInfo) {
        return buildPublicSessionPayload(sess);
    }
    const nextSelected = selectStreamFormats(sess.rawInfo, {
        quality: options.quality || 'auto',
        audioFormatId: options.audioFormatId !== undefined ? options.audioFormatId : '',
        audioLang: options.audioLang || 'original',
    });
    assertSafeStreamUrl(nextSelected.video.url, { allowPrivateTargets: sess.allowPrivateTargets });
    if (Array.isArray(nextSelected.video.fragments) && nextSelected.video.fragments.length > 1) {
        assertSafeStreamUrl(nextSelected.video.fragments[nextSelected.video.fragments.length - 1], { allowPrivateTargets: sess.allowPrivateTargets });
    }
    if (nextSelected.audio) {
        assertSafeStreamUrl(nextSelected.audio.url, { allowPrivateTargets: sess.allowPrivateTargets });
        if (Array.isArray(nextSelected.audio.fragments) && nextSelected.audio.fragments.length > 1) {
            assertSafeStreamUrl(nextSelected.audio.fragments[nextSelected.audio.fragments.length - 1], { allowPrivateTargets: sess.allowPrivateTargets });
        }
    }

    // 生成新 Token，强制浏览器媒体元素放弃旧 Range 缓存重新拉取新画质
    const nextToken = crypto.randomBytes(24).toString('hex');
    const nextSess = {
        ...sess,
        token: nextToken,
        selected: nextSelected,
        activeAborts: new Set(),
        timer: null,
    };
    sessions.delete(sess.token);
    cleanupSessionResources(sess);
    sessions.set(nextToken, nextSess);
    touchSession(nextSess);
    return buildPublicSessionPayload(nextSess);
}

function closeSession(token) {
    const key = String(token || '');
    const sess = sessions.get(key);
    if (!sess) return { closed: false };
    sessions.delete(key);
    cleanupSessionResources(sess);
    return { closed: true };
}

function closeAllSessions() {
    for (const sess of sessions.values()) {
        cleanupSessionResources(sess);
    }
    sessions.clear();
}

async function readUpstreamTextBounded(url, { headers = {}, proxy = '', cookies = [], allowPrivateTargets = false, maxBytes = 2 * 1024 * 1024 } = {}) {
    const opened = await openUpstreamFollowRedirects(url, {
        method: 'GET',
        headers,
        proxy,
        cookies,
        allowPrivateTargets,
        signal: null,
    });
    const status = opened.res.statusCode || 0;
    return await new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        let finished = false;
        const done = (text) => {
            if (finished) return;
            finished = true;
            opened.detachSignal();
            try { opened.abort(); } catch { }
            resolve({ status, text });
        };
        opened.res.on('data', chunk => {
            if (finished) return;
            total += chunk.length;
            if (total > maxBytes) {
                done(Buffer.concat(chunks).toString('utf8'));
                return;
            }
            chunks.push(chunk);
        });
        opened.res.once('end', () => done(Buffer.concat(chunks).toString('utf8')));
        opened.res.once('close', () => done(Buffer.concat(chunks).toString('utf8')));
        opened.res.once('error', () => done(''));
    });
}

/**
 * 主进程受保护字幕解析（供前端 IPC 调用，彻底规避 file:// ↔ stream-media:// <track> 跨协议拦截）：
 * - 支持直连遇 YouTube timedtext HTTP 429 时自动探测本机代理救援拉取（不影响视频直连流）
 * - 支持 vtt / json3 / srv3 / #EXTM3U 分片多源兜底
 * - 若自动翻译字幕（tlang=）被 YouTube 429 限流，自动无感降级同语系原版/原声字幕并提示用户
 */
async function resolveSessionSubtitle(token, subId) {
    const sess = sessions.get(String(token || ''));
    if (!sess || sess.expires <= Date.now()) {
        if (sess) { sessions.delete(String(token || '')); cleanupSessionResources(sess); }
        throw new Error('播放会话已过期，请点击「刷新流」后重试');
    }
    touchSession(sess);
    if (!sess.subtitleCache) sess.subtitleCache = new Map();

    const targetId = String(subId || '');
    const sub = sess.subtitlesMap?.get(targetId);
    if (!sub) throw new Error('未找到请求的字幕轨');

    const fetchCuesForSub = async (subEntry) => {
        if (sess.subtitleCache.has(subEntry.id)) {
            return { cues: sess.subtitleCache.get(subEntry.id), lastStatus: 200 };
        }
        const candidates = [
            { ext: subEntry.ext || 'vtt', url: subEntry.url, headers: subEntry.headers || {} },
            ...(subEntry.altEntries || []),
        ];
        let lastStatus = 0;
        let rescueProxyChecked = false;
        let rescueProxy = '';
        // 严格遵守「默认直连不使用 VPN」基线：仅当用户在设置中显式选择 proxy === 'auto' 时才允许自动探测本机代理救援，且绝不向探测端口转发用户登录 Cookie
        const allowAutoRescue = (() => {
            try { return require('./settings').loadDownloadSettings()?.proxy === 'auto'; } catch { return false; }
        })();
        const isYoutubeSubHost = (rawUrl) => {
            try {
                const h = new URL(rawUrl).hostname.toLowerCase();
                return /(^|\.)(youtube\.com|googlevideo\.com)$/i.test(h);
            } catch { return false; }
        };

        const fetchWithRescue = async (u, hdrs) => {
            let r = await readUpstreamTextBounded(u, {
                headers: hdrs,
                proxy: sess.proxy,
                cookies: sess.cookies,
                allowPrivateTargets: sess.allowPrivateTargets,
            }).catch(() => ({ status: 0, text: '' }));
            if (allowAutoRescue && (r.status === 429 || r.status === 0) && !sess.proxy && !sess.allowPrivateTargets && isYoutubeSubHost(u)) {
                if (!rescueProxyChecked) {
                    rescueProxyChecked = true;
                    rescueProxy = (await ytdlp.detectLocalProxy().catch(() => null)) || '';
                }
                if (rescueProxy) {
                    const r2 = await readUpstreamTextBounded(u, {
                        headers: hdrs,
                        proxy: rescueProxy,
                        cookies: [],
                        allowPrivateTargets: false,
                    }).catch(() => ({ status: 0, text: '' }));
                    if (r2.status === 200 && r2.text) r = r2;
                }
            }
            return r;
        };

        for (const cand of candidates) {
            if (!cand?.url) continue;
            const res = await fetchWithRescue(cand.url, cand.headers || {});
            if (res.status) lastStatus = res.status;
            if (res.status !== 200 || !res.text) continue;

            let cues = [];
            if (/^\s*#EXTM3U\b/i.test(res.text)) {
                const segUrls = res.text.split(/\r?\n/).map(l => l.trim()).filter(l => /^https:\/\//i.test(l)).slice(0, 12);
                const mergedTextParts = [];
                for (const su of segUrls) {
                    try { assertSafeStreamUrl(su, { allowPrivateTargets: sess.allowPrivateTargets }); } catch { continue; }
                    const sr = await fetchWithRescue(su, cand.headers || {});
                    if (sr.status === 200 && sr.text && !/^\s*<!DOCTYPE|^\s*<html/i.test(sr.text)) {
                        mergedTextParts.push(sr.text);
                    } else if (sr.status === 429) {
                        lastStatus = 429;
                        break;
                    }
                }
                if (mergedTextParts.length) {
                    cues = parseSubtitleCues(mergedTextParts.join('\n\n'), 'vtt');
                }
            } else {
                cues = parseSubtitleCues(res.text, cand.ext);
            }

            if (cues.length > 0) {
                sess.subtitleCache.set(subEntry.id, cues);
                return { cues, lastStatus: 200 };
            }
        }
        return { cues: [], lastStatus };
    };

    const primary = await fetchCuesForSub(sub);
    if (primary.cues.length > 0) {
        return {
            id: sub.id,
            lang: sub.lang,
            label: sub.label,
            cues: primary.cues,
            fallback_notice: '',
        };
    }

    // 同语系无感降级兜底：例如用户点「简体中文（自动）」（tlang= 机器翻译被 YouTube 429 限流），自动切到同视频自带的「中文（原版）」
    const baseLang = sub.baseLang || String(sub.lang || '').toLowerCase().split('-')[0];
    if (baseLang && Array.isArray(sess.subtitles)) {
        const siblings = sess.subtitles
            .filter(s => s && s.id !== sub.id && (s.baseLang || String(s.lang || '').toLowerCase().split('-')[0]) === baseLang)
            .sort((a, b) => (a.isTranslated ? 1 : 0) - (b.isTranslated ? 1 : 0) || (a.auto ? 1 : 0) - (b.auto ? 1 : 0));
        for (const altSub of siblings) {
            const altRes = await fetchCuesForSub(altSub);
            if (altRes.cues.length > 0) {
                return {
                    id: altSub.id,
                    lang: altSub.lang,
                    label: altSub.label,
                    cues: altRes.cues,
                    fallback_notice: `「${sub.label}」受 YouTube 自动翻译限流，已自动为您切换至「${altSub.label}」`,
                };
            }
        }
    }

    if (primary.lastStatus === 429) {
        throw new Error('YouTube 自动翻译字幕当前被临时限流（HTTP 429）：建议优先选择视频自带的「原版 / 原声」字幕，或开启/更换代理节点后重试');
    }
    throw new Error('该字幕轨暂无可用字幕内容');
}

/** 仅供离线单元测试创建内存会话（永不通过 IPC 暴露） */
function createSessionForTest({ mode = '', video, audio = null, subtitles = [], proxy = '', cookies = [], allowPrivateTargets = false } = {}) {
    evictOverflowSessions();
    const token = crypto.randomBytes(24).toString('hex');
    const sess = {
        token,
        pageUrl: 'https://www.youtube.com/watch?v=test0000000',
        summary: { id: 'test', title: 'Test', url: 'https://www.youtube.com/watch?v=test0000000', platform: 'youtube' },
        rawInfo: null,
        igEmbed: null,
        route: { isPublic: !cookies.length, direct: !proxy, effectiveProxy: proxy },
        proxy,
        cookies,
        selected: {
            mode: mode || (audio ? 'dual' : 'single'),
            quality: '1080p',
            availableQualities: ['1080p'],
            video,
            audio,
        },
        subtitles,
        subtitlesMap: new Map(subtitles.map(s => [s.id, s])),
        subtitleCache: new Map(),
        allowPrivateTargets: !!allowPrivateTargets,
        activeAborts: new Set(),
        createdAt: Date.now(),
        expires: Date.now() + SESSION_TTL_MS,
        timer: null,
    };
    sessions.set(token, sess);
    touchSession(sess);
    return token;
}

// ==================== 上游流代理请求（直连 / HTTP 代理 / SOCKS5 代理 + 分块 Range） ====================

function inferIpFamily(urlObj) {
    try {
        const ip = urlObj.searchParams.get('ip') || '';
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return 4;
        if (ip.includes(':')) return 6;
    } catch { }
    return 0;
}

function computeUpstreamRange(clientRange) {
    const raw = stripCrlf(clientRange || '');
    if (!raw) return { header: '', invalid: false, start: 0, end: null, isSuffix: false, hasRange: false };
    const m = /^bytes=(\d*)-(\d*)$/i.exec(raw);
    if (!m || (m[1] === '' && m[2] === '')) {
        return { header: '', invalid: true, start: 0, end: null, isSuffix: false, hasRange: true };
    }
    if (m[1] === '' && m[2] !== '') {
        return { header: raw, invalid: false, start: 0, end: null, isSuffix: true, hasRange: true };
    }
    const start = parseInt(m[1], 10);
    const end = m[2] !== '' ? parseInt(m[2], 10) : null;
    if (!Number.isFinite(start) || start < 0 || (end !== null && (!Number.isFinite(end) || end < start))) {
        return { header: '', invalid: true, start: 0, end: null, isSuffix: false, hasRange: true };
    }
    return { header: raw, invalid: false, start, end, isSuffix: false, hasRange: true };
}

function getStitchedChunkSize(track, urlObj, kind) {
    if (Number(track?.forceChunkSize) > 0) return Math.round(Number(track.forceChunkSize));
    if (/(^|\.)googlevideo\.com$/i.test(urlObj.hostname)) {
        return kind === 'audio' ? YT_AUDIO_CHUNK_BYTES : YT_VIDEO_CHUNK_BYTES;
    }
    return 0;
}

function openUpstreamOnce(targetUrlObj, { method = 'GET', headers = {}, proxy = '', allowPrivateTargets = false, timeoutMs = 25000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error('请求已取消'));
        const isHttps = targetUrlObj.protocol === 'https:';
        const targetPort = parseInt(targetUrlObj.port, 10) || (isHttps ? 443 : 80);
        const pathPart = `${targetUrlObj.pathname || '/'}${targetUrlObj.search || ''}`;

        let settled = false;
        let activeReq = null;
        let activeSock = null;
        const destroyAll = () => {
            try { activeReq?.destroy(); } catch { }
            try { activeSock?.destroy(); } catch { }
        };
        const onAbort = () => {
            destroyAll();
            if (!settled) { settled = true; reject(new Error('请求已取消')); }
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        const finishOk = (res) => {
            if (settled) { try { res.destroy(); } catch { } return; }
            settled = true;
            resolve({ res, abort: destroyAll, detachSignal: () => signal?.removeEventListener('abort', onAbort) });
        };
        const finishErr = (err) => {
            signal?.removeEventListener('abort', onAbort);
            destroyAll();
            if (settled) return;
            settled = true;
            reject(err);
        };

        // 1) 直连模式（默认）
        if (!proxy) {
            const mod = isHttps ? https : http;
            const family = inferIpFamily(targetUrlObj);
            const opts = {
                hostname: targetUrlObj.hostname,
                port: targetPort,
                path: pathPart,
                method,
                headers,
                timeout: timeoutMs,
                ...(allowPrivateTargets ? {} : { lookup: instagramEmbed.safeDnsLookup }),
                ...(family ? { family } : {}),
                ...(isHttps ? { servername: targetUrlObj.hostname, rejectUnauthorized: true } : {}),
            };
            const req = mod.request(opts, finishOk);
            activeReq = req;
            req.on('timeout', () => finishErr(new Error('媒体流连接超时')));
            req.on('error', finishErr);
            req.end();
            return;
        }

        // 2) SOCKS5 / SOCKS5h 代理直通隧道（复用 socksHttpBridge.openSocks5Tunnel + 强制 TLS 校验）
        if (/^socks5h?:\/\//i.test(proxy)) {
            const socksCfg = socksHttpBridge.parseSocks5Url(proxy);
            if (!socksCfg) return finishErr(new Error('无效的 SOCKS5 代理地址'));
            socksHttpBridge.openSocks5Tunnel(socksCfg, targetUrlObj.hostname, targetPort).then(({ socket }) => {
                activeSock = socket;
                if (signal?.aborted) return finishErr(new Error('请求已取消'));
                const conn = isHttps
                    ? tls.connect({ socket, servername: targetUrlObj.hostname, rejectUnauthorized: true })
                    : socket;
                activeSock = conn;
                conn.on('error', finishErr);
                const mod = isHttps ? https : http;
                const req = mod.request({
                    hostname: targetUrlObj.hostname,
                    port: targetPort,
                    path: pathPart,
                    method,
                    headers,
                    createConnection: () => conn,
                    timeout: timeoutMs,
                }, finishOk);
                activeReq = req;
                req.on('timeout', () => finishErr(new Error('通过 SOCKS5 拉流超时')));
                req.on('error', finishErr);
                req.end();
            }).catch(finishErr);
            return;
        }

        // 3) HTTP / HTTPS 代理（HTTPS 目标走 CONNECT 隧道 + 显式 TLS 校验）
        let pUrl;
        try { pUrl = new URL(proxy); } catch { return finishErr(new Error('无效的代理地址')); }
        const proxyIsHttps = pUrl.protocol === 'https:';
        const pPort = parseInt(pUrl.port, 10) || (proxyIsHttps ? 443 : 80);
        const proxyMod = proxyIsHttps ? https : http;
        const proxyAuth = (pUrl.username || pUrl.password)
            ? `Basic ${Buffer.from(`${decodeURIComponent(pUrl.username)}:${decodeURIComponent(pUrl.password)}`).toString('base64')}`
            : '';

        if (!isHttps) {
            const req = proxyMod.request({
                host: pUrl.hostname,
                port: pPort,
                method,
                path: targetUrlObj.href,
                headers: {
                    ...headers,
                    Host: targetUrlObj.host,
                    ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
                },
                timeout: timeoutMs,
                ...(proxyIsHttps ? { servername: pUrl.hostname, rejectUnauthorized: true } : {}),
            }, finishOk);
            activeReq = req;
            req.on('timeout', () => finishErr(new Error('代理拉流超时')));
            req.on('error', finishErr);
            req.end();
            return;
        }

        const connectReq = proxyMod.request({
            host: pUrl.hostname,
            port: pPort,
            method: 'CONNECT',
            path: `${targetUrlObj.hostname}:${targetPort}`,
            headers: {
                Host: `${targetUrlObj.hostname}:${targetPort}`,
                ...(proxyAuth ? { 'Proxy-Authorization': proxyAuth } : {}),
            },
            timeout: timeoutMs,
            ...(proxyIsHttps ? { servername: pUrl.hostname, rejectUnauthorized: true } : {}),
        });
        activeReq = connectReq;
        connectReq.on('timeout', () => finishErr(new Error('代理隧道超时')));
        connectReq.on('error', finishErr);
        connectReq.on('connect', (cRes, socket) => {
            activeSock = socket;
            if (cRes.statusCode !== 200) {
                return finishErr(new Error(`代理隧道建立失败 (${cRes.statusCode})`));
            }
            if (signal?.aborted) return finishErr(new Error('请求已取消'));
            const tlsSock = tls.connect({ socket, servername: targetUrlObj.hostname, rejectUnauthorized: true });
            activeSock = tlsSock;
            tlsSock.on('error', finishErr);
            const req = https.request({
                hostname: targetUrlObj.hostname,
                port: targetPort,
                path: pathPart,
                method,
                headers,
                createConnection: () => tlsSock,
                timeout: timeoutMs,
            }, finishOk);
            activeReq = req;
            req.on('timeout', () => finishErr(new Error('HTTPS 拉流超时')));
            req.on('error', finishErr);
            req.end();
        });
        connectReq.end();
    });
}

async function openUpstreamFollowRedirects(initialUrl, { method, headers, proxy, cookies, allowPrivateTargets, signal }) {
    let currentUrl = assertSafeStreamUrl(initialUrl, { allowPrivateTargets });
    const originRoot = getRootDomain(currentUrl.hostname);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const reqHeaders = {
            'User-Agent': DEFAULT_UA,
            'Accept': '*/*',
            'Accept-Encoding': 'identity',
            ...headers,
        };
        if (cookies && cookies.length && getRootDomain(currentUrl.hostname) === originRoot) {
            const ck = buildCookieHeaderForUrl(cookies, currentUrl);
            if (ck) reqHeaders.Cookie = ck;
        }
        let opened;
        try {
            opened = await openUpstreamOnce(currentUrl, { method, headers: reqHeaders, proxy, allowPrivateTargets, signal });
        } catch (err) {
            const msg = String(err?.message || '');
            if (signal?.aborted || /请求已取消|安全策略/.test(msg)) throw err;
            await new Promise(r => setTimeout(r, 250));
            if (signal?.aborted) throw new Error('请求已取消');
            opened = await openUpstreamOnce(currentUrl, { method, headers: reqHeaders, proxy, allowPrivateTargets, signal });
        }
        const status = opened.res.statusCode || 0;
        const loc = opened.res.headers?.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc) {
            opened.detachSignal();
            opened.abort();
            const nextHref = new URL(loc, currentUrl).href;
            currentUrl = assertSafeStreamUrl(nextHref, { allowPrivateTargets });
            continue;
        }
        return { ...opened, finalUrlObj: currentUrl };
    }
    throw new Error('媒体流重定向次数过多');
}

function nodeStreamToWebResponse(opened, sess, fallbackMime, isHead = false, { forceAudioMime = false } = {}) {
    const { res, abort, detachSignal } = opened;
    const status = res.statusCode || 200;
    let rawCt = stripCrlf(res.headers['content-type'] || '');
    if (forceAudioMime && (!rawCt || /^(video\/|application\/octet-stream)/i.test(rawCt)) && fallbackMime) {
        rawCt = fallbackMime;
    }
    const outHeaders = {
        'Content-Type': rawCt || fallbackMime || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    };
    if (res.headers['content-length'] !== undefined) {
        outHeaders['Content-Length'] = stripCrlf(res.headers['content-length']);
    }
    if (res.headers['content-range']) {
        outHeaders['Content-Range'] = stripCrlf(res.headers['content-range']);
    }

    if (isHead || status === 204 || status === 304) {
        detachSignal();
        abort();
        return new Response(null, { status, headers: outHeaders });
    }

    const cleanup = () => {
        detachSignal();
        sess.activeAborts.delete(abort);
    };
    sess.activeAborts.add(abort);

    const stream = new ReadableStream({
        start(controller) {
            let done = false;
            const close = () => {
                if (done) return;
                done = true;
                cleanup();
                try { controller.close(); } catch { }
            };
            const fail = (err) => {
                if (done) return;
                done = true;
                cleanup();
                abort();
                try { controller.error(err); } catch { }
            };
            res.on('data', chunk => {
                if (done) return;
                try {
                    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                    if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                        res.pause();
                    }
                } catch {
                    done = true;
                    cleanup();
                    abort();
                }
            });
            res.once('end', close);
            res.once('close', close);
            res.once('error', fail);
        },
        pull() {
            try { res.resume(); } catch { }
        },
        cancel() {
            cleanup();
            abort();
        },
    });

    return new Response(stream, { status, headers: outHeaders });
}

/**
 * 透明分块拼接流（专治 YouTube googlevideo.com 开放式 Range 限速）：
 * - 对浏览器返回完整、未截断的 Content-Range（bytes start-(total-1)/total）与 Content-Length，确保任意秒拖绝不回退 0:00
 * - 对上游自动拆成 8MB（视频）/ 2MB（音频）定长分块无缝拼接，速率提升 10~90 倍，暂停时背压停拉零浪费
 */
async function streamStitchedChunks(sess, track, rangePlan, chunkSize, { forceAudioMime = false, signal = null } = {}) {
    const reqStart = rangePlan.start;
    const reqEnd = rangePlan.end;
    let firstEnd = reqEnd !== null ? Math.min(reqEnd, reqStart + chunkSize - 1) : (reqStart + chunkSize - 1);
    if (track?.filesize > 0 && reqStart < track.filesize) {
        firstEnd = Math.min(firstEnd, track.filesize - 1);
    }

    const firstHeaders = { ...(track.headers || {}), Range: `bytes=${reqStart}-${firstEnd}` };
    let firstOpened = await openUpstreamFollowRedirects(track.url, {
        method: 'GET',
        headers: firstHeaders,
        proxy: sess.proxy,
        cookies: sess.cookies,
        allowPrivateTargets: sess.allowPrivateTargets,
        signal,
    });

    const firstStatus = firstOpened.res.statusCode || 200;
    if (firstStatus === 416 && rangePlan.hasRange) {
        firstOpened.detachSignal();
        firstOpened.abort();
        const fallbackOpened = await openUpstreamFollowRedirects(track.url, {
            method: 'GET',
            headers: { ...(track.headers || {}), Range: rangePlan.header },
            proxy: sess.proxy,
            cookies: sess.cookies,
            allowPrivateTargets: sess.allowPrivateTargets,
            signal,
        });
        return nodeStreamToWebResponse(fallbackOpened, sess, track.mime, false, { forceAudioMime });
    }

    const crRaw = stripCrlf(firstOpened.res.headers['content-range'] || '');
    const crMatch = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec(crRaw);
    if (firstStatus !== 206 || !crMatch) {
        return nodeStreamToWebResponse(firstOpened, sess, track.mime, false, { forceAudioMime });
    }

    const c1Start = parseInt(crMatch[1], 10);
    const totalSize = parseInt(crMatch[3], 10);
    const finalEnd = reqEnd !== null ? Math.min(reqEnd, totalSize - 1) : (totalSize - 1);
    const totalOutBytes = Math.max(0, finalEnd - c1Start + 1);

    let rawCt = stripCrlf(firstOpened.res.headers['content-type'] || '');
    if (forceAudioMime && (!rawCt || /^(video\/|application\/octet-stream)/i.test(rawCt)) && track.mime) {
        rawCt = track.mime;
    }
    const outStatus = rangePlan.hasRange ? 206 : 200;
    const outHeaders = {
        'Content-Type': rawCt || track.mime || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': String(totalOutBytes),
    };
    if (rangePlan.hasRange) {
        outHeaders['Content-Range'] = `bytes ${c1Start}-${finalEnd}/${totalSize}`;
    }

    let cancelled = false;
    let closed = false;
    let cursor = c1Start;
    let activeOpened = null;
    let fetchingNext = false;
    let waitingForPull = false;
    let streamController = null;

    const abortActive = () => {
        cancelled = true;
        if (activeOpened) {
            const o = activeOpened;
            activeOpened = null;
            o.detachSignal();
            o.abort();
        }
        sess.activeAborts.delete(abortActive);
    };
    sess.activeAborts.add(abortActive);
    const onReqAbort = () => abortActive();
    signal?.addEventListener('abort', onReqAbort, { once: true });

    const closeStream = () => {
        if (closed) return;
        closed = true;
        signal?.removeEventListener('abort', onReqAbort);
        sess.activeAborts.delete(abortActive);
        try { streamController?.close(); } catch { }
    };

    const failStream = (err) => {
        if (closed) return;
        closed = true;
        cancelled = true;
        if (activeOpened) {
            const o = activeOpened;
            activeOpened = null;
            o.detachSignal();
            o.abort();
        }
        signal?.removeEventListener('abort', onReqAbort);
        sess.activeAborts.delete(abortActive);
        try { streamController?.error(err); } catch { }
    };

    const fetchNextChunk = async (attempt = 0) => {
        if (cancelled || closed || fetchingNext || cursor > finalEnd) return;
        fetchingNext = true;
        const nextStart = cursor;
        const nextEnd = Math.min(finalEnd, nextStart + chunkSize - 1);
        try {
            const nextOpened = await openUpstreamFollowRedirects(track.url, {
                method: 'GET',
                headers: { ...(track.headers || {}), Range: `bytes=${nextStart}-${nextEnd}` },
                proxy: sess.proxy,
                cookies: sess.cookies,
                allowPrivateTargets: sess.allowPrivateTargets,
                signal,
            });
            fetchingNext = false;
            if (cancelled || closed) {
                nextOpened.detachSignal();
                nextOpened.abort();
                return;
            }
            const st = nextOpened.res.statusCode || 0;
            if (st !== 206 && st !== 200) {
                nextOpened.detachSignal();
                nextOpened.abort();
                throw new Error(`续块拉流失败 (HTTP ${st})`);
            }
            attachUpstream(nextOpened);
        } catch (err) {
            fetchingNext = false;
            if (cancelled || closed) return;
            if (attempt < 1) {
                setTimeout(() => { if (!cancelled && !closed) fetchNextChunk(attempt + 1); }, 250).unref?.();
                return;
            }
            failStream(err);
        }
    };

    const attachUpstream = (opened) => {
        if (cancelled || closed) {
            opened.detachSignal();
            opened.abort();
            return;
        }
        activeOpened = opened;
        const res = opened.res;
        let ended = false;

        const onChunkDone = () => {
            if (ended) return;
            ended = true;
            opened.detachSignal();
            if (activeOpened === opened) activeOpened = null;
            if (cancelled || closed) return;
            if (cursor > finalEnd) {
                closeStream();
                return;
            }
            // 背压联动：浏览器缓冲区未满立即无缝接下一块；已满（例如用户暂停）则等 pull() 再拉
            if (streamController && (streamController.desiredSize === null || streamController.desiredSize > 0)) {
                fetchNextChunk(0);
            } else {
                waitingForPull = true;
            }
        };

        res.on('data', chunk => {
            if (cancelled || closed) return;
            const remaining = finalEnd - cursor + 1;
            if (remaining <= 0) {
                try { res.destroy(); } catch { }
                onChunkDone();
                return;
            }
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
            try {
                streamController.enqueue(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
                cursor += slice.length;
                if (cursor > finalEnd) {
                    try { res.destroy(); } catch { }
                    onChunkDone();
                    return;
                }
                if (streamController.desiredSize !== null && streamController.desiredSize <= 0) {
                    res.pause();
                }
            } catch {
                abortActive();
            }
        });
        res.once('end', onChunkDone);
        res.once('close', () => {
            if (!ended && !cancelled && !closed) {
                // 若上游提前断流，记录已收字节并继续从 cursor 续拉下一块
                onChunkDone();
            }
        });
        res.once('error', (err) => {
            if (cancelled || closed || ended) return;
            opened.detachSignal();
            if (activeOpened === opened) activeOpened = null;
            failStream(err);
        });
    };

    const webStream = new ReadableStream({
        start(controller) {
            streamController = controller;
            attachUpstream(firstOpened);
        },
        pull() {
            if (cancelled || closed) return;
            if (activeOpened?.res) {
                try { activeOpened.res.resume(); } catch { }
            } else if (waitingForPull && !fetchingNext && cursor <= finalEnd) {
                waitingForPull = false;
                fetchNextChunk(0);
            }
        },
        cancel() {
            abortActive();
        },
    });

    return new Response(webStream, { status: outStatus, headers: outHeaders });
}

/**
 * 纯内存 fMP4 分片拼接与解码时间戳归零（专供 YouTube post_live 刚下播回放 http_dash_segments 流使用）：
 * - 首块保留 ftyp + moov 并清零单分片时长字段（等同 FFmpeg empty_moov 无限流，防止浏览器在 5 秒处误判播完）
 * - 后续分片剥离重复 ftyp/moov/emsg，将 moof -> traf -> tfdt 时间戳相对首块归零并重写连续 mfhd 序号
 */
function patchMoovDurationIndeterminate(buf, moovOff, moovEnd) {
    let off = moovOff + 8;
    while (off + 8 <= moovEnd) {
        const sz = buf.readUInt32BE(off);
        if (sz < 8 || off + sz > moovEnd) break;
        const tp = buf.subarray(off + 4, off + 8).toString('ascii');
        if (tp === 'mvhd') {
            const ver = buf[off + 8];
            if (ver === 0 && sz >= 28) buf.writeUInt32BE(0, off + 24);
            else if (ver === 1 && sz >= 40) buf.writeBigUInt64BE(0n, off + 32);
        } else if (tp === 'mvex') {
            let mOff = off + 8;
            const mEnd = off + sz;
            while (mOff + 8 <= mEnd) {
                const mSz = buf.readUInt32BE(mOff);
                if (mSz < 8 || mOff + mSz > mEnd) break;
                const mTp = buf.subarray(mOff + 4, mOff + 8).toString('ascii');
                if (mTp === 'mehd') buf.write('free', mOff + 4, 4, 'ascii');
                mOff += mSz;
            }
        } else if (tp === 'trak') {
            let tOff = off + 8;
            const tEnd = off + sz;
            while (tOff + 8 <= tEnd) {
                const tSz = buf.readUInt32BE(tOff);
                if (tSz < 8 || tOff + tSz > tEnd) break;
                const tTp = buf.subarray(tOff + 4, tOff + 8).toString('ascii');
                if (tTp === 'tkhd') {
                    const ver = buf[tOff + 8];
                    if (ver === 0 && tSz >= 32) buf.writeUInt32BE(0, tOff + 28);
                    else if (ver === 1 && tSz >= 44) buf.writeBigUInt64BE(0n, tOff + 36);
                } else if (tTp === 'mdia') {
                    let dOff = tOff + 8;
                    const dEnd = tOff + tSz;
                    while (dOff + 8 <= dEnd) {
                        const dSz = buf.readUInt32BE(dOff);
                        if (dSz < 8 || dOff + dSz > dEnd) break;
                        const dTp = buf.subarray(dOff + 4, dOff + 8).toString('ascii');
                        if (dTp === 'mdhd') {
                            const ver = buf[dOff + 8];
                            if (ver === 0 && dSz >= 28) buf.writeUInt32BE(0, dOff + 24);
                            else if (ver === 1 && dSz >= 40) buf.writeBigUInt64BE(0n, dOff + 32);
                        }
                        dOff += dSz;
                    }
                }
                tOff += tSz;
            }
        }
        off += sz;
    }
}

function transformDashFmp4Fragment(rawBuf, state) {
    const buf = Buffer.from(rawBuf);
    const outParts = [];
    let off = 0;
    while (off + 8 <= buf.length) {
        let size = buf.readUInt32BE(off);
        let hdr = 8;
        if (size === 1) {
            if (off + 16 > buf.length) break;
            size = Number(buf.readBigUInt64BE(off + 8));
            hdr = 16;
        } else if (size === 0) {
            size = buf.length - off;
        }
        if (size < hdr || off + size > buf.length) break;
        const type = buf.subarray(off + 4, off + 8).toString('ascii');

        if (type === 'ftyp') {
            if (!state.initSent) outParts.push(buf.subarray(off, off + size));
        } else if (type === 'moov') {
            if (!state.initSent) {
                if (hdr === 8) patchMoovDurationIndeterminate(buf, off, off + size);
                outParts.push(buf.subarray(off, off + size));
            }
        } else if (type === 'emsg' || type === 'sidx' || type === 'styp') {
            // 剥离分片事件/索引附加盒，确保连续 fMP4 流干净无缝
        } else if (type === 'moof') {
            let cOff = off + hdr;
            const moofEnd = off + size;
            while (cOff + 8 <= moofEnd) {
                const cSize = buf.readUInt32BE(cOff);
                if (cSize < 8 || cOff + cSize > moofEnd) break;
                const cType = buf.subarray(cOff + 4, cOff + 8).toString('ascii');
                if (cType === 'mfhd' && cSize >= 16) {
                    state.seq = (state.seq || 0) + 1;
                    buf.writeUInt32BE(state.seq, cOff + 12);
                } else if (cType === 'traf') {
                    let tOff = cOff + 8;
                    const trafEnd = cOff + cSize;
                    while (tOff + 8 <= trafEnd) {
                        const tSize = buf.readUInt32BE(tOff);
                        if (tSize < 8 || tOff + tSize > trafEnd) break;
                        const tType = buf.subarray(tOff + 4, tOff + 8).toString('ascii');
                        if (tType === 'tfdt' && tSize >= 16) {
                            const ver = buf[tOff + 8];
                            if (ver === 1 && tSize >= 20) {
                                const cur = buf.readBigUInt64BE(tOff + 12);
                                if (state.baseTfdt === null) state.baseTfdt = cur;
                                buf.writeBigUInt64BE(cur >= state.baseTfdt ? (cur - state.baseTfdt) : 0n, tOff + 12);
                            } else if (ver === 0) {
                                const cur = BigInt(buf.readUInt32BE(tOff + 12));
                                if (state.baseTfdt === null) state.baseTfdt = cur;
                                buf.writeUInt32BE((cur >= state.baseTfdt ? Number(cur - state.baseTfdt) : 0) >>> 0, tOff + 12);
                            }
                        }
                        tOff += tSize;
                    }
                }
                cOff += cSize;
            }
            outParts.push(buf.subarray(off, off + size));
        } else {
            outParts.push(buf.subarray(off, off + size));
        }
        off += size;
    }
    state.initSent = true;
    return Buffer.concat(outParts);
}

async function fetchFragmentBuffer(fragUrl, sess, headers, signal) {
    assertSafeStreamUrl(fragUrl, { allowPrivateTargets: sess.allowPrivateTargets });
    const opened = await openUpstreamFollowRedirects(fragUrl, {
        method: 'GET',
        headers,
        proxy: sess.proxy,
        cookies: sess.cookies,
        allowPrivateTargets: sess.allowPrivateTargets,
        signal,
    });
    const status = opened.res.statusCode || 0;
    if (status < 200 || status >= 300) {
        opened.detachSignal();
        opened.abort();
        throw new Error(`分片拉流失败 (HTTP ${status})`);
    }
    return await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let done = false;
        const finish = (err, buf) => {
            if (done) return;
            done = true;
            opened.detachSignal();
            if (err) {
                try { opened.abort(); } catch { }
                reject(err);
            } else {
                resolve(buf);
            }
        };
        opened.res.on('data', c => {
            if (done) return;
            total += c.length;
            if (total > 24 * 1024 * 1024) {
                finish(new Error('单个媒体分片超过安全体积上限'));
                return;
            }
            chunks.push(c);
        });
        opened.res.once('end', () => finish(null, Buffer.concat(chunks)));
        opened.res.once('close', () => finish(null, Buffer.concat(chunks)));
        opened.res.once('error', err => finish(err));
    });
}

async function streamDashSegments(sess, track, request, startSec = 0, { forceAudioMime = false } = {}) {
    const frags = Array.isArray(track.fragments) ? track.fragments : [];
    if (!frags.length) return new Response('No Fragments', { status: 404 });
    const fragDur = Number(track.targetDuration) > 0 ? Number(track.targetDuration) : 5;
    const startIdx = Math.max(0, Math.min(frags.length - 1, Math.floor((Number(startSec) || 0) / fragDur)));

    const abortCtrl = new AbortController();
    const stop = () => {
        try { abortCtrl.abort(); } catch { }
        sess.activeAborts.delete(stop);
    };
    sess.activeAborts.add(stop);
    request.signal?.addEventListener('abort', stop, { once: true });
    const detach = () => {
        request.signal?.removeEventListener('abort', stop);
        sess.activeAborts.delete(stop);
    };

    const fmp4State = { initSent: false, baseTfdt: null, seq: 0 };
    let cursorIdx = startIdx;
    let pumping = false;
    let closed = false;
    let prefetchIdx = -1;
    let prefetchPromise = null;

    const loadFrag = (idx) => fetchFragmentBuffer(frags[idx], sess, track.headers || {}, abortCtrl.signal);

    const body = new ReadableStream({
        async pull(controller) {
            if (pumping || closed || abortCtrl.signal.aborted) return;
            pumping = true;
            try {
                while (!closed && !abortCtrl.signal.aborted && cursorIdx < frags.length) {
                    const idx = cursorIdx;
                    const rawPromise = (prefetchIdx === idx && prefetchPromise) ? prefetchPromise : loadFrag(idx);
                    prefetchIdx = -1;
                    prefetchPromise = null;

                    if (idx + 1 < frags.length) {
                        prefetchIdx = idx + 1;
                        prefetchPromise = loadFrag(idx + 1);
                        prefetchPromise.catch(() => { }); // 交由下一轮 await 处理，防止未捕获警告
                    }

                    const rawBuf = await rawPromise;
                    if (closed || abortCtrl.signal.aborted) break;
                    cursorIdx++;
                    if (rawBuf && rawBuf.length > 0) {
                        const outBuf = transformDashFmp4Fragment(rawBuf, fmp4State);
                        if (outBuf.length > 0) {
                            controller.enqueue(new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength));
                        }
                    }
                    if (cursorIdx >= frags.length) {
                        closed = true;
                        detach();
                        try { controller.close(); } catch { }
                        break;
                    }
                    if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                        break;
                    }
                }
            } catch (err) {
                if (!closed && !abortCtrl.signal.aborted) {
                    closed = true;
                    detach();
                    try { controller.error(err); } catch { }
                }
            } finally {
                pumping = false;
            }
        },
        cancel() {
            closed = true;
            detach();
            stop();
        },
    });

    return new Response(body, {
        status: 200,
        headers: {
            'Content-Type': forceAudioMime ? 'audio/mp4' : (track.mime || 'video/mp4'),
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

async function assertSafeHlsPlaylist(m3uUrlObj, sess, headers, depth = 0) {
    if (depth > 1) return { allSameRoot: false, finalUrlObj: m3uUrlObj };
    const originRoot = (() => { try { return getRootDomain(new URL(sess.pageUrl).hostname); } catch { return ''; } })();
    const opened = await openUpstreamFollowRedirects(m3uUrlObj.href, {
        method: 'GET',
        headers,
        proxy: sess.proxy,
        cookies: sess.cookies,
        allowPrivateTargets: sess.allowPrivateTargets,
        signal: null,
    });
    const resolvedFinalObj = opened.finalUrlObj || m3uUrlObj;
    const finalUrlStr = resolvedFinalObj.href;
    const status = opened.res.statusCode || 0;
    const text = await new Promise((resolve) => {
        const chunks = [];
        let total = 0;
        let done = false;
        const finish = (val) => {
            if (done) return;
            done = true;
            opened.detachSignal();
            try { opened.abort(); } catch { }
            resolve(val);
        };
        opened.res.on('data', chunk => {
            if (done) return;
            total += chunk.length;
            // YouTube 长时间 DVR 直播 .m3u8 列表可达 4~8 MB，放宽上限至 12 MB
            if (total > 12 * 1024 * 1024) {
                finish('');
                return;
            }
            chunks.push(chunk);
        });
        opened.res.once('end', () => finish(Buffer.concat(chunks).toString('utf8')));
        opened.res.once('close', () => finish(Buffer.concat(chunks).toString('utf8')));
        opened.res.once('error', () => finish(''));
    });
    if (status !== 200 || !/^\s*#EXTM3U\b/i.test(text)) {
        throw new Error('安全策略：无效或不可达的 HLS M3U8 播放列表');
    }
    const baseHref = finalUrlStr;
    let allSameRoot = !!(originRoot && getRootDomain(resolvedFinalObj.hostname) === originRoot);
    const childPlaylists = [];
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const uriRefs = [];
        if (!line.startsWith('#')) {
            uriRefs.push(line);
        } else {
            const attrRe = /\bURI="([^"]+)"/gi;
            let m;
            while ((m = attrRe.exec(line)) !== null) uriRefs.push(m[1]);
        }
        for (const ref of uriRefs) {
            if (/^(?:data|file|concat|subfile|pipe):/i.test(ref)) {
                throw new Error('安全策略：拒绝 HLS 内联或本地协议引用');
            }
            const resolved = new URL(ref, baseHref);
            assertSafeStreamUrl(resolved.href, { allowPrivateTargets: sess.allowPrivateTargets });
            if (!originRoot || getRootDomain(resolved.hostname) !== originRoot) allSameRoot = false;
            if (!line.startsWith('#') && /\.m3u8(?:$|\?)/i.test(resolved.pathname + resolved.search) && childPlaylists.length < 2) {
                childPlaylists.push(resolved);
            }
        }
    }
    for (const child of childPlaylists) {
        const sub = await assertSafeHlsPlaylist(child, sess, headers, depth + 1);
        if (!sub.allSameRoot) allSameRoot = false;
    }
    return { allSameRoot, finalUrlObj: resolvedFinalObj };
}

async function streamHlsViaFfmpeg(sess, track, request, startSec = 0) {
    const ffmpegPath = require('./ffmpeg').resolveCommand('ffmpeg');
    const urlObj = assertSafeStreamUrl(track.url, { allowPrivateTargets: sess.allowPrivateTargets });
    const audioUrlObj = track.hlsAudioUrl ? assertSafeStreamUrl(track.hlsAudioUrl, { allowPrivateTargets: sess.allowPrivateTargets }) : null;
    // 启动 FFmpeg 前先在主进程完成 M3U8 重定向与全部分片/密钥 URI 的深度 SSRF 校验
    const { allSameRoot: vSameRoot } = await assertSafeHlsPlaylist(urlObj, sess, track.headers || {});
    let allSameRoot = vSameRoot;
    if (audioUrlObj) {
        const { allSameRoot: aSameRoot } = await assertSafeHlsPlaylist(audioUrlObj, sess, track.headers || {});
        if (!aSameRoot) allSameRoot = false;
    }
    let bridge = null;
    let httpProxy = '';
    if (sess.proxy) {
        if (/^https?:\/\//i.test(sess.proxy)) {
            httpProxy = sess.proxy;
        } else if (/^socks5h?:\/\//i.test(sess.proxy)) {
            bridge = await socksHttpBridge.createSocksHttpBridge(sess.proxy, { requireAuth: true });
            httpProxy = bridge.httpProxyUrl.replace('http://', `http://vk:${bridge.authToken}@`);
        }
    }

    const hdrLines = [];
    const mergedHdrs = { 'User-Agent': DEFAULT_UA, ...(track.headers || {}) };
    const ck = allSameRoot ? buildCookieHeaderForUrl(sess.cookies, urlObj) : '';
    if (ck) mergedHdrs.Cookie = ck;
    for (const [k, v] of Object.entries(mergedHdrs)) {
        hdrLines.push(`${stripCrlf(k)}: ${stripCrlf(v)}\r\n`);
    }

    const isLive = !!sess.summary?.is_live;
    const buildInputFlags = () => {
        const flags = [];
        if (hdrLines.length) flags.push('-headers', hdrLines.join(''));
        if (httpProxy) flags.push('-http_proxy', httpProxy);
        if (isLive && !(Number.isFinite(startSec) && startSec > 0.1)) {
            flags.push('-live_start_index', '-3');
        } else if (Number.isFinite(startSec) && startSec > 0.1) {
            flags.push('-ss', startSec.toFixed(2));
        }
        return flags;
    };

    const args = [
        '-nostdin', '-loglevel', 'error',
        '-protocol_whitelist', 'http,https,tls,tcp,crypto',
        ...buildInputFlags(),
        '-i', urlObj.href,
    ];
    if (audioUrlObj) {
        args.push(...buildInputFlags(), '-i', audioUrlObj.href, '-map', '0:v:0', '-map', '1:a:0');
    }
    args.push(
        '-c', 'copy',
        '-bsf:a', 'aac_adtstoasc',
        '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
        '-f', 'mp4',
        'pipe:1'
    );

    const proc = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const stop = () => {
        try { proc.kill('SIGKILL'); } catch { }
        if (bridge) { const b = bridge; bridge = null; b.close().catch(() => { }); }
    };
    sess.activeAborts.add(stop);
    request.signal?.addEventListener('abort', stop, { once: true });
    const detach = () => {
        request.signal?.removeEventListener('abort', stop);
        sess.activeAborts.delete(stop);
    };

    const body = new ReadableStream({
        start(controller) {
            let closed = false;
            const end = () => {
                if (closed) return;
                closed = true;
                detach();
                if (bridge) { const b = bridge; bridge = null; b.close().catch(() => { }); }
                try { controller.close(); } catch { }
            };
            proc.stdout.on('data', chunk => {
                if (closed) return;
                try {
                    controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
                    if (controller.desiredSize !== null && controller.desiredSize <= 0) proc.stdout.pause();
                } catch { stop(); }
            });
            proc.stdout.once('end', end);
            proc.once('close', end);
            proc.once('error', end);
        },
        pull() {
            try { proc.stdout.resume(); } catch { }
        },
        cancel() {
            detach();
            stop();
        },
    });

    return new Response(body, {
        status: 200,
        headers: {
            'Content-Type': 'video/mp4',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
        },
    });
}

async function handleStreamRequest(request) {
    try {
        const method = String(request?.method || 'GET').toUpperCase();
        if (method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: { 'Accept-Ranges': 'bytes' } });
        }
        if (method !== 'GET' && method !== 'HEAD') {
            return new Response('Method Not Allowed', { status: 405 });
        }
        const reqOrigin = String(request.headers?.get ? (request.headers.get('origin') || '') : (request.headers?.origin || '')).trim().toLowerCase();
        if (reqOrigin && reqOrigin !== 'null' && !reqOrigin.startsWith('file://') && !reqOrigin.startsWith('stream-media://')) {
            return new Response('Forbidden Origin', { status: 403 });
        }

        let u;
        try { u = new URL(String(request.url || '')); } catch {
            return new Response('Bad Request', { status: 400 });
        }
        if (u.protocol !== 'stream-media:' || u.hostname !== 'play') {
            return new Response('Forbidden', { status: 403 });
        }

        const segs = u.pathname.split('/').filter(Boolean);
        const token = segs[0] || '';
        const kind = segs[1] || '';
        if (!/^[0-9a-f]{48}$/.test(token)) {
            return new Response('Forbidden', { status: 403 });
        }

        const sess = sessions.get(token);
        if (!sess || sess.expires <= Date.now()) {
            if (sess) { sessions.delete(token); cleanupSessionResources(sess); }
            return new Response('Stream Session Expired', { status: 404 });
        }
        touchSession(sess);

        // 字幕轨（VTT）
        if (kind === 'sub') {
            const subId = decodeURIComponent(segs[2] || '');
            const sub = sess.subtitlesMap?.get(subId);
            if (!sub) return new Response('Subtitle Not Found', { status: 404 });
            const opened = await openUpstreamFollowRedirects(sub.url, {
                method,
                headers: sub.headers || {},
                proxy: sess.proxy,
                cookies: sess.cookies,
                allowPrivateTargets: sess.allowPrivateTargets,
                signal: request.signal,
            });
            return nodeStreamToWebResponse(opened, sess, 'text/vtt; charset=utf-8', method === 'HEAD');
        }

        let track = null;
        if (kind === 'video') track = sess.selected?.video;
        else if (kind === 'audio') track = sess.selected?.audio;
        else return new Response('Not Found', { status: 404 });

        if (!track || !track.url) {
            return new Response('Track Not Found', { status: 404 });
        }

        // post_live DASH fMP4 分片流（纯内存无缝拼接 + ?start=秒数 分片对齐秒拖）
        if (sess.selected.mode === 'dash_segments' && Array.isArray(track.fragments) && track.fragments.length) {
            if (method === 'HEAD') {
                return new Response(null, { status: 200, headers: { 'Content-Type': kind === 'audio' ? 'audio/mp4' : 'video/mp4', 'Cache-Control': 'no-store' } });
            }
            const startRaw = Number(u.searchParams.get('start') || 0);
            const startSec = Number.isFinite(startRaw) && startRaw > 0 ? Math.min(86400, Math.max(0, startRaw)) : 0;
            return await streamDashSegments(sess, track, request, startSec, { forceAudioMime: kind === 'audio' });
        }

        // HLS 兜底模式走内置 FFmpeg 无损转 fMP4（支持 ?start=秒数 分片级秒拖定位）
        if (kind === 'video' && sess.selected.mode === 'hls_remux') {
            if (method === 'HEAD') {
                return new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' } });
            }
            const startRaw = Number(u.searchParams.get('start') || 0);
            const startSec = Number.isFinite(startRaw) && startRaw > 0 ? Math.min(86400, Math.max(0, startRaw)) : 0;
            return await streamHlsViaFfmpeg(sess, track, request, startSec);
        }

        const targetObj = assertSafeStreamUrl(track.url, { allowPrivateTargets: sess.allowPrivateTargets });
        const clientRange = request.headers?.get ? request.headers.get('range') : (request.headers?.range || '');
        const rangePlan = computeUpstreamRange(clientRange);
        if (rangePlan.invalid) {
            return new Response('Invalid Range', { status: 416 });
        }

        // YouTube googlevideo.com（或单测指定 forceChunkSize）自动走透明分块拼接流：
        // 彻底规避 YouTube 开放式 Range 限速，同时对浏览器保持完整 Content-Range 秒拖不回跳
        const chunkSize = method === 'GET' ? getStitchedChunkSize(track, targetObj, kind) : 0;
        const needStitch = chunkSize > 0
            && !rangePlan.isSuffix
            && (rangePlan.end === null || (rangePlan.end - rangePlan.start + 1) > chunkSize);
        if (needStitch) {
            return await streamStitchedChunks(sess, track, rangePlan, chunkSize, {
                forceAudioMime: kind === 'audio',
                signal: request.signal,
            });
        }

        const baseHeaders = { ...(track.headers || {}) };
        if (rangePlan.header) baseHeaders.Range = rangePlan.header;

        const opened = await openUpstreamFollowRedirects(track.url, {
            method,
            headers: baseHeaders,
            proxy: sess.proxy,
            cookies: sess.cookies,
            allowPrivateTargets: sess.allowPrivateTargets,
            signal: request.signal,
        });

        return nodeStreamToWebResponse(opened, sess, track.mime, method === 'HEAD', { forceAudioMime: kind === 'audio' });
    } catch (err) {
        if (request?.signal?.aborted || /请求已取消/.test(String(err?.message || ''))) {
            return new Response(null, { status: 499 });
        }
        const safeMsg = ytdlp.maskProxyUrl(String(err?.message || '流加载失败')).replace(/https?:\/\/\S+/gi, '[url]');
        console.error('[stream-media] Error:', safeMsg);
        return new Response('Stream Error', { status: 502 });
    }
}

module.exports = {
    resolvePlayerSession,
    switchSessionVariant,
    resolveSessionSubtitle,
    closeSession,
    closeAllSessions,
    handleStreamRequest,
    // 导出纯函数供单元测试与安全回归测试使用
    selectStreamFormats,
    extractPlayableSubtitles,
    parseSubtitleCues,
    assertSafeStreamUrl,
    parseNetscapeCookies,
    buildCookieHeaderForUrl,
    sanitizeUpstreamHeaders,
    computeUpstreamRange,
    createSessionForTest,
};
