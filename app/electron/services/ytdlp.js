/**
 * yt-dlp 视频下载服务
 * 使用 yt-dlp 命令行工具（不需要 Python yt_dlp 库）
 */
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');

// Electron app 可能尚未初始化，安全获取 resourcesPath
function getVendorBase() {
    try {
        const { app } = require('electron');
        if (app && app.isPackaged) {
            return path.join(process.resourcesPath, 'vendor');
        }
    } catch (_) { /* 非 Electron 或未初始化 */ }
    return path.join(__dirname, '..', '..', 'vendor');
}

/**
 * 查找 yt-dlp 可执行文件路径
 * 返回 { cmd, args } — cmd 是可执行文件, args 是前置参数
 *   - 独立二进制: { cmd: '/usr/local/bin/yt-dlp', args: [] }
 *   - Python 模块: { cmd: 'python.exe', args: ['-m', 'yt_dlp'] }
 */
function userUpdatedYtDlpPath() {
    try {
        const dir = path.join(require('./settings').getBackendDir(), 'yt-dlp');
        return path.join(dir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
    } catch {
        return '';
    }
}

function resolveYtDlp() {
    // 1. 环境变量优先
    if (process.env.YTDLP_PATH && fs.existsSync(process.env.YTDLP_PATH)) {
        return { cmd: process.env.YTDLP_PATH, args: [] };
    }

    // 1.2 用户可写数据目录内自更新的独立 yt-dlp（程序解压到 Program Files 等只读目录时依然可自更新）
    const userUpdated = userUpdatedYtDlpPath();
    if (userUpdated && fs.existsSync(userUpdated)) {
        return { cmd: userUpdated, args: [] };
    }

    const vendorBase = getVendorBase();

    // 1.5 内置独立 yt-dlp 二进制（VideoKit Downloader 独立包优先使用随包自带的最新引擎）
    const bundledYtDlp = process.platform === 'win32'
        ? path.join(vendorBase, 'yt-dlp', 'yt-dlp.exe')
        : path.join(vendorBase, 'yt-dlp', 'yt-dlp');
    if (fs.existsSync(bundledYtDlp)) {
        return { cmd: bundledYtDlp, args: [] };
    }

    // 2. vendor Python + yt_dlp 模块（最可靠：避免 shebang 硬编码路径问题）
    if (process.platform === 'win32') {
        const pythonCandidates = [
            path.join(vendorBase, 'python', 'python.exe'),             // packaged
            path.join(vendorBase, 'windows', 'python', 'python.exe'),  // dev
        ];
        for (const pyExe of pythonCandidates) {
            if (fs.existsSync(pyExe)) {
                const sitePackages = path.join(path.dirname(pyExe), 'Lib', 'site-packages', 'yt_dlp');
                if (fs.existsSync(sitePackages)) {
                    console.log(`[yt-dlp] 使用 vendor Python 模块: ${pyExe} -m yt_dlp`);
                    return { cmd: pyExe, args: ['-m', 'yt_dlp'] };
                }
            }
        }
    } else if (process.platform === 'darwin') {
        const pythonCandidates = [
            path.join(vendorBase, 'python', 'bin', 'python3'),             // packaged
            path.join(vendorBase, 'darwin', 'python', 'bin', 'python3'),   // dev
        ];
        for (const pyExe of pythonCandidates) {
            if (fs.existsSync(pyExe)) {
                const pyDir = path.dirname(path.dirname(pyExe));
                try {
                    const libDir = fs.readdirSync(path.join(pyDir, 'lib')).find(d => d.startsWith('python3'));
                    if (libDir) {
                        const sitePackages = path.join(pyDir, 'lib', libDir, 'site-packages', 'yt_dlp');
                        if (fs.existsSync(sitePackages)) {
                            console.log(`[yt-dlp] 使用 vendor Python 模块: ${pyExe} -m yt_dlp`);
                            return { cmd: pyExe, args: ['-m', 'yt_dlp'] };
                        }
                    }
                } catch (_) { /* lib 目录不存在 */ }
            }
        }
    }

    // 3. vendor 目录中的独立 yt-dlp 二进制（回退）
    const vendorBinaryCandidates = process.platform === 'darwin'
        ? [
            path.join(vendorBase, 'python', 'bin', 'yt-dlp'),            // packaged
            path.join(vendorBase, 'darwin', 'python', 'bin', 'yt-dlp'),  // dev
        ]
        : process.platform === 'win32'
            ? [
                path.join(vendorBase, 'python', 'Scripts', 'yt-dlp.exe'),             // packaged
                path.join(vendorBase, 'windows', 'python', 'Scripts', 'yt-dlp.exe'),  // dev
            ]
            : [];

    for (const p of vendorBinaryCandidates) {
        if (fs.existsSync(p)) return { cmd: p, args: [] };
    }

    // 3.1 非打包开发态：软件根目录的固定位置（打包态禁止向上 8 层遍历父目录，防 Downloads 等目录同名二进制劫持）
    const isPackagedApp = (() => {
        try { return !!(require('electron').app && require('electron').app.isPackaged); } catch { return false; }
    })();
    if (process.platform === 'win32' && !isPackagedApp) {
        try {
            // 开发构建在 ...\optimization\...\out\<时间戳>\ 下，根目录没有 VideoKit.exe，softwareRoot() 找不到它；
            // 所以再沿程序所在目录逐级向上找 yt-dlp 文件夹。
            const roots = [require('./outputRoot').softwareRoot()];
            for (let dir = path.dirname(process.execPath), i = 0; i < 8; i++) {
                roots.push(dir);
                const parent = path.dirname(dir);
                if (parent === dir) break;
                dir = parent;
            }
            for (const root of roots) {
                for (const p of [path.join(root, 'yt-dlp', 'yt-dlp.exe'), path.join(root, 'yt-dlp.exe')]) {
                    if (fs.existsSync(p)) return { cmd: p, args: [] };
                }
            }
        } catch (_) { }
    }

    // 4. 系统常见安装路径探测
    const systemCandidates = process.platform === 'darwin'
        ? [
            '/opt/homebrew/bin/yt-dlp',
            '/usr/local/bin/yt-dlp',
            '/opt/local/bin/yt-dlp',
            path.join(os.homedir(), '.local', 'bin', 'yt-dlp'),
            // Python Framework (pip install yt-dlp)
            '/Library/Frameworks/Python.framework/Versions/3.13/bin/yt-dlp',
            '/Library/Frameworks/Python.framework/Versions/3.12/bin/yt-dlp',
            '/Library/Frameworks/Python.framework/Versions/3.11/bin/yt-dlp',
            path.join(os.homedir(), 'Library', 'Python', '3.13', 'bin', 'yt-dlp'),
            path.join(os.homedir(), 'Library', 'Python', '3.12', 'bin', 'yt-dlp'),
            path.join(os.homedir(), 'Library', 'Python', '3.11', 'bin', 'yt-dlp'),
        ]
        : process.platform === 'win32'
            ? [
                path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'yt-dlp.exe'),
                path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'yt-dlp.exe'),
                'C:\\ProgramData\\chocolatey\\bin\\yt-dlp.exe',
            ]
            : ['/usr/bin/yt-dlp', '/usr/local/bin/yt-dlp'];

    for (const p of systemCandidates) {
        if (p && fs.existsSync(p)) return { cmd: p, args: [] };
    }

    // 5. 回退到 PATH 解析
    const fallback = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
    return { cmd: fallback, args: [] };
}

// yt-dlp（Python）在 Windows 管道输出默认用系统代码页（GBK），Node 按 UTF-8 解码会把中文路径、西语重音显示成乱码。
// 强制 UTF-8 输出，报错信息和 JSON 标题都能正确显示。
function ytdlpEnv() {
    return { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
}

// 文件名长度：Windows 单个文件名最多 255 字符、整条路径常见上限 260。
// Facebook/Instagram 的标题常是整段文案（300+ 字符），不截短会报 “unable to open for writing: No such file or directory”。
// 按输出目录长度留出余量（“.f格式号.mp4.part” 约 40 字符），不使用 --restrict-filenames，保留中文和西语重音。
function trimFilenameLength(outputDir) {
    const dirLen = String(outputDir || '').length + 1;
    return Math.max(40, Math.min(150, 250 - dirLen - 45));
}

function safeNameArgs(outputDir) {
    const args = ['--trim-filenames', String(trimFilenameLength(outputDir))];
    if (process.platform === 'win32') args.push('--windows-filenames');
    return args;
}

// 11-21：只靠 --trim-filenames 不够——FB 帖子标题含链接、#标签、emoji、换行，yt-dlp 截短后整条路径（加 .f格式号.mp4.part）仍超 260。
// 文件名改为「清洗后的标题前 80 字节 + [视频 id]」：先去掉链接和 #标签、合并空白，再按 UTF-8 字节截（不会截断 emoji/中文半个字符）。
// 视频 id 保证同一帖子重复下载、或标题被清空时文件名仍可区分。
// 不再加 --trim-filenames：它截的是整个文件名，会把末尾的 [id] 截掉。长度由下面按目录长度算出的字节数控制。
const TITLE_FILE_BYTES = 80;
function titleFileBytes(outputDir) {
    // 留给标题的字节：260 − 目录 − “ [id]”(≈30) − “.f格式号.mp4.part”(≈45)；目录太深时只用视频 id。
    const room = 255 - Buffer.byteLength(String(outputDir || '')) - 1 - 30 - 45;
    return Math.max(0, Math.min(TITLE_FILE_BYTES, room));
}
function titleOutputArgs(outputDir) {
    const bytes = titleFileBytes(outputDir);
    const tpl = bytes >= 12 ? `%(title).${bytes}B [%(id)s].%(ext)s` : '%(id)s.%(ext)s';
    return [
        '-o', path.join(outputDir, tpl),
        '--replace-in-metadata', 'title', '(?:https?://|www\\.)\\S+|#\\S+', '',
        // emoji、符号、变体选择符、零宽字符、控制字符一律去掉
        '--replace-in-metadata', 'title', '[\\U00010000-\\U0010FFFF\\u2600-\\u27BF\\u2B00-\\u2BFF\\uFE00-\\uFE0F\\u200B-\\u200F\\u2060\\u00AD\\x00-\\x1F\\x7F]', '',
        '--replace-in-metadata', 'title', '\\s+', ' ',
        '--replace-in-metadata', 'title', '^[\\s|·:-]+|[\\s|·:-]+$', '',
        '--replace-in-metadata', 'title', '^$', 'video',
        ...(process.platform === 'win32' ? ['--windows-filenames'] : []),
    ];
}

// PYTHONIOENCODING 对 yt-dlp.exe 无效（实测仍按 GBK 输出），必须用它自己的 --encoding 参数。
const ENCODING_ARGS = ['--encoding', 'utf-8'];

// ---------- 网络与登录（11-26） ----------
// 实测：本机直连时 YouTube 报“Sign in to confirm you're not a bot”、TikTok 连不上，走本机 v2rayN 代理（127.0.0.1:1080）都正常；
// Instagram 不登录一律 “login required”。所以：默认自动检测本机代理；IG 等需要登录的网站可在设置里选浏览器或 cookies.txt。
const net = require('net');
const AUTO_PROXY_PORTS = [
    { port: 1080, scheme: 'socks5' },   // v2rayN 旧版 / 常见 socks
    { port: 10808, scheme: 'socks5' },  // v2rayN 新版 socks
    { port: 7890, scheme: 'socks5' },   // Clash 混合端口
    { port: 7897, scheme: 'socks5' },   // Clash Verge 混合端口
    { port: 2080, scheme: 'socks5' },   // Sing-box / Nekoray
    { port: 7891, scheme: 'socks5' },   // Clash socks
    { port: 10809, scheme: 'http' },    // v2rayN http
    { port: 1081, scheme: 'http' },     // 常见 http 代理
];
let _proxyCache = { at: 0, value: null };

const ALLOWED_PROXY_SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);

/** 严格校验代理 URL：仅放行合法协议/主机/端口，拒绝空白、引号、反斜杠与控制字符（防 aria2c 参数注入） */
function parseStrictProxyUrl(raw) {
    const s = String(raw || '').trim();
    if (!s || /[\s"'\\`<>|\r\n\0\x00-\x1f\x7f]/.test(s)) return null;
    try {
        const u = new URL(s);
        if (!ALLOWED_PROXY_SCHEMES.has(u.protocol.toLowerCase())) return null;
        if (!u.hostname || /[\s"'\\]/.test(u.hostname)) return null;
        if (u.port) {
            const p = Number(u.port);
            if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
        }
        // 拒绝路径/查询/哈希附加垃圾字符
        if ((u.pathname && u.pathname !== '/') || u.search || u.hash) return null;
        return u.href.replace(/\/$/, '');
    } catch {
        return null;
    }
}

function normalizeWinSystemProxy(raw) {
    const s = String(raw || '').trim();
    if (!s) return null;
    if (/^(https?|socks[45]h?|socks4a):\/\//i.test(s)) return parseStrictProxyUrl(s);
    // 支持 Windows 分协议格式：http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:1080
    if (s.includes('=')) {
        const parts = Object.fromEntries(s.split(';').map(p => p.trim().split('=').map(x => x.trim())).filter(p => p.length === 2 && p[1]));
        if (parts.https) return normalizeWinSystemProxy(parts.https);
        if (parts.http) return normalizeWinSystemProxy(parts.http);
        if (parts.socks) {
            const candidate = /^socks/i.test(parts.socks) ? parts.socks : `socks5://${parts.socks}`;
            return parseStrictProxyUrl(candidate);
        }
        return null;
    }
    if (/^[a-zA-Z0-9._-]+:\d{2,5}$/.test(s)) return parseStrictProxyUrl(`http://${s}`);
    return null;
}

function detectWindowsSystemProxy() {
    if (process.platform !== 'win32') return Promise.resolve(null);
    return new Promise(resolve => {
        const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
        const proc = spawn(regExe, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
            windowsHide: true,
            timeout: 1500,
        });
        let out = '';
        proc.stdout?.on('data', d => { out += d.toString(); });
        proc.on('error', () => resolve(null));
        proc.on('close', code => {
            if (code !== 0) return resolve(null);
            const enabled = /ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(out);
            if (!enabled) return resolve(null);
            const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
            resolve(m ? normalizeWinSystemProxy(m[1]) : null);
        });
    });
}

function probePort(port, timeoutMs = 400) {
    return new Promise(resolve => {
        const s = net.connect({ host: '127.0.0.1', port });
        const done = ok => { try { s.destroy(); } catch { } resolve(ok); };
        s.setTimeout(timeoutMs, () => done(false));
        s.once('connect', () => done(true));
        s.once('error', () => done(false));
    });
}

async function detectLocalProxy({ refresh = false } = {}) {
    if (!refresh && Date.now() - _proxyCache.at < 60000) return _proxyCache.value;
    const [sysProxy, results] = await Promise.all([
        detectWindowsSystemProxy().catch(() => null),
        Promise.all(AUTO_PROXY_PORTS.map(p => probePort(p.port))),
    ]);
    const hit = AUTO_PROXY_PORTS.find((p, i) => results[i]);
    const value = sysProxy || (hit ? `${hit.scheme}://127.0.0.1:${hit.port}` : null);
    _proxyCache = { at: Date.now(), value };
    return value;
}

function loadDownloadSettings() {
    if (module.exports._settingsOverride) return module.exports._settingsOverride;
    try { return require('./settings').loadDownloadSettings(); } catch { return { proxy: 'auto', cookies_browser: '', cookies_file: '' }; }
}

/** 根据设置得出代理和登录参数 */
/** 精确判断 URL 主机名是否属于给定域名集合（避免正则被 ?/#/@ 绕过） */
function isUrlHostIn(rawUrl, domains) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (!/^https?:$/.test(u.protocol)) return false;
        const h = u.hostname.toLowerCase().replace(/\.+$/, '');
        return domains.some(d => h === d || h.endsWith('.' + d));
    } catch { return false; }
}

/** 校验下载/解析目标为安全的外部 http(s) 链接，拒绝 file:// / 内网 / 回环 / 内嵌凭据（防 SSRF） */
function assertSafeExternalHttpUrl(rawUrl) {
    const s = String(rawUrl || '').trim();
    let u;
    try { u = new URL(s); } catch {
        throw new Error('请输入有效的 http:// 或 https:// 视频链接');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw new Error(`安全策略：仅支持 http/https 链接（拒绝协议 ${u.protocol}）`);
    }
    if (u.username || u.password) {
        throw new Error('安全策略：拒绝包含账号密码凭据的视频链接');
    }
    if (getEmbedHelper().isPrivateOrLoopbackHost(u.hostname)) {
        throw new Error('安全策略：禁止访问本机回环或局域网私有地址');
    }
    return u.href;
}

// 软件内登录/导入保存的 IG/FB cookies：只对 IG/FB 链接生效（支持加密 Cookie 按需解密到短期临时文件）
const SITE_COOKIE_DOMAINS = ['instagram.com', 'instagr.am', 'facebook.com', 'fb.watch', 'fb.com'];
function resolveManagedCookie(kind, urls, { forExecution = false } = {}) {
    const isYtKind = kind === 'youtube';
    const matched = urls && (isYtKind ? urls.some(u => isYoutube(String(u))) : urls.some(u => isUrlHostIn(u, SITE_COOKIE_DOMAINS)));
    if (!matched) return null;
    const overrideKey = isYtKind ? '_youtubeCookiesOverride' : '_siteCookiesOverride';
    if (module.exports[overrideKey] !== undefined) {
        return module.exports[overrideKey] ? { filePath: module.exports[overrideKey], cleanup: () => { } } : null;
    }
    try {
        const sl = require('./siteLogin');
        const basePath = isYtKind ? sl.youtubeCookiesFilePath() : sl.cookiesFilePath();
        if (!sl.hasCookieStorage(basePath)) return null;
        if (!forExecution) return { filePath: basePath, cleanup: () => { } };
        return sl.materializeTempCookieFile(kind);
    } catch { return null; }
}

async function networkArgs(settings = loadDownloadSettings(), urls = null, { forExecution = false } = {}) {
    const args = [];
    const cleanups = [];
    let proxy = null;
    const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy;
    if (settings.proxy && settings.proxy !== 'auto' && settings.proxy !== 'none') proxy = parseStrictProxyUrl(settings.proxy);
    else if (settings.proxy !== 'none' && !envProxy) proxy = parseStrictProxyUrl(await module.exports.detectLocalProxy());
    if (proxy) args.push('--proxy', proxy);
    let cookies = null;
    // IG/FB 链接优先用已导入的 IG/FB Cookie；YouTube 链接优先用已导入的 YouTube Cookie；其次才是设置里的 cookies.txt 文件、浏览器
    const siteRes = resolveManagedCookie('site', urls, { forExecution });
    const ytRes = !siteRes ? resolveManagedCookie('youtube', urls, { forExecution }) : null;
    const mp = require('./mediaPaths');
    if (siteRes) {
        cookies = '已导入的 Cookie';
        args.push('--cookies', siteRes.filePath);
        cleanups.push(siteRes.cleanup);
    } else if (ytRes) {
        cookies = '已导入的 YouTube Cookie';
        args.push('--cookies', ytRes.filePath);
        cleanups.push(ytRes.cleanup);
    } else if (settings.cookies_file && !mp.isUncOrDevicePath(settings.cookies_file) && fs.existsSync(settings.cookies_file)) {
        cookies = `文件 ${path.basename(settings.cookies_file)}`;
        args.push('--cookies', path.resolve(settings.cookies_file));
    } else if (settings.cookies_browser) {
        cookies = `${settings.cookies_browser} 浏览器`;
        args.push('--cookies-from-browser', settings.cookies_browser);
    }
    return {
        args,
        proxy,
        cookies,
        settings,
        cleanup: () => { for (const fn of cleanups) { try { fn(); } catch { } } },
    };
}

const TRANSPORT_RE = /Failed to connect|Could not connect|timed? ?out|Connection (refused|reset|aborted)|getaddrinfo|Name or service not known|TransportError|ProxyError|SOCKS|Unable to download webpage/i;
const LOGIN_RE = /login required|HTTP Error 401|Sign in to confirm|use --cookies|--cookies-from-browser|requires? (authentication|login)|private|Log in/i;
const COOKIE_READ_RE = /Failed to decrypt|Could not copy .*cookie|could not find .* cookies database|DPAPI|cookie.*(locked|permission)/i;

/** 脱敏所有协议 URL 中的认证凭据（覆盖 user:pass@ 与单 token@ 及 socks*） */
function maskProxyUrl(rawProxy) {
    if (!rawProxy) return '';
    return String(rawProxy).replace(/([a-zA-Z0-9+.-]+:\/\/)([^:@/\s]+(?::[^@/\s]+)?)@/g, '$1***@');
}

function explainYtDlpError(stderr, net = {}) {
    const text = String(stderr || '');
    if (/No space left on device/i.test(text)) {
        return '磁盘空间不足，请先点击「更改目录」换到剩余空间充足的磁盘。';
    }
    if (/HTTP Error 429|Too Many Requests/i.test(text)) {
        return '请求过于频繁被网站临时限流（HTTP 429）：请稍等几秒重试，或更换代理节点。';
    }
    if (/Members-only|Join this channel|members on level/i.test(text)) {
        return '这是频道会员专属视频，需要登录已开通对应会员的账号才能下载。';
    }
    if (/Premieres in|live event will begin|This live event has ended/i.test(text)) {
        return '该视频是尚未开播的直播/首播或已结束的无效直播，请等正式发布后再下载。';
    }
    if (/not (?:made this video )?available in your country|geo-restricted|blocked it in your country/i.test(text)) {
        return '该视频受地区版权限制，请在您的 VPN/代理里切换其他国家节点后重试。';
    }
    if (/copyright claim|copyright grounds/i.test(text)) {
        return '该视频因版权原因已被平台下架，无法下载。';
    }
    if (/Private video|This video is private/i.test(text)) {
        return '该视频被作者设为私密，需要有权限的账号登录才能下载。';
    }
    if (/Sign in to confirm your age|age-restricted/i.test(text)) {
        return '该视频有年龄限制，请在右上角「⚙ 设置 → 🔑 一键登录」登录账号后再下载。';
    }
    if (/Video unavailable|This video has been removed|This video is no longer available/i.test(text)) {
        return '该视频已被作者删除或下架，请先在浏览器确认原链接能否正常播放。';
    }
    if (/only available for registered users/i.test(text)) return '这个视频需要登录。请确认当前账号能打开原帖，并在设置中一键登录或导入对应账号 Cookie。';
    if (net.cookies && COOKIE_READ_RE.test(text)) {
        return `读取${net.cookies}的登录信息失败：新版 Chrome/Edge 有加密，或浏览器正开着锁住了文件。请改用右上角「⚙ 设置 → 🔑 一键登录」，或完全关闭该浏览器再试。`;
    }
    if (LOGIN_RE.test(text)) {
        if (net.cookies === '已导入的 Cookie' || net.cookies === '已导入的 YouTube Cookie') return '该网站仍要求登录：已保存的登录状态可能已失效，请在「⚙ 设置」中重新点「🔑 一键登录」或「导入 Cookie」再导入一次。';
        return net.cookies
            ? `该网站仍要求登录：请确认${net.cookies}里已登录该网站，或改用「⚙ 设置 → 🔑 一键登录」。`
            : '该网站要求登录才能下载（Instagram 必须登录，YouTube 偶尔也会）：请点右上角「⚙ 设置 → 🔑 一键登录」，或在「网络与登录」设置登录信息。';
    }
    if (TRANSPORT_RE.test(text)) {
        const safeProxy = maskProxyUrl(net.proxy);
        return safeProxy
            ? `通过代理 ${safeProxy} 也连不上该网站：请检查 VPN/代理是否正常，或在「⚙ 设置」中换代理地址。`
            : '连不上该网站：请先打开 VPN/代理（软件会自动检测系统代理及本机 1080/10808/7890/7897 端口），或在「⚙ 设置」中手动填写代理。';
    }
    if (/There is no video in this post|Only images are available|No video could be found in this tweet/i.test(text)) {
        return '该帖子只包含图片或纯文字，没有可下载的视频内容。';
    }
    if (/SSL: CERTIFICATE_VERIFY_FAILED|certificate verify failed|SSLError/i.test(text)) {
        return 'HTTPS 安全证书校验失败：常见于代理软件或杀毒软件拦截了加密流量，请检查 VPN 设置或暂时关闭杀毒软件的 HTTPS 扫描后重试。';
    }
    if (/Instagram sent an empty media response|checkpoint_required|challenge_required/i.test(text)) {
        return 'Instagram 触发了账号风控或安全验证：请先在浏览器打开原帖完成验证，再点「⚙ 设置 → 🔑 一键登录」重新登录 Instagram。';
    }
    if (/Unsupported URL/i.test(text)) {
        return '暂不支持该链接格式：请确认粘贴的是具体视频的播放页链接（而非网站首页或普通图文页）。';
    }
    if (/HTTP Error 404|Not Found/i.test(text)) {
        return '视频页面不存在（404）：请检查链接是否复制完整，或原视频是否已被删除。';
    }
    if (/HTTP Error 403/i.test(text)) {
        return '下载请求被服务器拒绝（403）：建议点击重试、切换代理节点，或在「⚙ 设置 → 内置下载引擎」中一键更新引擎。';
    }
    return '';
}

function isYoutube(value) {
    try {
        const u = new URL(value);
        return /^https?:$/.test(u.protocol) && /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(u.hostname);
    } catch { return false; }
}

const YT_FORMAT = /Requested format is not available|No video formats found|Only images are available|No formats found/i;

function resolveFfmpegLocation() {
    if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
        return path.dirname(process.env.FFMPEG_PATH);
    }
    const vendorBase = getVendorBase();
    const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const dirs = process.platform === 'win32'
        ? [path.join(vendorBase, 'ffmpeg', 'bin'), path.join(vendorBase, 'windows', 'ffmpeg', 'bin'), path.join(vendorBase, 'ffmpeg')]
        : [path.join(vendorBase, 'ffmpeg'), path.join(vendorBase, 'darwin', 'ffmpeg')];
    for (const d of dirs) {
        if (fs.existsSync(path.join(d, exeName))) return d;
    }
    return null;
}

function youtubeRuntime(cmd) {
    // 固定目录的独立 Node 随下载器保留，不依赖启动器的 PATH 或 Electron 的旧 Node。
    if (process.platform !== 'win32' || !path.isAbsolute(cmd) || path.basename(cmd).toLowerCase() !== 'yt-dlp.exe') return [];
    const candidates = [
        path.join(path.dirname(cmd), 'node.exe'),
        path.join(getVendorBase(), 'yt-dlp', 'node.exe'),
        path.join(__dirname, '..', '..', '..', 'runtime', 'yt-dlp', 'node.exe'),
    ];
    const found = candidates.find(p => p && fs.existsSync(p));
    return found ? ['--js-runtimes', 'node:' + found] : [];
}

function detectPlatform(url) {
    try {
        const h = new URL(String(url || '')).hostname.toLowerCase();
        if (/(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/.test(h)) return 'youtube';
        if (/(^|\.)(facebook\.com|fb\.watch|fb\.com)$/.test(h)) return 'facebook';
        if (/(^|\.)(instagram\.com|instagr\.am)$/.test(h)) return 'instagram';
        if (/(^|\.)(tiktok\.com|douyin\.com)$/.test(h)) return 'tiktok';
        if (/(^|\.)(bilibili\.com|b23\.tv)$/.test(h)) return 'bilibili';
        if (/(^|\.)(x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)$/.test(h)) return 'x';
        if (/(^|\.)(xiaohongshu\.com|xhslink\.com)$/.test(h)) return 'xiaohongshu';
        if (/(^|\.)(threads\.net|threads\.com)$/.test(h)) return 'threads';
        if (/(^|\.)(reddit\.com|redd\.it)$/.test(h)) return 'reddit';
        if (/(^|\.)vimeo\.com$/.test(h)) return 'vimeo';
        if (/(^|\.)twitch\.tv$/.test(h)) return 'twitch';
        if (/(^|\.)(pinterest\.com|pin\.it)$/.test(h)) return 'pinterest';
    } catch { }
    return 'other';
}

const KNOWN_VIDEO_DOMAIN_RE = /^(?:www\.|m\.|vm\.|vt\.|v\.|web\.|mobile\.|music\.)?(?:youtube\.com|youtu\.be|facebook\.com|fb\.watch|fb\.com|instagram\.com|instagr\.am|tiktok\.com|douyin\.com|bilibili\.com|b23\.tv|x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|xiaohongshu\.com|xhslink\.com|threads\.net|threads\.com|vimeo\.com|reddit\.com|redd\.it|pinterest\.com|pin\.it|twitch\.tv)\//i;
const TRACKING_QUERY_KEYS = new Set([
    'fbclid', 'igsh', 'igshid', 'mibextid', 'si', 'pp', 'feature', 'rdid',
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
    's', 'ref_src', 'ref_url', 'share_id',
]);

const GOOGLE_REDIRECT_HOST_RE = /^(?:www\.)?google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})$/i;

function isSafeUnwrappedCandidate(candidate) {
    try {
        const u = new URL(String(candidate || '').trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        if (u.username || u.password) return false;
        return !getEmbedHelper().isPrivateOrLoopbackHost(u.hostname);
    } catch { return false; }
}

/** 智能链接拆壳与清洗：自动补协议、拆解 FB/Google/YouTube 跳转包裹、转换 X 镜像站、清除追踪垃圾参数 */
function unwrapAndCleanUrl(rawUrl) {
    let s = String(rawUrl || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s) && KNOWN_VIDEO_DOMAIN_RE.test(s)) {
        s = 'https://' + s;
    }
    for (let hop = 0; hop < 2; hop++) {
        try {
            const u = new URL(s);
            if (!/^https?:$/.test(u.protocol)) break;
            const host = u.hostname.toLowerCase();
            // 1) 拆解 Facebook 外链跳转 l.facebook.com/l.php?u=...
            if (/^(l|lm)\.facebook\.com$/i.test(host) && u.pathname === '/l.php' && u.searchParams.get('u')) {
                const next = u.searchParams.get('u').trim();
                if (!isSafeUnwrappedCandidate(next)) break;
                s = next;
                continue;
            }
            // 2) 拆解 YouTube 外链跳转与 attribution_link
            if (/(^|\.)youtube\.com$/i.test(host) && u.pathname === '/redirect' && u.searchParams.get('q')) {
                const next = u.searchParams.get('q').trim();
                if (!isSafeUnwrappedCandidate(next)) break;
                s = next;
                continue;
            }
            if (/(^|\.)youtube\.com$/i.test(host) && u.pathname === '/attribution_link' && u.searchParams.get('u')) {
                const inner = u.searchParams.get('u').trim();
                const next = inner.startsWith('/') ? `https://www.youtube.com${inner}` : inner;
                if (!isSafeUnwrappedCandidate(next)) break;
                s = next;
                continue;
            }
            // 3) 拆解 Google 搜索跳转 google.com/url?q=...（仅限合法 Google 官方域）
            if (GOOGLE_REDIRECT_HOST_RE.test(host) && u.pathname === '/url' && (u.searchParams.get('q') || u.searchParams.get('url'))) {
                const next = (u.searchParams.get('q') || u.searchParams.get('url')).trim();
                if (!isSafeUnwrappedCandidate(next)) break;
                s = next;
                continue;
            }
            // 4) 转换第三方 X/Twitter 嵌入镜像域到官方 x.com，避免解析器识别失败
            if (/^(?:www\.)?(fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)$/i.test(host)) {
                u.hostname = 'x.com';
                s = u.href;
            }
            // 5) 清理常见追踪参数（保留所有业务参数如 v/list/t/index/id/story_fbid）
            const cur = new URL(s);
            let stripped = false;
            for (const k of [...cur.searchParams.keys()]) {
                if (TRACKING_QUERY_KEYS.has(k.toLowerCase())) {
                    // 仅对已知社交平台去 si/s 参数，避免伤及普通站点签名的 s= 参数
                    const isKnownSocial = detectPlatform(cur.href) !== 'other';
                    if ((k.toLowerCase() === 's' || k.toLowerCase() === 'si') && !isKnownSocial) continue;
                    cur.searchParams.delete(k);
                    stripped = true;
                }
            }
            if (stripped) s = cur.href;
            break;
        } catch {
            break;
        }
    }
    return s;
}

function formatByteLabel(raw) {
    const s = String(raw || '').trim();
    if (!s || /^N\/?A$/i.test(s) || s === 'Unknown' || s === '~') return '';
    return s.replace(/iB/g, 'B').replace(/^~/, '约 ');
}

/** 解析 yt-dlp 单行结构化进度输出 */
function parseProgressLine(rawLine) {
    const line = String(rawLine || '').trim();
    if (!line) return null;
    if (line.startsWith('VK_META:')) {
        const [title = '', durRaw = '', uploader = '', thumbnail = ''] = line.slice('VK_META:'.length).split('\t');
        const cleanField = s => (s && s !== 'NA' && s !== 'None') ? s.trim() : '';
        const duration = Number(durRaw) > 0 ? Math.round(Number(durRaw)) : 0;
        return {
            stage: 'meta',
            title: cleanField(title),
            duration,
            uploader: cleanField(uploader),
            thumbnail: cleanField(thumbnail),
        };
    }
    if (line.startsWith('VK_FILE:')) {
        const filepath = line.slice('VK_FILE:'.length).trim();
        return filepath ? { stage: 'file', filepath } : null;
    }
    if (line.startsWith('VK_PROG|')) {
        const parts = line.split('|');
        const pctRaw = (parts[1] || '').replace('%', '').trim();
        const percent = Number.isFinite(parseFloat(pctRaw)) ? Math.max(0, Math.min(100, parseFloat(pctRaw))) : null;
        const speed = formatByteLabel(parts[2]);
        const etaRaw = (parts[3] || '').trim();
        const eta = etaRaw && !/^N\/?A$/i.test(etaRaw) && etaRaw !== 'Unknown' ? etaRaw : '';
        const total = formatByteLabel(parts[4]) || formatByteLabel(parts[5]);
        const downloaded = formatByteLabel(parts[6]);
        const ext = (parts[7] || '').trim();
        return { stage: 'downloading', percent, speed, eta, total, downloaded, ext };
    }
    let m = line.match(/^\[Merger\]\s+Merging formats into\s+"(.+)"/i);
    if (m) return { stage: 'merging', percent: 99, filepath: m[1], message: '正在合并高清音视频…' };
    if (/^\[Merger\]/i.test(line)) return { stage: 'merging', percent: 99, message: '正在合并高清音视频…' };
    m = line.match(/^\[ExtractAudio\]\s+Destination:\s+(.+)/i);
    if (m) return { stage: 'converting', percent: 96, filepath: m[1].trim(), message: '正在提取并转换音频…' };
    if (/^\[ExtractAudio\]/i.test(line)) return { stage: 'converting', percent: 96, message: '正在转换音频格式…' };
    m = line.match(/^\[info\]\s+Writing video subtitles to:\s+(.+)/i);
    if (m) return { stage: 'subtitle_file', filepath: m[1].trim(), message: '正在保存字幕文件…' };
    m = line.match(/^\[SubtitlesConvertor\]\s+Converting subtitles/i);
    if (m) return { stage: 'postprocessing', percent: 90, message: '正在转换标准 SRT 字幕…' };
    if (/^\[SponsorBlock\]/i.test(line)) {
        return { stage: 'postprocessing', percent: 97, message: '正在识别并跳过视频内赞助广告段…' };
    }
    if (/^\[SplitChapters\]/i.test(line)) {
        return { stage: 'postprocessing', percent: 98, message: '正在按官方章节拆分为独立文件…' };
    }
    if (/^\[EmbedSubtitle\]/i.test(line)) {
        return { stage: 'postprocessing', percent: 98, message: '正在将软字幕内封进视频…' };
    }
    if (/^\[(Fixup|Metadata|EmbedThumbnail|VideoRemuxer|ModifyChapters)/i.test(line)) {
        return { stage: 'postprocessing', percent: 98, message: '正在封装优化文件…' };
    }
    m = line.match(/^\[download\]\s+(.+)\s+has already been downloaded/i);
    if (m) return { stage: 'already', percent: 100, filepath: m[1].trim(), message: '文件已存在，跳过重复下载' };
    m = line.match(/^\[download\]\s+Destination:\s+(.+)/i);
    if (m) return { stage: 'destination', filepath: m[1].trim() };
    // 解析 aria2c 16 线程实时进度行（兼容带百分比与启动期 0B/0B 无百分比两种格式）
    m = line.match(/^\[#[0-9a-f]+\s+([0-9.]+[KMGT]?i?B)\/([0-9.]+[KMGT]?i?B)(?:\((\d+)%\))?\s+CN:(\d+)\s+DL:([0-9.]+[KMGT]?i?B(?:\/s)?)(?:\s+ETA:([^\]]+))?\]/i);
    if (m) {
        const rawSpd = formatByteLabel(m[5]);
        const speed = rawSpd ? (rawSpd.endsWith('/s') ? rawSpd : `${rawSpd}/s`) : '';
        return {
            stage: 'downloading',
            percent: m[3] !== undefined ? Math.max(0, Math.min(100, parseFloat(m[3]))) : 0,
            downloaded: formatByteLabel(m[1]),
            total: formatByteLabel(m[2]),
            speed,
            eta: m[6] ? m[6].trim() : '',
            connections: parseInt(m[4], 10) || 16,
        };
    }
    // 兼容未传模板时的普通 [download] 进度行
    m = line.match(/^\[download\]\s+(\d+(?:\.\d+)?)%\s+of\s+~?\s*([^\s]+)(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?/i);
    if (m) {
        return {
            stage: 'downloading',
            percent: Math.max(0, Math.min(100, parseFloat(m[1]))),
            total: formatByteLabel(m[2]),
            speed: formatByteLabel(m[3]),
            eta: m[4] && !/^Unknown/i.test(m[4]) ? m[4] : '',
        };
    }
    return null;
}

/** 将「12.5MB」「900KB」等字节标签还原为字节数（无法识别返回 NaN） */
function parseByteLabel(label) {
    const m = String(label || '').replace(/^约\s*/, '').trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*([KMGT]?)i?B$/i);
    if (!m) return NaN;
    const mul = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()] || 1;
    return parseFloat(m[1]) * mul;
}

function formatSpeedLabel(bps) {
    if (!(bps > 0)) return '';
    return bps >= 1024 ** 2 ? `${(bps / 1024 ** 2).toFixed(2)}MB/s` : `${Math.round(bps / 1024)}KB/s`;
}

function formatEtaLabel(sec) {
    if (!(sec >= 0) || !Number.isFinite(sec)) return '';
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const p = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
}

/**
 * 按最近约 3 秒的实际下载量计算平滑速度：
 * YouTube 原生下载按 10M 分块请求，yt-dlp 每换一块就重算瞬时速度，会出现 1.5MB/s ↔ 50MB/s 乱跳和 Unknown
 */
function createSpeedSmoother(windowMs = 3000) {
    let samples = [];
    return (bytes, now = Date.now()) => {
        if (!Number.isFinite(bytes)) return null;
        if (samples.length && bytes < samples[samples.length - 1].b) samples = []; // 切换到下一路流（如音频）时重置
        samples.push({ t: now, b: bytes });
        while (samples.length > 2 && now - samples[0].t > windowMs) samples.shift();
        const first = samples[0];
        const dt = (now - first.t) / 1000;
        if (dt < 0.8) return null;
        return (bytes - first.b) / dt;
    };
}

const PROGRESS_TEMPLATE_ARGS = [
    '--newline',
    '--progress',
    '--progress-template',
    'download:VK_PROG|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress._total_bytes_str)s|%(progress._total_bytes_estimate_str)s|%(progress._downloaded_bytes_str)s|%(info.ext)s',
];

const RETRY_ARGS = [
    '--retries', '5',
    '--fragment-retries', '5',
    '--retry-sleep', 'fragment:exp=1:5',
];

function facebookUrl(value) {
    try {
        const u = new URL(value);
        return /^https?:$/.test(u.protocol) && /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i.test(u.hostname) ? u : null;
    } catch { return null; }
}

const FB_MISSING = /No video formats found|No video found|Cannot parse data|Unable to extract (?:video|formats)/i;
const FB_POST = /^\/groups\/[^/]+\/(?:permalink|posts)\//i;
// 签名地址仅在主进程短暂保存，不落盘、不发给界面、不拼到命令行。
const analyzed = new Map();
const igEmbedCache = new Map();
function rememberIgEmbed(url, embed) {
    if (!url || !embed || !embed.video_url) return;
    const ttl = 180000;
    const entry = { embed, expires: Date.now() + ttl };
    igEmbedCache.delete(url);
    if (igEmbedCache.size >= 16) igEmbedCache.delete(igEmbedCache.keys().next().value);
    igEmbedCache.set(url, entry);
    setTimeout(() => { if (igEmbedCache.get(url) === entry) igEmbedCache.delete(url); }, ttl).unref();
}
function isDashSegmentedOrLiveInfo(info) {
    if (!info || typeof info !== 'object') return false;
    const fmts = Array.isArray(info.formats) ? info.formats : [];
    const hasPlainHttpVideo = fmts.some(f => f && f.vcodec && f.vcodec !== 'none'
        && (f.protocol === 'https' || f.protocol === 'http')
        && !/[?&]hang=1\b/i.test(String(f.url || ''))
        && !(Array.isArray(f.fragments) && f.fragments.length > 0));
    if (info.is_live || /^(?:is_live|post_live)$/i.test(String(info.live_status || ''))) {
        if (!hasPlainHttpVideo) return true;
    }
    return fmts.length > 0 && fmts.some(f => f && f.protocol === 'http_dash_segments') && !hasPlainHttpVideo;
}

function rememberAnalyzedVideo(url, info, route) {
    if (!info || !Array.isArray(info.formats) || !info.formats.length || info.is_live || info.live_status === 'is_live') return;
    const isFb = !!facebookUrl(url) && info.extractor === 'facebook';
    const plat = detectPlatform(url || info.webpage_url || '');
    const supportedReuse = isFb || plat === 'youtube' || plat === 'instagram' || plat === 'tiktok';
    if (!supportedReuse) return;
    const json = JSON.stringify(info, (key, value) => /^(cookies?|authorization|proxy-authorization)$/i.test(key) ? undefined : value);
    // YouTube post_live 刚下播回放含数百个 DASH 分片 URL（约 5~8 MB），放宽单条缓存上限至 12 MB 并控制总槽位为 8 条
    if (Buffer.byteLength(json) > 12 * 1024 * 1024) return;
    const ttl = isFb ? 300000 : 180000;
    const dashSegLive = isDashSegmentedOrLiveInfo(info);
    const entry = { json, route: route || { profile: '', isPublic: true, direct: false }, expires: Date.now() + ttl, isFb, dashSegLive };
    const keys = [url];
    if (info.webpage_url && info.webpage_url !== url && !isFb) keys.push(info.webpage_url);
    for (const k of keys) {
        if (!k) continue;
        analyzed.delete(k);
        if (analyzed.size >= 8) analyzed.delete(analyzed.keys().next().value);
        analyzed.set(k, entry);
        setTimeout(() => { if (analyzed.get(k) === entry) analyzed.delete(k); }, ttl).unref();
    }
}
const rememberFacebook = rememberAnalyzedVideo;

function publicRoute(netInfo) {
    return { ...netInfo, args: netInfo.proxy ? ['--proxy', netInfo.proxy] : [], cookies: null };
}

const activeDownloads = new Map();
function cancelDownload(id) {
    const job = activeDownloads.get(id);
    if (!job) return { stopped: false };
    job.abort();
    return { stopped: true };
}

function spawnYtDlp(userArgs, { onData, timeout = 600000, label = '', input, signal } = {}) {
    if (signal?.aborted) throw new Error('已停止下载');
    const { cmd: ytdlpCmd, args: prefixArgs } = resolveYtDlp();
    const hasYtTarget = isYoutube(userArgs.at(-1))
        || userArgs.some(a => isYoutube(a))
        || (typeof input === 'string' && /"extractor_key"\s*:\s*"Youtube"/i.test(input.slice(0, 4096)));
    const runtime = hasYtTarget ? youtubeRuntime(ytdlpCmd) : [];
    const ffmpegDir = !userArgs.includes('--ffmpeg-location') ? resolveFfmpegLocation() : null;
    const ffmpegArgs = ffmpegDir ? ['--ffmpeg-location', ffmpegDir] : [];
    const cacheArgs = (process.env.VIDEOKIT_CACHE_DIR && !userArgs.includes('--cache-dir'))
        ? ['--cache-dir', path.join(process.env.VIDEOKIT_CACHE_DIR, 'ytdlp-cache')]
        : [];
    const finalArgs = [...prefixArgs, ...ENCODING_ARGS, ...cacheArgs, ...ffmpegArgs, ...runtime, ...userArgs];
    console.log('[yt-dlp] 执行', label);

    return new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const proc = spawn(ytdlpCmd, finalArgs, { timeout, env: ytdlpEnv(), windowsHide: true });
        const stop = () => {
            if (!proc.pid || proc.exitCode !== null || proc.signalCode) return;
            // Windows 的独立版 yt-dlp 会启动子进程，只停止本次下载的进程树。
            if (process.platform === 'win32') {
                const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
                    ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                killer.once('error', () => proc.kill());
                killer.once('exit', code => { if (code && proc.exitCode === null) proc.kill(); });
            } else proc.kill();
        };
        signal?.addEventListener('abort', stop, { once: true });
        if (input) {
            proc.stdin.on('error', () => {}); // 进程提前退出由 close 报错
            proc.stdin.end(input, 'utf8');
        }
        proc.stdout.setEncoding?.('utf8');
        proc.stderr.setEncoding?.('utf8');
        proc.stdout.on('data', d => {
            const text = d.toString();
            stdout += text;
            if (onData) onData(text, 'stdout');
        });
        proc.stderr.on('data', d => {
            const text = d.toString();
            stderr += text;
            if (onData) onData(text, 'stderr');
        });
        proc.on('close', (code, termination) => {
            signal?.removeEventListener('abort', stop);
            if (signal?.aborted) return reject(new Error('已停止下载'));
            if (code === 0) {
                resolve({ stdout, stderr });
            } else {
                const err = new Error(code === null && termination
                    ? `yt-dlp 超时或被终止 (signal: ${termination}, timeout: ${timeout / 1000}s)。${stderr ? ' 详情: ' + stderr.slice(0, 300) : ''}`
                    : `yt-dlp 错误 (code ${code}): ${stderr.slice(-800) || '(无详细错误信息)'}`);
                err.stderr = stderr;
                reject(err);
            }
        });
        proc.on('error', () => {
            const installHint = process.platform === 'darwin'
                ? 'brew install yt-dlp'
                : process.platform === 'win32'
                    ? '请从 https://github.com/yt-dlp/yt-dlp/releases 下载 yt-dlp.exe，放到软件根目录的 yt-dlp 文件夹（如 <软件目录>\\yt-dlp\\yt-dlp.exe）'
                    : 'sudo apt install yt-dlp';
            const err = new Error(`yt-dlp 未安装或无法找到 (${ytdlpCmd})。${installHint}`);
            err.notInstalled = true;
            reject(err);
        });
    });
}

// 只在自动模式允许切换到直连，备用请求不携带浏览器会话。
// 分析与下载可能分别使用 Shorts 和 watch 地址，只短时记住同一视频的成功线路。
let lastYoutubeRoute;
function youtubeKey(url) {
    const u = new URL(url);
    const id = u.hostname === 'youtu.be' ? u.pathname.split('/')[1]
        : u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1];
    return /^[\w-]{11}$/.test(id || '') && !u.searchParams.has('list') ? id : null;
}

async function runYoutube(url, args, opts, netInfo) {
    // MP4 优先选兼容播放器的 AAC，仍允许没有 AAC 的视频使用其他音轨。
    const sort = args.indexOf('-S');
    const merge = args.indexOf('--merge-output-format');
    if (sort >= 0 && merge >= 0 && args[merge + 1] === 'mp4') args[sort + 1] += ',acodec:aac';
    const profile = JSON.stringify({ proxy: netInfo.proxy || '', cookies: netInfo.cookies || '' });
    const analyzing = args.includes('--dump-json');
    const dd = args.lastIndexOf('--');
    const cached = !analyzing && opts.reuseAnalyzed && dd >= 0 ? analyzed.get(url) : null;
    if (cached && cached.expires > Date.now() && (!cached.route?.profile || cached.route.profile === profile)) {
        const routeArgs = cached.route?.direct
            ? ['--ignore-config', '--proxy', '']
            : (cached.route?.isPublic ? publicRoute(netInfo).args : netInfo.args);
        try {
            return await spawnYtDlp([...routeArgs, ...args.slice(0, dd), '--load-info-json', '-'],
                { ...opts, input: cached.json, label: '(极速复用已解析流)' });
        } catch (e) {
            analyzed.delete(url);
            if (e.notInstalled || opts.signal?.aborted || /No space left|Permission denied|unable to open for writing/i.test(e.stderr)) throw e;
            // 临时签名过期时无感退回重新解析下载
        }
    }
    const id = youtubeKey(url);
    // 若参数已显式指定不支持 Cookie 的免 SABR 高清客户端（visionos / ios / android_vr），直接剥离 Cookie 避免被 yt-dlp 自动跳过该客户端
    const forceCookielessClient = args.some(a => /youtube:player_client=(?:visionos|ios|android_vr|mediaconnect)\b/i.test(String(a)));
    const initialRoute = (forceCookielessClient && netInfo.cookies)
        ? (() => { const r = publicRoute(netInfo); r.args.unshift('--ignore-config'); return r; })()
        : netInfo;
    const auto = netInfo.settings.proxy === 'auto' && !!netInfo.proxy;
    const direct = auto ? { ...netInfo, proxy: null, cookies: null, args: ['--ignore-config', '--proxy', ''] } : null;
    const preferred = direct && id && lastYoutubeRoute?.id === id &&
        lastYoutubeRoute.proxy === netInfo.proxy && lastYoutubeRoute.until > Date.now();
    const routes = preferred ? [direct, initialRoute] : [initialRoute];
    let firstCookieBlockedErr = null;
    for (let i = 0; i < routes.length; i++) {
        const route = routes[i];
        try {
            const result = await spawnYtDlp([...route.args, ...args], opts);
            if (route === direct && id) {
                lastYoutubeRoute = { id, proxy: netInfo.proxy, until: Date.now() + 300000 };
            }
            result.route = { profile, isPublic: !route.cookies, direct: route === direct };
            return result;
        } catch (err) {
            if (err.notInstalled || opts.signal?.aborted) throw err;
            const msg = err.stderr || '';
            const format = YT_FORMAT.test(msg);
            const blocked = /HTTP Error 40[13]|Sign in to confirm/i.test(msg);
            const cookieError = COOKIE_READ_RE.test(msg);
            const transport = TRANSPORT_RE.test(msg);
            // YouTube 带 Cookie 走 web 客户端时对刚下播回放（post_live）常误报 "This live event has ended"，剥离 Cookie 走 TV 客户端即可正常获取完整回放
            const liveEndedWithCookies = !!route.cookies && /This live event has ended|live event will begin shortly/i.test(msg);
            if (transport) _proxyCache = { at: 0, value: null };
            if (route === direct && lastYoutubeRoute?.id === id) lastYoutubeRoute = null;
            if (i === 0 && route.cookies && (format || blocked || cookieError || liveEndedWithCookies)) {
                firstCookieBlockedErr = { msg, format, blocked, cookieError, route };
            }
            if (i === 0 && (format || blocked || cookieError || transport || liveEndedWithCookies)) {
                if (preferred) continue;
                if (direct) {
                    routes.push(direct);
                    continue;
                }
                if (route.cookies && (format || cookieError || blocked || liveEndedWithCookies)) {
                    const anon = publicRoute(route);
                    anon.args.unshift('--ignore-config');
                    routes.push(anon);
                    continue;
                }
            }
            // 国内 VPN 自动代理场景：若「代理+Cookie」风控/格式失败、且「直连匿名」又被墙超时，补试「保留代理+去掉失效 Cookie」
            if (i === 1 && route === direct && netInfo.proxy && netInfo.cookies && firstCookieBlockedErr
                && !routes.some(r => r._proxyAnon)) {
                const proxyAnon = publicRoute(netInfo);
                proxyAnon.args.unshift('--ignore-config');
                proxyAnon._proxyAnon = true;
                routes.push(proxyAnon);
                continue;
            }
            if (format) {
                const wrapped = new Error('YouTube 未返回可用的音视频格式。请确认原视频可以播放，再检查下载页的代理和登录设置。');
                wrapped.stderr = msg;
                throw wrapped;
            }
            if (blocked || LOGIN_RE.test(msg)) {
                const wrapped = new Error('YouTube 要求登录或验证。请在浏览器确认视频能播放，再检查「网络与登录」中的代理和登录状态。');
                wrapped.stderr = msg;
                throw wrapped;
            }
            // 若直连超时但首次走代理是 Cookie 失效，优先报告真实的登录/风控提示而非误报 VPN 断连
            if (transport && route === direct && firstCookieBlockedErr) {
                const hint0 = explainYtDlpError(firstCookieBlockedErr.msg, firstCookieBlockedErr.route);
                if (hint0) {
                    const wrapped = new Error(hint0);
                    wrapped.stderr = firstCookieBlockedErr.msg;
                    throw wrapped;
                }
            }
            const hint = explainYtDlpError(msg, route);
            if (hint) {
                const wrapped = new Error(hint);
                wrapped.stderr = msg;
                throw wrapped;
            }
            err.message = maskProxyUrl(err.message).replace(/(?:https?|socks[45]h?):\/\/\S+/gi, '[链接]');
            throw err;
        }
    }
}

/** 带代理/登录参数运行；自动代理连不上时改直连再试一次；报错附中文提示 */
async function runWithNetwork(userArgs, opts = {}) {
    const dd = userArgs.lastIndexOf('--');
    const urls = dd >= 0 ? userArgs.slice(dd + 1) : [];
    const url = urls.length === 1 ? urls[0] : null;
    const fb = facebookUrl(url);
    const netInfo = await networkArgs(loadDownloadSettings(), urls, { forExecution: true });
    try {
        if (isYoutube(url)) return await runYoutube(url, userArgs, opts, netInfo);
        const analyzing = userArgs.includes('--dump-json');
        const cached = (fb || opts.reuseAnalyzed) ? analyzed.get(url) : null;
        // 缓存 profile 不含每次随机临时 Cookie 路径，改为稳定标识
        const profile = JSON.stringify({ proxy: netInfo.proxy || '', cookies: netInfo.cookies || '' });
        if (!analyzing && cached && cached.expires > Date.now() && (!cached.route?.profile || cached.route.profile === profile)) {
            const route = cached.route.isPublic ? publicRoute(netInfo) : netInfo;
            const args = cached.route.direct ? route.args.slice(2) : route.args;
            try {
                return await spawnYtDlp([...args, ...userArgs.slice(0, dd), '--load-info-json', '-'],
                    { ...opts, input: cached.json, label: '(复用已解析格式)' });
            } catch (e) {
                analyzed.delete(url);
                if (e.notInstalled || opts.signal?.aborted || /No space left|Permission denied|unable to open for writing/i.test(e.stderr)) throw e;
                // 临时地址到期，重新从原帖解析。
            }
        }
        if (analyzing && fb) analyzed.delete(url);
        // 小组帖登录版与公开版的媒体字段不同。先试公开原帖，私密帖仍按用户设置登录。
        const routes = [netInfo];
        if (fb && netInfo.cookies && FB_POST.test(fb.pathname)) routes.unshift(publicRoute(netInfo));
        let last;
        for (let i = 0; i < routes.length; i++) {
            const route = routes[i];
            try {
                const result = await spawnYtDlp([...route.args, ...userArgs], opts);
                result.route = { profile, isPublic: !route.cookies, direct: !!netInfo.proxy && !route.proxy };
                return result;
            } catch (e) {
                if (e.notInstalled || opts.signal?.aborted) throw e;
                const msg = e.stderr || '';
                const missing = fb && FB_MISSING.test(msg);
                const denied = /HTTP Error 40[13]|only available for registered users/i.test(msg) || LOGIN_RE.test(msg);
                if (TRANSPORT_RE.test(msg)) _proxyCache = { at: 0, value: null };
                last = e;
                if (!missing && !denied && !TRANSPORT_RE.test(msg) && !COOKIE_READ_RE.test(msg)) break;
                if (i + 1 < routes.length) continue;
                if (fb && route.cookies && routes.length === 1 && (missing || COOKIE_READ_RE.test(msg))) {
                    routes.push(publicRoute(route));
                    continue;
                }
                if (route.proxy && netInfo.settings.proxy === 'auto' && (TRANSPORT_RE.test(msg) || (route.cookies && denied && !missing))) {
                    routes.push({ ...route, proxy: null, args: route.args.slice(2) });
                    continue;
                }
                if (missing && !/requires? authentication|only available for registered users/i.test(msg)) {
                    throw new Error('Facebook 没有返回可下载的视频。请确认原帖仍能播放，小组视频请使用完整帖子链接。');
                }
                const hint = explainYtDlpError(msg, route);
                if (hint) {
                    const wrapped = new Error(hint);
                    wrapped.stderr = msg;
                    throw wrapped;
                }
            }
        }
        if (last?.message) last.message = maskProxyUrl(last.message).replace(/(?:https?|socks[45]h?):\/\/\S+/gi, '[链接]');
        throw last;
    } finally {
        netInfo.cleanup?.();
    }
}

function runYtDlp(userArgs, timeout = 600000) {
    return runWithNetwork(userArgs, { timeout });
}

/**
 * 运行 yt-dlp 并实时回调输出（用于进度显示）
 */
function runYtDlpWithProgress(userArgs, { onData, timeout = 600000 } = {}) {
    return runWithNetwork(userArgs, { onData, timeout, label: '(progress)' });
}



function extractAvailableHeights(info) {
    if (!Array.isArray(info?.formats)) return [];
    const set = new Set();
    for (const f of info.formats) {
        if (!f || f.vcodec === 'none') continue;
        const shortSide = Math.min(Number(f.width) || Infinity, Number(f.height) || Infinity);
        const h = Number.isFinite(shortSide) && shortSide > 0 ? shortSide : (Number(f.height) || 0);
        if (h >= 240) set.add(Math.round(h));
    }
    return [...set].sort((a, b) => b - a);
}

/** 从解析的 formats 计算各主流画质档的帧率与预估文件体积（零额外网络请求） */
function extractQualityOptions(info) {
    if (!Array.isArray(info?.formats) || !info.formats.length) return [];
    const duration = Number(info.duration) || 0;
    const estBytes = (f, bitrateKey = 'tbr') => {
        if (Number(f?.filesize) > 0) return Number(f.filesize);
        if (Number(f?.filesize_approx) > 0) return Number(f.filesize_approx);
        const br = Number(f?.[bitrateKey]) || Number(f?.tbr) || 0;
        return br > 0 && duration > 0 ? Math.round((br * 1000 / 8) * duration) : 0;
    };
    // 找最佳纯音轨体积用于加上分离视频流体积
    let bestAudioBytes = 0;
    for (const f of info.formats) {
        if (f && f.vcodec === 'none' && f.acodec && f.acodec !== 'none') {
            const b = estBytes(f, 'abr');
            if (b > bestAudioBytes) bestAudioBytes = b;
        }
    }
    const tiers = [2160, 1440, 1080, 720, 480, 360];
    const bucketMap = new Map();
    for (const f of info.formats) {
        if (!f || !f.vcodec || f.vcodec === 'none') continue;
        const shortSide = Math.min(Number(f.width) || Infinity, Number(f.height) || Infinity);
        const h = Number.isFinite(shortSide) && shortSide > 0 ? shortSide : (Number(f.height) || 0);
        if (h < 240) continue;
        const tier = tiers.find(t => Math.abs(h - t) <= Math.max(40, t * 0.12));
        if (!tier) continue;
        const hasAudio = f.acodec && f.acodec !== 'none';
        const vBytes = estBytes(f, 'vbr');
        const totalBytes = vBytes > 0 ? vBytes + (hasAudio ? 0 : bestAudioBytes) : 0;
        const fps = Math.round(Number(f.fps) || 0);
        const isH264 = /^avc1|h264/i.test(String(f.vcodec || ''));
        const prev = bucketMap.get(tier);
        // 优先取更兼容 H.264 或更高帧率/有明确体积信息的条目
        const score = (isH264 ? 4 : 0) + (totalBytes > 0 ? 2 : 0) + (fps >= 50 ? 1 : 0);
        if (!prev || score > prev._score) {
            bucketMap.set(tier, { value: `${tier}p`, height: tier, fps, bytes: totalBytes, _score: score });
        }
    }
    return tiers
        .filter(t => bucketMap.has(t))
        .map(t => {
            const { value, height, fps, bytes } = bucketMap.get(t);
            return { value, height, fps, bytes };
        });
}

function pickThumbnail(info) {
    if (info?.thumbnail) return info.thumbnail;
    if (Array.isArray(info?.thumbnails) && info.thumbnails.length) {
        const last = info.thumbnails[info.thumbnails.length - 1];
        return last?.url || '';
    }
    return '';
}

function extractSingleVideoUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        if (!isYoutube(u.href)) return '';
        const list = u.searchParams.get('list');
        if (!list) return '';
        const isWatchWithV = u.pathname === '/watch' && !!u.searchParams.get('v');
        const isShortHost = /(^|\.)youtu\.be$/i.test(u.hostname) && u.pathname.length > 1;
        if (!isWatchWithV && !isShortHost) return '';
        const clean = new URL(u.href);
        clean.searchParams.delete('list');
        clean.searchParams.delete('index');
        clean.searchParams.delete('start_radio');
        clean.searchParams.delete('pp');
        return clean.href;
    } catch {
        return '';
    }
}

/** 清洗 YouTube 自动电台 Mix（list=RD...）或强制单视频模式，并先拆解跳转链/清理追踪参数 */
function normalizeAnalyzeUrl(rawUrl, { singleOnly = false } = {}) {
    const raw = unwrapAndCleanUrl(rawUrl);
    const singleUrl = extractSingleVideoUrl(raw);
    if (!singleUrl) return raw;
    if (singleOnly) return singleUrl;
    try {
        const list = new URL(raw).searchParams.get('list') || '';
        if (/^(RD|LL|WL)/i.test(list)) return singleUrl;
    } catch { }
    return raw;
}

function normalizeLimitRate(raw) {
    const s = String(raw || '').trim().toUpperCase();
    if (!s || s === '0' || s === 'NONE' || s === 'UNLIMITED') return '';
    if (/^\d+(?:\.\d+)?[KM]$/.test(s)) return s;
    const n = Number(s);
    if (Number.isFinite(n) && n > 0) return `${n}M`;
    return '';
}

const AUDIO_LANG_LABELS = {
    'zh': '中文',
    'zh-hans': '简体中文',
    'zh-cn': '简体中文',
    'zh-hant': '繁体中文',
    'zh-tw': '繁体中文',
    'zh-hk': '粤语/繁中',
    'en': '英语',
    'en-us': '英语 (美)',
    'en-gb': '英语 (英)',
    'pt': '葡萄牙语',
    'pt-br': '葡萄牙语 (巴)',
    'es': '西班牙语',
    'es-419': '西班牙语 (拉美)',
    'ja': '日语',
    'ko': '韩语',
    'fr': '法语',
    'de': '德语',
    'hi': '印地语',
    'ar': '阿拉伯语',
    'ru': '俄语',
    'it': '意大利语',
    'id': '印尼语',
    'vi': '越南语',
    'th': '泰语',
};

function labelForAudioLang(lang) {
    const raw = String(lang || '').trim();
    if (!raw) return '默认音轨';
    const low = raw.toLowerCase();
    if (AUDIO_LANG_LABELS[low]) return AUDIO_LANG_LABELS[low];
    const base = low.split('-')[0];
    return AUDIO_LANG_LABELS[base] || raw.toUpperCase();
}

/** 从解析的 formats 提取全部多语种音轨（识别原声 vs AI 自动配音，零额外网络请求） */
function extractAudioTracks(info) {
    if (!Array.isArray(info?.formats) || !info.formats.length) return [];
    const byKey = new Map();
    for (const f of info.formats) {
        if (!f || f.vcodec !== 'none' || !f.acodec || f.acodec === 'none') continue;
        const lang = String(f.language || '').trim();
        if (!lang) continue;
        const note = String(f.format_note || '');
        const isDubbed = /dubbed|auto[- ]?dub/i.test(note);
        const isOriginal = !isDubbed && (/original/i.test(note) || Number(f.language_preference) > 0 || !!f.audio_track?.original);
        const key = `${lang.toLowerCase()}|${isOriginal ? 'orig' : isDubbed ? 'dub' : 'std'}`;
        const br = Number(f.abr) || Number(f.tbr) || 0;
        const isAac = /^mp4a|aac/i.test(String(f.acodec || ''));
        const score = br + (isAac ? 500 : 0);
        const prev = byKey.get(key);
        if (!prev || score > prev._score) {
            const baseLabel = labelForAudioLang(lang);
            const tag = isOriginal ? '原声' : (isDubbed ? '配音' : '');
            byKey.set(key, {
                lang,
                label: tag ? `${baseLabel}（${tag}）` : baseLabel,
                original: isOriginal,
                dubbed: isDubbed,
                format_id: String(f.format_id || ''),
                _score: score,
            });
        }
    }
    const tracks = [...byKey.values()]
        .sort((a, b) => (b.original ? 1 : 0) - (a.original ? 1 : 0) || (a.dubbed ? 1 : 0) - (b.dubbed ? 1 : 0) || a.lang.localeCompare(b.lang))
        .map(({ _score, ...rest }) => rest);
    // 只有包含多语种/配音音轨（>=2 条）时才暴露给 UI，避免单音轨视频增加干扰
    const distinctLangs = new Set(tracks.map(t => t.lang.toLowerCase()));
    return (tracks.length >= 2 && (distinctLangs.size >= 2 || tracks.some(t => t.dubbed))) ? tracks : [];
}

/** 从解析结果提取官方章节（零额外网络请求） */
function extractChapters(info) {
    if (!Array.isArray(info?.chapters) || !info.chapters.length) return [];
    const out = [];
    for (let i = 0; i < info.chapters.length; i++) {
        const c = info.chapters[i];
        const start = Math.max(0, Number(c?.start_time) || 0);
        const end = Math.max(0, Number(c?.end_time) || 0);
        if (end <= start) continue;
        out.push({
            index: out.length + 1,
            start: Math.round(start * 10) / 10,
            end: Math.round(end * 10) / 10,
            title: String(c?.title || `章节 ${out.length + 1}`).trim(),
        });
    }
    return out;
}

const WIN_RESERVED_NAMES = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/** 净化子文件夹名（防止 Windows 非法字符、保留设备名与超长路径） */
function sanitizeSubfolderName(raw) {
    let cleaned = String(raw || '')
        .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^[.\s-]+|[.\s-]+$/g, '')
        .slice(0, 48)
        .trim();
    while (cleaned && Buffer.byteLength(cleaned, 'utf8') > 64) {
        cleaned = cleaned.slice(0, -1).trim();
    }
    if (WIN_RESERVED_NAMES.test(cleaned)) cleaned = `${cleaned}_dir`;
    return cleaned;
}

/** 将片段起止时间转为 Windows 安全文件名后缀（防同一视频多段/多章节互相覆盖） */
function formatSectionFilenameTag(sectionStart, sectionEnd) {
    const s = normalizeTimestamp(sectionStart);
    const e = normalizeTimestamp(sectionEnd);
    if (!s && !e) return '';
    const fmt = v => String(v || '0').replace(/:/g, '_').replace(/[^0-9a-zA-Z._-]/g, '');
    return `${fmt(s || '0')}-${fmt(e || 'end')}`;
}

/** 将 SRT 字幕转为干净可读的纯文本（去除序号、时间轴、标签与 YouTube 自动字幕重复滚动行） */
function srtToPlainText(srtContent) {
    const lines = String(srtContent || '').replace(/^\uFEFF/, '').split(/\r?\n/);
    const result = [];
    let last = '';
    for (const raw of lines) {
        const t = raw.trim();
        if (!t) continue;
        if (/^\d+$/.test(t)) continue;
        if (/^\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}/.test(t)) continue;
        if (/^WEBVTT/i.test(t) || /^Kind:|^Language:/i.test(t)) continue;
        const clean = t
            .replace(/<[^>]+>/g, '')
            .replace(/\{\\[^}]*\}/g, '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/\s+/g, ' ')
            .trim();
        if (!clean || clean === last) continue;
        result.push(clean);
        last = clean;
    }
    return result.join('\n') + (result.length ? '\n' : '');
}

/** 构造音轨选择表达式（防 YouTube 自动 AI 配音、支持指定语种或指定音轨 ID） */
function buildFormatSelector({ audioOnly = false, isYt = false, audioLang = 'default', audioFormatId = '' } = {}) {
    const fid = String(audioFormatId || '').trim();
    if (fid && /^[a-zA-Z0-9._-]+$/.test(fid)) {
        return audioOnly ? `${fid}/bestaudio/best` : `bv*+${fid}/bv*+ba/b`;
    }
    const lang = String(audioLang || 'default').trim();
    if (!lang || lang === 'default') {
        return audioOnly ? 'bestaudio/best' : 'bv*+ba/b';
    }
    if (lang === 'original') {
        if (!isYt) return audioOnly ? 'bestaudio/best' : 'bv*+ba/b';
        return audioOnly
            ? 'ba[format_note*=original]/ba[language_preference>=1]/ba[format_note!*=?dubbed]/bestaudio/best'
            : 'bv*+ba[format_note*=original]/bv*+ba[language_preference>=1]/bv*+ba[format_note!*=?dubbed]/bv*+ba/b';
    }
    if (/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(lang)) {
        const base = lang.split('-')[0].toLowerCase();
        if (base !== lang.toLowerCase()) {
            return audioOnly
                ? `ba[language^=${lang}]/ba[language^=${base}]/bestaudio/best`
                : `bv*+ba[language^=${lang}]/bv*+ba[language^=${base}]/bv*+ba/b`;
        }
        return audioOnly
            ? `ba[language^=${base}]/bestaudio/best`
            : `bv*+ba[language^=${base}]/bv*+ba/b`;
    }
    return audioOnly ? 'bestaudio/best' : 'bv*+ba/b';
}

function buildSponsorBlockArgs(mode, isYt) {
    if (!isYt) return [];
    const m = String(mode || '').trim();
    if (m === 'remove_sponsor') return ['--sponsorblock-remove', 'sponsor'];
    if (m === 'remove_all') return ['--sponsorblock-remove', 'sponsor,selfpromo,interaction,intro,outro'];
    if (m === 'mark') return ['--sponsorblock-mark', 'sponsor,selfpromo'];
    return [];
}

function resolveSubLangs(subLang) {
    const s = String(subLang || 'zh-Hans').trim();
    if (s === 'auto' || s === 'bilingual' || s === 'zh-Hans,en') return 'zh-Hans,en';
    if (s === 'all') return 'all';
    return s;
}

// 实测 yt-dlp 2026.11+：在默认直连（不使用 VPN）与代理下，visionos/tv_embedded 均免登录高速直出 1080p/2K/4K 分离流（约 6.6s，比 mediaconnect 快 30%+）；
// 旧版 android_vr 在直连下仅返回单条 360p (itag=18)，且携带 YouTube 登录 Cookie 时 Web 客户端受 SABR 限制也常仅返回 360p。
const YT_FALLBACK_CLIENT_ARGS = ['--extractor-args', 'youtube:player_client=visionos,tv_embedded'];
const YT_FALLBACK_CLIENT_ARGS_2 = ['--extractor-args', 'youtube:player_client=ios,mweb,web_embedded'];
const YT_CLIENT_RETRYABLE_RE = /HTTP Error 40[13]|YouTube 未返回|YouTube 要求登录|Requested format|Only images are available|This live event has ended|尚未开播的直播|nsig|Unable to extract|Failed to extract|Sign in to confirm|page needs to be reloaded|try again later|po_token|SABR|连不上该网站|Failed to connect|timed? ?out|Connection (?:reset|aborted|refused)|TransportError/i;

/** 检测 YouTube 解析结果中真实可播的直链、含音轨 HLS 与 fMP4 DASH 分片最高分辨率 */
function inspectYoutubePlayableHeights(info) {
    if (!info || info.entries || !Array.isArray(info.formats) || info.live_status === 'is_upcoming') {
        return { hasFormatsList: false, hasFormats: false, maxDirectHeight: 0, maxHlsMuxedHeight: 0, maxDashSegHeight: 0, maxPlayableHeight: 0, maxAnyHeight: 0 };
    }
    const formats = info.formats;
    const withUrl = formats.filter(f => f && !f.has_drm && (
        (typeof f.url === 'string' && /^https?:\/\//i.test(f.url))
        || (Array.isArray(f.fragments) && f.fragments.length > 0 && typeof f.fragments[0]?.url === 'string')
    ));
    if (!withUrl.length) {
        return { hasFormatsList: true, hasFormats: false, maxDirectHeight: 0, maxHlsMuxedHeight: 0, maxDashSegHeight: 0, maxPlayableHeight: 0, maxAnyHeight: 0 };
    }
    const hasDirectAudio = withUrl.some(f => {
        const proto = String(f.protocol || '').toLowerCase();
        if (proto.includes('m3u8') || proto.includes('dash') || proto === 'mhtml' || /\.m3u8(?:$|\?)/i.test(String(f.url || ''))) return false;
        return f.vcodec === 'none' && f.acodec && f.acodec !== 'none';
    });
    const hasHlsAudio = withUrl.some(f => {
        const proto = String(f.protocol || '').toLowerCase();
        return (proto.includes('m3u8') || /\.m3u8(?:$|\?)/i.test(String(f.url || ''))) && f.vcodec === 'none' && f.acodec && f.acodec !== 'none';
    });
    const hasDashAudio = withUrl.some(f => {
        const proto = String(f.protocol || '').toLowerCase();
        const ext = String(f.ext || '').toLowerCase();
        return proto.includes('dash') && (ext === 'm4a' || ext === 'mp4')
            && Array.isArray(f.fragments) && f.fragments.length > 0
            && f.vcodec === 'none' && f.acodec && f.acodec !== 'none';
    });
    let maxDirectHeight = 0;
    let maxHlsMuxedHeight = 0;
    let maxDashSegHeight = 0;
    let maxAnyHeight = 0;
    for (const f of withUrl) {
        const ext = String(f.ext || '').toLowerCase();
        const proto = String(f.protocol || '').toLowerCase();
        const vcodec = f.vcodec == null ? '' : String(f.vcodec).toLowerCase();
        const acodec = f.acodec == null ? '' : String(f.acodec).toLowerCase();
        if (vcodec === 'none' || ext === 'mhtml' || proto === 'mhtml') continue;
        const w = Number(f.width) || 0;
        const hRaw = Number(f.height) || 0;
        const h = (w > 0 && hRaw > 0) ? Math.round(Math.min(w, hRaw)) : Math.round(hRaw);
        if (!(h > 0)) continue;
        if (h > maxAnyHeight) maxAnyHeight = h;
        const isHls = proto.includes('m3u8') || /\.m3u8(?:$|\?)/i.test(String(f.url || ''));
        const hasAudio = acodec !== '' && acodec !== 'none';
        if (isHls) {
            if ((hasAudio || hasHlsAudio) && h > maxHlsMuxedHeight) maxHlsMuxedHeight = h;
        } else if (proto.includes('dash')) {
            if (ext === 'mp4' && Array.isArray(f.fragments) && f.fragments.length > 0 && (hasAudio || hasDashAudio || hasDirectAudio) && h > maxDashSegHeight) {
                maxDashSegHeight = h;
            }
        } else if (proto === '' || proto === 'https' || proto === 'http') {
            if ((hasAudio || hasDirectAudio) && h > maxDirectHeight) maxDirectHeight = h;
        }
    }
    const maxPlayableHeight = Math.max(maxDirectHeight, maxHlsMuxedHeight, maxDashSegHeight);
    return { hasFormatsList: true, hasFormats: maxAnyHeight > 0, maxDirectHeight, maxHlsMuxedHeight, maxDashSegHeight, maxPlayableHeight, maxAnyHeight };
}

function needsYoutubeHdUpgrade(info) {
    const caps = inspectYoutubePlayableHeights(info);
    if (!caps.hasFormatsList) return false;
    if (info?.is_live || info?.live_status === 'is_live') {
        return Math.max(caps.maxDirectHeight, caps.maxHlsMuxedHeight) <= 480;
    }
    // 若已登录 Web 客户端受 SABR 限制返回 0 条可播流（仅 mhtml 预览图）或最高可播流 <= 480p，均自动触发免 SABR 客户端提档
    return caps.maxPlayableHeight <= 480;
}

/**
 * YouTube 低清（如 Cookie 触发 Web SABR 锁 360p itag=18 或单客户端降级）自动无感提档：
 * 剥离非必需 Cookie 切换免登录高清客户端组（visionos/tv_embedded/mediaconnect → web_embedded），
 * 若获得更高分辨率流则无缝替换；若视频确属私密/会员专属导致免登录失败，则安全保留原已认证结果。
 */
async function tryUpgradeYoutubeHdInfo(targetUrl, baseInfo, baseRoute, netSnapshot, buildArgs) {
    if (!isYoutube(targetUrl) || !needsYoutubeHdUpgrade(baseInfo)) {
        return { info: baseInfo, route: baseRoute ? { ...baseRoute, hdProbed: true } : { isPublic: true, direct: false, hdProbed: true } };
    }
    let bestInfo = baseInfo;
    let bestCaps = inspectYoutubePlayableHeights(baseInfo);
    let bestRoute = baseRoute || { isPublic: true, direct: false };
    const effectiveProxy = (!baseRoute?.direct && netSnapshot?.proxy) ? netSnapshot.proxy : '';
    const anonPrefix = effectiveProxy ? ['--ignore-config', '--proxy', effectiveProxy] : ['--ignore-config', '--proxy', ''];

    const probeOnce = async (extraArgs, label) => {
        try {
            const r = await spawnYtDlp([...anonPrefix, '--socket-timeout', '12', ...buildArgs(extraArgs)], { timeout: 45000, label });
            const firstLine = String(r.stdout || '').trim().split('\n').find(l => l.trim());
            if (!firstLine) return null;
            const parsed = JSON.parse(firstLine);
            return (parsed && !parsed.entries) ? parsed : null;
        } catch {
            return null;
        }
    };

    const cand1 = await probeOnce([...YT_FALLBACK_CLIENT_ARGS], '(YouTube 高清提档 1)');
    if (cand1) {
        const caps1 = inspectYoutubePlayableHeights(cand1);
        if (caps1.maxDirectHeight > bestCaps.maxDirectHeight
            || (caps1.maxDirectHeight === bestCaps.maxDirectHeight && caps1.maxPlayableHeight > bestCaps.maxPlayableHeight)) {
            bestInfo = cand1;
            bestCaps = caps1;
            bestRoute = { ...bestRoute, isPublic: true, hdUpgraded: true };
        }
    }

    if (bestCaps.maxPlayableHeight <= 480) {
        const cand2 = await probeOnce([...YT_FALLBACK_CLIENT_ARGS_2, '--force-ipv4'], '(YouTube 高清提档 2)');
        if (cand2) {
            const caps2 = inspectYoutubePlayableHeights(cand2);
            if (caps2.maxDirectHeight > bestCaps.maxDirectHeight
                || (caps2.maxDirectHeight === bestCaps.maxDirectHeight && caps2.maxPlayableHeight > bestCaps.maxPlayableHeight)) {
                bestInfo = cand2;
                bestCaps = caps2;
                bestRoute = { ...bestRoute, isPublic: true, hdUpgraded: true };
            }
        }
    }

    return { info: bestInfo, route: { ...bestRoute, hdProbed: true } };
}

function getEmbedHelper() {
    return require('./instagramEmbed');
}

async function resolveFbShareIfNeeded(rawUrl, enabled) {
    if (!enabled) return rawUrl;
    const helper = getEmbedHelper();
    if (!helper.isFacebookShareUrl(rawUrl)) return rawUrl;
    const fn = module.exports._resolveFacebookShareUrl || helper.resolveFacebookShareUrl;
    try {
        const netInfo = await networkArgs(loadDownloadSettings(), [rawUrl]);
        const expanded = await fn(rawUrl, { proxy: netInfo.proxy || '' });
        return expanded || rawUrl;
    } catch {
        return rawUrl;
    }
}

async function tryInstagramAnonymousEmbed(rawUrl) {
    const helper = getEmbedHelper();
    const fn = module.exports._fetchInstagramEmbed || helper.fetchInstagramEmbed;
    try {
        const netInfo = await networkArgs(loadDownloadSettings(), [rawUrl]);
        return await fn(rawUrl, { proxy: netInfo.proxy || '' });
    } catch {
        return null;
    }
}

/** 分析视频链接（默认限制大频道/大歌单前 50 条防卡死，自动清洗 YouTube Mix 电台参数，支持三站公开视频免登录兜底） */
async function analyzeVideo(url, options = {}) {
    const maxEntries = options.maxEntries !== undefined ? Math.max(0, parseInt(options.maxEntries, 10) || 0) : 50;
    let targetUrl = normalizeAnalyzeUrl(url, { singleOnly: !!options.singleOnly });
    targetUrl = assertSafeExternalHttpUrl(targetUrl);
    targetUrl = await resolveFbShareIfNeeded(targetUrl, !!options.clientFallback);
    targetUrl = assertSafeExternalHttpUrl(targetUrl);
    const singleVideoUrl = options.singleOnly ? '' : extractSingleVideoUrl(targetUrl);
    const safeReferer = /^https?:\/\/[^\s]+$/i.test(String(options.referer || '').trim()) ? String(options.referer).trim() : '';
    const buildArgs = (extra = []) => {
        const a = ['--dump-json', '--flat-playlist', '--no-warnings'];
        if (maxEntries > 0) a.push('--playlist-end', String(maxEntries));
        if (options.forceIpv4) a.push('--force-ipv4');
        if (safeReferer) a.push('--referer', safeReferer);
        if (extra.length) a.push(...extra);
        a.push('--', targetUrl);
        return a;
    };

    let res;
    try {
        res = await runYtDlp(buildArgs(), 120000);
    } catch (err) {
        const raw = `${err?.stderr || ''}\n${err?.message || ''}`;
        // 1) YouTube 双梯队免登录客户端兜底（visionos/tv_embedded → ios/mweb/web_embedded）
        const canYtFallback = !!options.clientFallback && isYoutube(targetUrl)
            && YT_CLIENT_RETRYABLE_RE.test(raw);
        if (canYtFallback) {
            try {
                res = await runYtDlp(buildArgs([...YT_FALLBACK_CLIENT_ARGS, '--force-ipv4']), 90000);
            } catch (err2) {
                const raw2 = `${err2?.stderr || ''}\n${err2?.message || ''}`;
                if (YT_CLIENT_RETRYABLE_RE.test(raw2)) {
                    res = await runYtDlp(buildArgs([...YT_FALLBACK_CLIENT_ARGS_2, '--force-ipv4']), 90000);
                } else {
                    throw err2;
                }
            }
        } else if (options.clientFallback && detectPlatform(targetUrl) === 'instagram'
            && /login|要求登录|rate-limit|empty media|401|403/i.test(raw)) {
            // 2) Instagram 公开视频免登录 Embed 兜底（官方嵌入式页面直解）
            const embed = await tryInstagramAnonymousEmbed(targetUrl);
            if (embed && embed.video_url) {
                rememberIgEmbed(targetUrl, embed);
                return {
                    id: embed.id,
                    title: embed.title,
                    url: targetUrl,
                    webpage_url: targetUrl,
                    duration: embed.duration || 0,
                    thumbnail: embed.thumbnail || '',
                    uploader: embed.uploader || '',
                    platform: 'instagram',
                    available_heights: [],
                    quality_options: [],
                    audio_tracks: [],
                    chapters: [],
                    is_live: false,
                    live_status: '',
                    anonymous_embed: true,
                    is_playlist: false,
                };
            }
            throw err;
        } else {
            throw err;
        }
    }
    const { stdout, route } = res;

    // yt-dlp --flat-playlist 输出多行 JSON（播放列表）
    const lines = stdout.trim().split('\n').filter(l => l.trim());

    if (lines.length > 1) {
        // 播放列表
        let plTitle = '';
        let plUploader = '';
        const entries = lines.map(line => {
            try {
                const info = JSON.parse(line);
                if (!plTitle) plTitle = info.playlist_title || info.playlist || '';
                if (!plUploader) plUploader = info.playlist_uploader || info.playlist_channel || info.channel || info.uploader || '';
                const itemUrl = info.webpage_url || info.url || info.original_url;
                return {
                    id: info.id || '',
                    title: info.title || 'Unknown',
                    url: info.url || info.webpage_url || info.original_url,
                    webpage_url: itemUrl,
                    duration: info.duration || 0,
                    thumbnail: pickThumbnail(info),
                    uploader: info.uploader || info.channel || plUploader || '',
                    platform: detectPlatform(itemUrl || targetUrl),
                };
            } catch { return null; }
        }).filter(Boolean);
        return {
            title: plTitle || plUploader || '播放列表',
            uploader: plUploader,
            source_url: targetUrl,
            is_playlist: true,
            truncated: maxEntries > 0 && entries.length >= maxEntries,
            max_entries: maxEntries,
            single_video_url: singleVideoUrl,
            platform: detectPlatform(targetUrl),
            entries,
        };
    } else if (lines.length === 1) {
        const info = JSON.parse(lines[0]);
        if (info.entries) {
            // 播放列表 JSON
            const plUploader = info.uploader || info.channel || info.playlist_uploader || '';
            const entries = (info.entries || []).map(e => {
                const itemUrl = e.webpage_url || e.url;
                return {
                    id: e.id || '',
                    title: e.title || 'Unknown',
                    url: e.url || e.webpage_url,
                    webpage_url: itemUrl,
                    duration: e.duration || 0,
                    thumbnail: pickThumbnail(e),
                    uploader: e.uploader || e.channel || plUploader || '',
                    platform: detectPlatform(itemUrl || targetUrl),
                };
            });
            return {
                title: info.title || plUploader || '播放列表',
                uploader: plUploader,
                source_url: targetUrl,
                is_playlist: true,
                truncated: maxEntries > 0 && entries.length >= maxEntries,
                max_entries: maxEntries,
                single_video_url: singleVideoUrl,
                platform: detectPlatform(targetUrl),
                entries,
            };
        }
        let finalInfo = info;
        let finalRoute = route;
        if (options.clientFallback && isYoutube(targetUrl) && needsYoutubeHdUpgrade(finalInfo)) {
            const netSnap = await networkArgs(loadDownloadSettings(), [targetUrl], { forExecution: false });
            const upgraded = await tryUpgradeYoutubeHdInfo(targetUrl, finalInfo, finalRoute, netSnap, buildArgs);
            finalInfo = upgraded.info;
            finalRoute = upgraded.route;
        }
        // 小组帖编号不等于视频编号，保留原帖链接。
        rememberFacebook(targetUrl, finalInfo, finalRoute);
        const source = facebookUrl(targetUrl) ? targetUrl : (finalInfo.webpage_url || targetUrl);
        return {
            id: finalInfo.id || '',
            title: finalInfo.title || '未知',
            url: source,
            webpage_url: source,
            duration: finalInfo.duration || 0,
            thumbnail: pickThumbnail(finalInfo),
            uploader: finalInfo.uploader || finalInfo.channel || '',
            platform: detectPlatform(source),
            available_heights: extractAvailableHeights(finalInfo),
            quality_options: extractQualityOptions(finalInfo),
            audio_tracks: extractAudioTracks(finalInfo),
            chapters: extractChapters(finalInfo),
            is_live: !!finalInfo.is_live || finalInfo.live_status === 'is_live',
            live_status: finalInfo.live_status || '',
            is_playlist: false,
        };
    }

    throw new Error('无法解析视频信息');
}

/** 仅限主进程内部使用（在线播放器）：解析并返回完整媒体信息与成功线路，自动与下载缓存双向复用 */
async function resolvePlayableInfo(url, options = {}) {
    const maxEntries = options.maxEntries !== undefined ? Math.max(0, parseInt(options.maxEntries, 10) || 0) : 50;
    let targetUrl = normalizeAnalyzeUrl(url, { singleOnly: !!options.singleOnly });
    targetUrl = assertSafeExternalHttpUrl(targetUrl);
    targetUrl = await resolveFbShareIfNeeded(targetUrl, options.clientFallback !== false);
    targetUrl = assertSafeExternalHttpUrl(targetUrl);
    const singleVideoUrl = options.singleOnly ? '' : extractSingleVideoUrl(targetUrl);
    const safeReferer = /^https?:\/\/[^\s]+$/i.test(String(options.referer || '').trim()) ? String(options.referer).trim() : '';

    // 优先命中主进程短时缓存（避免从下载页切到在线播放或切画质时二次解析）
    if (!options.forceRefresh) {
        const netProbe = await networkArgs(loadDownloadSettings(), [targetUrl], { forExecution: false });
        const curProfile = JSON.stringify({ proxy: netProbe.proxy || '', cookies: netProbe.cookies || '' });
        const cached = analyzed.get(targetUrl);
        if (cached && cached.expires > Date.now() && (!cached.route?.profile || cached.route.profile === curProfile)) {
            try {
                const info = JSON.parse(cached.json);
                if (isYoutube(targetUrl) && options.clientFallback !== false && !cached.route?.hdProbed && needsYoutubeHdUpgrade(info)) {
                    analyzed.delete(targetUrl);
                } else {
                    const source = facebookUrl(targetUrl) ? targetUrl : (info.webpage_url || targetUrl);
                    return {
                        is_playlist: false,
                        info,
                        route: { ...cached.route, effectiveProxy: cached.route?.direct ? '' : (netProbe.proxy || '') },
                        igEmbed: null,
                        summary: {
                            id: info.id || '',
                            title: info.title || '未知',
                            url: source,
                            webpage_url: source,
                            duration: info.duration || 0,
                            thumbnail: pickThumbnail(info),
                            uploader: info.uploader || info.channel || '',
                            platform: detectPlatform(source),
                            available_heights: extractAvailableHeights(info),
                            quality_options: extractQualityOptions(info),
                            audio_tracks: extractAudioTracks(info),
                            chapters: extractChapters(info),
                            is_live: !!info.is_live || info.live_status === 'is_live',
                            live_status: info.live_status || '',
                            is_playlist: false,
                        },
                    };
                }
            } catch {
                analyzed.delete(targetUrl);
            }
        }
        const igCached = igEmbedCache.get(targetUrl);
        if (igCached && igCached.expires > Date.now() && igCached.embed?.video_url) {
            const embed = igCached.embed;
            return {
                is_playlist: false,
                info: null,
                route: { isPublic: true, direct: !netProbe.proxy, effectiveProxy: netProbe.proxy || '' },
                igEmbed: embed,
                summary: {
                    id: embed.id,
                    title: embed.title,
                    url: targetUrl,
                    webpage_url: targetUrl,
                    duration: embed.duration || 0,
                    thumbnail: embed.thumbnail || '',
                    uploader: embed.uploader || '',
                    platform: 'instagram',
                    available_heights: [],
                    quality_options: [],
                    audio_tracks: [],
                    chapters: [],
                    is_live: false,
                    live_status: '',
                    anonymous_embed: true,
                    is_playlist: false,
                },
            };
        }
    }

    const buildArgs = (extra = []) => {
        const a = ['--dump-json', '--flat-playlist', '--no-warnings', '--socket-timeout', '12'];
        if (maxEntries > 0) a.push('--playlist-end', String(maxEntries));
        if (options.forceIpv4) a.push('--force-ipv4');
        if (safeReferer) a.push('--referer', safeReferer);
        if (extra.length) a.push(...extra);
        a.push('--', targetUrl);
        return a;
    };

    const netSnapshot = await networkArgs(loadDownloadSettings(), [targetUrl], { forExecution: false });
    let res;
    try {
        res = await runYtDlp(buildArgs(), 45000);
    } catch (err) {
        const raw = `${err?.stderr || ''}\n${err?.message || ''}`;
        const canYtFallback = options.clientFallback !== false && isYoutube(targetUrl)
            && YT_CLIENT_RETRYABLE_RE.test(raw);
        if (canYtFallback) {
            try {
                res = await runYtDlp(buildArgs([...YT_FALLBACK_CLIENT_ARGS, '--force-ipv4']), 60000);
            } catch (err2) {
                const raw2 = `${err2?.stderr || ''}\n${err2?.message || ''}`;
                if (YT_CLIENT_RETRYABLE_RE.test(raw2)) {
                    res = await runYtDlp(buildArgs([...YT_FALLBACK_CLIENT_ARGS_2, '--force-ipv4']), 60000);
                } else {
                    throw err2;
                }
            }
        } else if (options.clientFallback !== false && detectPlatform(targetUrl) === 'instagram'
            && /login|要求登录|rate-limit|empty media|401|403/i.test(raw)) {
            const embed = await tryInstagramAnonymousEmbed(targetUrl);
            if (embed && embed.video_url) {
                rememberIgEmbed(targetUrl, embed);
                return {
                    is_playlist: false,
                    info: null,
                    route: { isPublic: true, direct: !netSnapshot.proxy, effectiveProxy: netSnapshot.proxy || '' },
                    igEmbed: embed,
                    summary: {
                        id: embed.id,
                        title: embed.title,
                        url: targetUrl,
                        webpage_url: targetUrl,
                        duration: embed.duration || 0,
                        thumbnail: embed.thumbnail || '',
                        uploader: embed.uploader || '',
                        platform: 'instagram',
                        available_heights: [],
                        quality_options: [],
                        audio_tracks: [],
                        chapters: [],
                        is_live: false,
                        live_status: '',
                        anonymous_embed: true,
                        is_playlist: false,
                    },
                };
            }
            throw err;
        } else {
            throw err;
        }
    }

    const { stdout, route } = res;
    const effectiveProxy = route?.direct ? '' : (netSnapshot.proxy || '');
    const lines = stdout.trim().split('\n').filter(l => l.trim());

    if (lines.length > 1) {
        let plTitle = '';
        let plUploader = '';
        const entries = lines.map(line => {
            try {
                const info = JSON.parse(line);
                if (!plTitle) plTitle = info.playlist_title || info.playlist || '';
                if (!plUploader) plUploader = info.playlist_uploader || info.playlist_channel || info.channel || info.uploader || '';
                const itemUrl = info.webpage_url || info.url || info.original_url;
                return {
                    id: info.id || '',
                    title: info.title || 'Unknown',
                    url: info.url || info.webpage_url || info.original_url,
                    webpage_url: itemUrl,
                    duration: info.duration || 0,
                    thumbnail: pickThumbnail(info),
                    uploader: info.uploader || info.channel || plUploader || '',
                    platform: detectPlatform(itemUrl || targetUrl),
                };
            } catch { return null; }
        }).filter(Boolean);
        return {
            is_playlist: true,
            title: plTitle || plUploader || '播放列表',
            uploader: plUploader,
            source_url: targetUrl,
            truncated: maxEntries > 0 && entries.length >= maxEntries,
            max_entries: maxEntries,
            single_video_url: singleVideoUrl,
            platform: detectPlatform(targetUrl),
            entries,
        };
    }

    if (lines.length === 1) {
        const info = JSON.parse(lines[0]);
        if (info.entries) {
            const plUploader = info.uploader || info.channel || info.playlist_uploader || '';
            const entries = (info.entries || []).map(e => {
                const itemUrl = e.webpage_url || e.url;
                return {
                    id: e.id || '',
                    title: e.title || 'Unknown',
                    url: e.url || e.webpage_url,
                    webpage_url: itemUrl,
                    duration: e.duration || 0,
                    thumbnail: pickThumbnail(e),
                    uploader: e.uploader || e.channel || plUploader || '',
                    platform: detectPlatform(itemUrl || targetUrl),
                };
            });
            return {
                is_playlist: true,
                title: info.title || plUploader || '播放列表',
                uploader: plUploader,
                source_url: targetUrl,
                truncated: maxEntries > 0 && entries.length >= maxEntries,
                max_entries: maxEntries,
                single_video_url: singleVideoUrl,
                platform: detectPlatform(targetUrl),
                entries,
            };
        }
        let finalInfo = info;
        let finalRoute = route;
        if (options.clientFallback !== false && isYoutube(targetUrl)) {
            if (needsYoutubeHdUpgrade(finalInfo)) {
                const upgraded = await tryUpgradeYoutubeHdInfo(targetUrl, finalInfo, finalRoute, netSnapshot, buildArgs);
                finalInfo = upgraded.info;
                finalRoute = upgraded.route;
            } else {
                finalRoute = { ...(finalRoute || { isPublic: true, direct: false }), hdProbed: true };
            }
        }
        const finalEffectiveProxy = finalRoute?.direct ? '' : (netSnapshot.proxy || '');
        rememberAnalyzedVideo(targetUrl, finalInfo, finalRoute);
        const source = facebookUrl(targetUrl) ? targetUrl : (finalInfo.webpage_url || targetUrl);
        return {
            is_playlist: false,
            info: finalInfo,
            route: { ...(finalRoute || { isPublic: true, direct: false }), effectiveProxy: finalEffectiveProxy },
            igEmbed: null,
            summary: {
                id: finalInfo.id || '',
                title: finalInfo.title || '未知',
                url: source,
                webpage_url: source,
                duration: finalInfo.duration || 0,
                thumbnail: pickThumbnail(finalInfo),
                uploader: finalInfo.uploader || finalInfo.channel || '',
                platform: detectPlatform(source),
                available_heights: extractAvailableHeights(finalInfo),
                quality_options: extractQualityOptions(finalInfo),
                audio_tracks: extractAudioTracks(finalInfo),
                chapters: extractChapters(finalInfo),
                is_live: !!finalInfo.is_live || finalInfo.live_status === 'is_live',
                live_status: finalInfo.live_status || '',
                is_playlist: false,
            },
        };
    }

    throw new Error('无法解析视频信息');
}

// 画质选择：用排序（-S res:N）代替硬过滤（height<=N）。
// res 取画面短边，竖屏 720×1280 也算 720p；没有正好的画质时自动退到最接近的可用画质，不再报“Requested format is not available”。
// 强制手机/微信兼容：分辨率排第一，再用格式筛选限定 H.264 视频 + AAC 音频（避免排序先看编码时误选 360p 老式合流格式 18）。
function strictH264Selector(selector) {
    const parts = String(selector || 'bv*+ba/b').split('/').filter(Boolean);
    const strict = [];
    for (const part of parts) {
        if (part.startsWith('bv*+')) {
            const audio = part.slice(4);
            const strictAudio = /^ba(?:\[|$)/.test(audio) ? audio.replace(/^ba/, 'ba[acodec^=mp4a]') : audio;
            strict.push(`bv*[vcodec^=avc]+${strictAudio}`);
        } else if (part === 'b') {
            strict.push('b[vcodec^=avc][acodec^=mp4a]');
        } else if (/^ba(?:\[|$)/.test(part)) {
            strict.push(part.replace(/^ba/, 'ba[acodec^=mp4a]'));
        }
    }
    return [...new Set([...strict, ...parts])].join('/');
}

function videoFormatArgs(quality, codecPref = 'h264', formatSelector = 'bv*+ba/b') {
    const h = quality && quality !== 'best' ? (parseInt(String(quality).replace('p', ''), 10) || 1080) : 0;
    const bestCodec = codecPref === 'best_codec';
    const strictH264 = codecPref === 'strict_h264';
    const sortExpr = bestCodec
        ? (h ? `res:${h}` : 'res')
        : strictH264
            ? (h ? `res:${h},vcodec:h264,acodec:aac` : 'res,vcodec:h264,acodec:aac')
            : (h ? `res:${h},vcodec:h264` : 'res,vcodec:h264');
    const selector = strictH264 ? strictH264Selector(formatSelector || 'bv*+ba/b') : (formatSelector || 'bv*+ba/b');
    return ['-f', selector, '-S', sortExpr];
}

function namingOutputArgs(outputDir, naming = 'title_id', { autoUploaderDir = false, sectionTag = '', customTitle = '' } = {}) {
    const prefix = autoUploaderDir ? '%(uploader,channel|未分类).32B/' : '';
    const extraDirLen = autoUploaderDir ? 34 : 0;
    const secSuffix = sectionTag ? ` (${sectionTag})` : '';
    const extraSecLen = Buffer.byteLength(secSuffix, 'utf8');
    const cleanCustom = customTitle ? sanitizeSubfolderName(customTitle) : '';

    if (cleanCustom && sectionTag) {
        const safeBase = cleanCustom.replace(/%/g, '');
        return [
            '-o', path.join(outputDir, `${prefix}${safeBase} [%(id)s]${secSuffix}.%(ext)s`),
            ...(process.platform === 'win32' ? ['--windows-filenames'] : []),
        ];
    }
    if (naming === 'id_only') {
        return [
            '-o', path.join(outputDir, `${prefix}%(id)s${secSuffix}.%(ext)s`),
            ...(process.platform === 'win32' ? ['--windows-filenames'] : []),
        ];
    }
    if (naming === 'uploader_title_id') {
        const bytes = Math.max(0, titleFileBytes(outputDir) - 24 - extraDirLen - extraSecLen);
        const tpl = bytes >= 12 ? `${prefix}%(uploader,channel|unknown).20B - %(title).${bytes}B [%(id)s]${secSuffix}.%(ext)s` : `${prefix}%(id)s${secSuffix}.%(ext)s`;
        return [
            '-o', path.join(outputDir, tpl),
            ...titleOutputArgs(outputDir).slice(2),
        ];
    }
    if (autoUploaderDir || sectionTag) {
        const bytes = Math.max(0, titleFileBytes(outputDir) - extraDirLen - extraSecLen);
        const tpl = bytes >= 12 ? `${prefix}%(title).${bytes}B [%(id)s]${secSuffix}.%(ext)s` : `${prefix}%(id)s${secSuffix}.%(ext)s`;
        return [
            '-o', path.join(outputDir, tpl),
            ...titleOutputArgs(outputDir).slice(2),
        ];
    }
    return titleOutputArgs(outputDir);
}

/** 读取已下载文件的真实时长（用于 Instagram 等解析阶段不返回时长的站点） */
function probeMediaDuration(filepath) {
    try {
        const mp = require('./mediaPaths');
        if (!filepath || mp.isUncOrDevicePath(filepath)) return 0;
        const resolved = path.resolve(filepath);
        const ffmpegDir = resolveFfmpegLocation();
        if (!ffmpegDir) return 0;
        const ffprobeExe = path.join(ffmpegDir, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
        if (!fs.existsSync(ffprobeExe)) return 0;
        const r = require('child_process').spawnSync(ffprobeExe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', '-i', resolved], { encoding: 'utf8', timeout: 8000, windowsHide: true });
        const sec = parseFloat(String(r.stdout || '').trim());
        return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 10) / 10 : 0;
    } catch {
        return 0;
    }
}

/** 强兼容模式后检：仅当实际下载的 MP4 视频/音轨非 H.264/AAC（如 4K VP9/AV1/Opus）时自动转成 100% 通用 H.264+AAC MP4 */
function ensureCompatibleMp4(filepath, emit) {
    return new Promise(resolve => {
        const mp = require('./mediaPaths');
        if (!filepath || mp.isUncOrDevicePath(filepath) || !/\.mp4$/i.test(filepath)) return resolve({ converted: false, filepath });
        const safeFile = path.resolve(filepath);
        if (!fs.existsSync(safeFile)) return resolve({ converted: false, filepath: safeFile });
        const ffmpegDir = resolveFfmpegLocation();
        if (!ffmpegDir) return resolve({ converted: false, filepath: safeFile });
        const ffprobeExe = path.join(ffmpegDir, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
        const ffmpegExe = path.join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
        if (!fs.existsSync(ffprobeExe) || !fs.existsSync(ffmpegExe)) return resolve({ converted: false, filepath: safeFile });

        const probe = spawn(ffprobeExe, [
            '-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt,bit_rate:format=duration,bit_rate',
            '-of', 'json', '-i', safeFile,
        ], { windowsHide: true, timeout: 15000 });
        let out = '';
        probe.stdout?.on('data', d => { out += d.toString(); });
        probe.on('error', () => resolve({ converted: false, filepath: safeFile }));
        probe.on('close', code => {
            if (code !== 0) return resolve({ converted: false, filepath: safeFile });
            let streams = [];
            let format = {};
            try { const parsed = JSON.parse(out); streams = parsed.streams || []; format = parsed.format || {}; } catch { return resolve({ converted: false, filepath: safeFile }); }
            const v = streams.find(s => s.codec_type === 'video' && s.codec_name !== 'mjpeg' && s.codec_name !== 'png');
            const a = streams.find(s => s.codec_type === 'audio');
            const vOk = !v || (v.codec_name === 'h264' && (!v.pix_fmt || /yuv420p/i.test(v.pix_fmt)));
            const aOk = !a || a.codec_name === 'aac';
            if (vOk && aOk) return resolve({ converted: false, filepath: safeFile });

            // 体积优先：H.264 码率封顶为原片视频码率的 85%（实测 VP9→H.264 不封顶会变成原片 1.8~2.3 倍）
            const srcSize = (() => { try { return fs.statSync(safeFile).size; } catch { return 0; } })();
            const dur = Number(format.duration) || 0;
            const audioBps = Number(a?.bit_rate) || 0;
            let videoBps = Number(v?.bit_rate) || 0;
            if (!videoBps && Number(format.bit_rate) > 0) videoBps = Math.max(0, Number(format.bit_rate) - audioBps);
            if (!videoBps && dur > 0 && srcSize > 0) videoBps = Math.max(0, Math.round((srcSize * 8) / dur) - audioBps);
            const capK = videoBps > 50000 ? Math.max(300, Math.round((videoBps / 1000) * 0.85)) : 0;

            const tmpOut = safeFile.replace(/\.mp4$/i, '.__compat__.mp4');
            if (typeof emit === 'function') {
                emit({ stage: 'postprocessing', percent: 97, message: '检测到非通用编码（如 AV1/VP9/Opus），正转为手机/微信 100% 兼容 H.264+AAC（体积不超过原视频）…' });
            }
            const args = [
                '-y', '-i', safeFile,
                '-c:v', vOk ? 'copy' : 'libx264',
                ...(vOk ? [] : [
                    '-preset', 'medium', '-crf', '23',
                    ...(capK ? ['-maxrate', `${capK}k`, '-bufsize', `${capK * 2}k`] : []),
                    '-pix_fmt', 'yuv420p', '-profile:v', 'high',
                ]),
                '-c:a', aOk ? 'copy' : 'aac',
                ...(aOk ? [] : ['-b:a', '128k', '-ar', '48000']),
                '-c:s', 'copy',
                '-movflags', '+faststart',
                tmpOut,
            ];
            const conv = spawn(ffmpegExe, args, { windowsHide: true, timeout: 1800000 });
            conv.on('error', () => { try { fs.unlinkSync(tmpOut); } catch { } resolve({ converted: false, filepath: safeFile }); });
            conv.on('close', c => {
                if (c === 0 && fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 1024) {
                    try {
                        fs.unlinkSync(safeFile);
                        fs.renameSync(tmpOut, safeFile);
                        return resolve({ converted: true, filepath: safeFile });
                    } catch { }
                }
                try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { }
                resolve({ converted: false, filepath: safeFile });
            });
        });
    });
}

/** 安全清理下载目录（含 1 层子目录）中残留的 .part / .ytdl / .temp.* 碎片文件（跳过 5 秒内刚修改的活跃文件） */
function cleanDownloadTempFiles(outputDir = '') {
    const mp = require('./mediaPaths');
    const dir = (typeof outputDir === 'string' && outputDir.trim())
        ? outputDir.trim()
        : require('./outputRoot').defaultOutputRoot();
    if (mp.isUncOrDevicePath(dir) || !fs.existsSync(dir)) return { removed_count: 0, freed_bytes: 0, dir };
    const tempRe = /\.(?:part|ytdl|part-Frag\d+|temp\.(?:mp4|mkv|webm|m4a|mp3))$/i;
    const now = Date.now();
    let removedCount = 0;
    let freedBytes = 0;

    const scanDir = (d, depth) => {
        let entries = [];
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const en of entries) {
            const full = path.join(d, en.name);
            if (en.isDirectory() && depth < 1) {
                scanDir(full, depth + 1);
                continue;
            }
            if (!en.isFile() || !tempRe.test(en.name)) continue;
            try {
                const st = fs.statSync(full);
                if (now - st.mtimeMs < 5000) continue; // 保护可能正在写入的活跃任务
                fs.unlinkSync(full);
                removedCount++;
                freedBytes += Number(st.size) || 0;
            } catch { }
        }
    };
    scanDir(dir, 0);
    return { removed_count: removedCount, freed_bytes: freedBytes, dir };
}

function resolveAria2c() {
    if (process.env.ARIA2C_PATH && fs.existsSync(process.env.ARIA2C_PATH)) return process.env.ARIA2C_PATH;
    const vendorBase = getVendorBase();
    const exeName = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c';
    const candidates = [
        path.join(vendorBase, 'aria2', exeName),
        path.join(__dirname, '..', '..', '..', 'runtime', 'aria2', exeName),
    ];
    return candidates.find(p => fs.existsSync(p)) || '';
}

function archiveFilePath() {
    return path.join(require('./settings').getBackendDir(), 'download_archive.txt');
}

function getArchiveStats(file = archiveFilePath()) {
    try {
        if (!fs.existsSync(file)) return { count: 0, path: file };
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(l => l.trim() && !l.startsWith('#'));
        return { count: lines.length, path: file };
    } catch {
        return { count: 0, path: file };
    }
}

function clearArchive(file = archiveFilePath()) {
    try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { }
    return { count: 0, path: file };
}

function normalizeTimestamp(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^inf$/i.test(s)) return 'inf';
    if (/^\d+(?:\.\d+)?$/.test(s)) return s;
    if (/^\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(s)) return s;
    return '';
}

function parseTimestampToSeconds(raw) {
    const norm = normalizeTimestamp(raw);
    if (!norm || norm === 'inf') return NaN;
    if (/^\d+(?:\.\d+)?$/.test(norm)) return parseFloat(norm);
    const parts = norm.split(':').map(Number);
    if (parts.some(n => !Number.isFinite(n))) return NaN;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return NaN;
}

/**
 * YouTube post_live（http_dash_segments，含 &live=1&hang=1&noclen=1）专属秒级片段截取：
 * yt-dlp 原生 --download-sections 会将无 &sq= 序号的母链直接交给外部 FFmpeg，触发 moov atom not found 崩溃；
 * 此处直接复用 streamPlayer 的内存 fMP4 分片拼接流按需拉取目标区间的数个分片并用内置 FFmpeg 无损精确封装。
 */
async function downloadDashSegmentsSection({
    cleanUrl, effectiveOutputDir, quality, audioOnly, ext, audioBitrate,
    audioLang, audioFormatId, sectionStart, sectionEnd, sectionTag,
    customTitle, forceIpv4, referer, signal, emit,
}) {
    const sp = require('./streamPlayer');
    const mp = require('./mediaPaths');
    const sess = await sp.resolvePlayerSession(cleanUrl, {
        quality: quality && quality !== 'best' ? quality : 'auto',
        audioFormatId: audioFormatId || '',
        audioLang: audioLang || 'original',
        singleOnly: true,
        forceIpv4: !!forceIpv4,
        referer: referer || '',
    });
    const rand = crypto.randomBytes(8).toString('hex');
    const cutTmpDir = require('./settings').getSecureTmpDir('dash_cut');
    const tmpV = path.join(cutTmpDir, `vk-dash-v-${rand}.mp4`);
    const tmpA = path.join(cutTmpDir, `vk-dash-a-${rand}.m4a`);
    try {
        if (!sess || sess.mode !== 'dash_segments' || (!sess.video_url && !sess.audio_url)) {
            return '';
        }
        const meta = sess.meta || {};
        emit({ stage: 'meta', title: meta.title || '', duration: meta.duration || 0, uploader: meta.uploader || '', thumbnail: meta.thumbnail || '' });

        const sRaw = parseTimestampToSeconds(sectionStart);
        const eRaw = parseTimestampToSeconds(sectionEnd);
        const totalDur = Number(meta.duration) || 0;
        const sSec = Number.isFinite(sRaw) && sRaw > 0 ? sRaw : 0;
        const eSec = (Number.isFinite(eRaw) && eRaw > sSec)
            ? (totalDur > 0 ? Math.min(totalDur, eRaw) : eRaw)
            : (totalDur > sSec ? totalDur : sSec + 30);
        const fragDur = Number(sess.frag_duration) > 0 ? Number(sess.frag_duration) : 5;
        const alignedStart = Math.floor(sSec / fragDur) * fragDur;
        const subOffset = Math.max(0, sSec - alignedStart);
        const clipDur = Math.max(0.5, eSec - sSec);
        const neededFrags = Math.min(2400, Math.max(1, Math.ceil((subOffset + clipDur) / fragDur) + 1));

        const pullTrackToTemp = async (baseUrl, destFile, pctBase, pctSpan) => {
            const sep = baseUrl.includes('?') ? '&' : '?';
            const reqUrl = alignedStart > 0.1 ? `${baseUrl}${sep}start=${alignedStart.toFixed(2)}` : baseUrl;
            const ctrl = new AbortController();
            const onAbort = () => { try { ctrl.abort(); } catch { } };
            signal?.addEventListener('abort', onAbort, { once: true });
            const fd = fs.openSync(destFile, 'wx', 0o600);
            try {
                const resp = await sp.handleStreamRequest(new Request(reqUrl, { signal: ctrl.signal }));
                if (!resp.ok || !resp.body) throw new Error(`分片流拉取失败 (HTTP ${resp.status})`);
                const reader = resp.body.getReader();
                let count = 0;
                while (true) {
                    if (signal?.aborted) throw new Error('已停止下载');
                    const { done, value } = await reader.read();
                    if (done) break;
                    const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
                    fs.writeSync(fd, buf);
                    count++;
                    const pct = Math.min(92, Math.round(pctBase + (Math.min(count, neededFrags) / neededFrags) * pctSpan));
                    emit({ stage: 'downloading', percent: pct, message: `正在高速拉取直播回放分片 (${Math.min(count, neededFrags)}/${neededFrags})…` });
                    if (count >= neededFrags) {
                        ctrl.abort();
                        try { await reader.cancel(); } catch { }
                        break;
                    }
                }
            } finally {
                signal?.removeEventListener('abort', onAbort);
                try { fs.closeSync(fd); } catch { }
            }
        };

        const needVideo = !audioOnly && !!sess.video_url;
        const needAudio = !!sess.audio_url;
        if (needVideo) await pullTrackToTemp(sess.video_url, tmpV, 8, needAudio ? 58 : 80);
        if (needAudio) await pullTrackToTemp(sess.audio_url, tmpA, needVideo ? 66 : 8, needVideo ? 24 : 80);

        const rawBaseTitle = String(customTitle || meta.title || meta.id || 'video')
            .replace(/(?:https?:\/\/|www\.)\S+|#\S+/gi, '')
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
            .replace(/\s+/g, ' ')
            .replace(/^[-.\s]+/, '')
            .trim()
            .slice(0, 56) || 'video';
        const safeId = String(meta.id || 'clip').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) || 'clip';
        const outExt = audioOnly
            ? (['mp3', 'm4a', 'wav', 'flac', 'opus'].includes(ext) ? ext : 'mp3')
            : (['mp4', 'mkv', 'mov'].includes(ext) ? ext : 'mp4');
        const outName = `${rawBaseTitle}${sectionTag ? ' ' + sectionTag : ''} [${safeId}].${outExt}`;
        const outPath = mp.assertSafeLocalPath(path.resolve(effectiveOutputDir, outName), '输出文件');
        if (!mp.isPathInsideDir(outPath, effectiveOutputDir)) throw new Error('输出文件路径越界');
        if (fs.existsSync(outPath)) {
            mp.assertRealPathInsideDir(outPath, effectiveOutputDir, { rejectSymlink: true });
        }

        emit({ stage: 'merging', percent: 95, message: '正在精确裁剪并无损封装片段…' });
        const ffDir = resolveFfmpegLocation();
        const ffmpegExe = (ffDir && fs.existsSync(path.join(ffDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')))
            ? path.join(ffDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
            : require('./ffmpeg').resolveCommand('ffmpeg');

        const ffArgs = ['-y', '-nostdin', '-loglevel', 'error'];
        if (needVideo) ffArgs.push('-ss', subOffset.toFixed(3), '-t', clipDur.toFixed(3), '-i', tmpV);
        if (needAudio) ffArgs.push('-ss', subOffset.toFixed(3), '-t', clipDur.toFixed(3), '-i', tmpA);
        if (needVideo && needAudio) ffArgs.push('-map', '0:v:0', '-map', '1:a:0');
        if (audioOnly) {
            const br = /^(320K|256K|192K|128K)$/i.test(String(audioBitrate)) ? String(audioBitrate).toLowerCase() : '192k';
            if (outExt === 'm4a') ffArgs.push('-vn', '-c:a', 'copy');
            else if (outExt === 'wav') ffArgs.push('-vn', '-c:a', 'pcm_s16le');
            else if (outExt === 'flac') ffArgs.push('-vn', '-c:a', 'flac');
            else if (outExt === 'opus') ffArgs.push('-vn', '-c:a', 'libopus', '-b:a', br);
            else ffArgs.push('-vn', '-c:a', 'libmp3lame', '-b:a', br);
        } else {
            ffArgs.push('-c', 'copy');
            if (outExt === 'mp4' || outExt === 'mov') ffArgs.push('-movflags', '+faststart');
        }
        ffArgs.push(outPath);

        await new Promise((resolve, reject) => {
            const proc = spawn(ffmpegExe, ffArgs, { windowsHide: true, timeout: 180000 });
            let errText = '';
            const killProc = () => { try { proc.kill('SIGKILL'); } catch { } };
            signal?.addEventListener('abort', killProc, { once: true });
            proc.stderr?.on('data', d => { errText += d.toString(); });
            proc.on('error', e => { signal?.removeEventListener('abort', killProc); reject(e); });
            proc.on('close', c => {
                signal?.removeEventListener('abort', killProc);
                if (signal?.aborted) return reject(new Error('已停止下载'));
                if (c === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) return resolve();
                reject(new Error(`片段封装失败: ${errText.slice(-300) || c}`));
            });
        });
        return outPath;
    } finally {
        if (sess?.token) { try { sp.closeSession(sess.token); } catch { } }
        try { if (fs.existsSync(tmpV)) fs.unlinkSync(tmpV); } catch { }
        try { if (fs.existsSync(tmpA)) fs.unlinkSync(tmpA); } catch { }
    }
}

function buildSectionArgs(sectionStart, sectionEnd, { forceKeyframes = true } = {}) {
    const s = normalizeTimestamp(sectionStart);
    const e = normalizeTimestamp(sectionEnd);
    if (!s && !e) return [];
    const range = `*${s || '0'}-${e || 'inf'}`;
    return forceKeyframes ? ['--download-sections', range, '--force-keyframes-at-cuts'] : ['--download-sections', range];
}

/** 直播录制被手动停止时，尝试用内置 FFmpeg 把已录 .part 无损封装成可播 MP4 */
function rescueLivePartFile(candidatePath) {
    return new Promise(resolve => {
        if (!candidatePath) return resolve('');
        const candidates = [
            candidatePath,
            `${candidatePath}.part`,
            candidatePath.replace(/\.[^.\\/]+$/, '.mp4.part'),
            candidatePath.replace(/\.[^.\\/]+$/, '.ts.part'),
        ];
        const found = candidates.find(p => {
            try { return p && fs.existsSync(p) && fs.statSync(p).size >= 16 * 1024; } catch { return false; }
        });
        if (!found) return resolve('');
        const outMp4 = found.replace(/\.part$/i, '').replace(/\.[^.\\/]+$/, '') + '.mp4';
        const finalOut = (found === outMp4) ? outMp4.replace(/\.mp4$/i, '_saved.mp4') : outMp4;
        const ffmpegDir = resolveFfmpegLocation();
        const ffmpegExe = ffmpegDir ? path.join(ffmpegDir, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg') : '';
        if (!ffmpegExe || !fs.existsSync(ffmpegExe)) {
            try {
                if (found.endsWith('.part')) {
                    fs.renameSync(found, finalOut);
                    return resolve(finalOut);
                }
                return resolve(found);
            } catch { return resolve(''); }
        }
        const proc = spawn(ffmpegExe, ['-y', '-i', found, '-c', 'copy', '-movflags', '+faststart', finalOut], {
            windowsHide: true,
            timeout: 120000,
        });
        proc.on('error', () => resolve(''));
        proc.on('close', code => {
            if (code === 0 && fs.existsSync(finalOut) && fs.statSync(finalOut).size >= 16 * 1024) {
                try { if (found !== finalOut && found.endsWith('.part')) fs.unlinkSync(found); } catch { }
                return resolve(finalOut);
            }
            resolve('');
        });
    });
}

function listSrtFilesInDir(dir) {
    try {
        return new Set(fs.readdirSync(dir).filter(n => /\.srt$/i.test(n)).map(n => path.join(dir, n)));
    } catch {
        return new Set();
    }
}

/** 单个任务下载（付费软件级实时进度、音轨防AI配音、纯字幕/软字幕、章节拆分、SponsorBlock、子文件夹归类、直播回录与多客户端抗风控） */
async function downloadTask(url, options = {}) {
    if (typeof url !== 'string' || !url.trim()) throw new Error('缺少视频链接');
    let cleanUrl = normalizeAnalyzeUrl(url, { singleOnly: true });
    cleanUrl = assertSafeExternalHttpUrl(cleanUrl);
    cleanUrl = await resolveFbShareIfNeeded(cleanUrl, true);
    cleanUrl = assertSafeExternalHttpUrl(cleanUrl);
    const {
        outputDir = require('./outputRoot').defaultOutputRoot(),
        audioOnly = false,
        subtitleOnly = false,
        subOnlyFormat = 'srt_txt', // 'srt_txt' | 'srt' | 'txt'
        ext = audioOnly ? 'mp3' : 'mp4',
        quality = 'best',
        codecPref = 'h264', // 'h264' | 'strict_h264' | 'best_codec'
        audioLang = 'original', // 'original' | 'default' | 'zh' | 'en' | 'pt' | ...
        audioFormatId = '',
        audioBitrate = '192K',
        subtitles = false,
        embedSubs = false,
        subLang = 'zh-Hans',
        concurrency = 4,
        naming = 'title_id',
        subFolder = '',
        autoUploaderDir = false,
        sectionStart = '',
        sectionEnd = '',
        customTitle = '',
        splitChapters = false,
        sponsorBlock = '',
        liveFromStart = false,
        isLive = false,
        forceIpv4 = false,
        referer = '',
        useArchive = false,
        useAria2 = false,
        limitRate = '',
        jobId = '',
        onProgress = null,
    } = options;

    const mp = require('./mediaPaths');
    const safeBaseOutputDir = mp.assertSafeLocalPath(outputDir, '输出目录');
    const safeSubFolder = sanitizeSubfolderName(subFolder);
    const effectiveOutputDir = safeSubFolder ? path.join(safeBaseOutputDir, safeSubFolder) : safeBaseOutputDir;
    fs.mkdirSync(effectiveOutputDir, { recursive: true });

    // 下载前轻量检查目标盘剩余空间（低于 300 MB 提前拦截，防下到一半爆盘）
    if (!options.skipSpaceCheck && !subtitleOnly && typeof fs.statfsSync === 'function') {
        try {
            const st = fs.statfsSync(effectiveOutputDir);
            const freeBytes = Number(st.bavail) * Number(st.bsize);
            if (Number.isFinite(freeBytes) && freeBytes >= 0 && freeBytes < 300 * 1024 * 1024) {
                const freeMb = Math.max(0, Math.round(freeBytes / (1024 * 1024)));
                throw new Error(`目标磁盘剩余空间不足（仅剩 ${freeMb} MB，至少需要 300 MB），请点击「更改目录」换到空间充足的磁盘。`);
            }
        } catch (err) {
            if (/剩余空间不足/.test(String(err?.message || ''))) throw err;
        }
    }

    const isYt = isYoutube(cleanUrl);
    const isYtLiveUrl = isYt && /\/live\//i.test(cleanUrl);
    const safeRate = normalizeLimitRate(limitRate);
    const safeReferer = /^https?:\/\/[^\s]+$/i.test(String(referer || '').trim()) ? String(referer).trim() : '';
    const isSectionCut = !subtitleOnly && buildSectionArgs(sectionStart, sectionEnd).length > 0;
    const sectionTag = isSectionCut ? formatSectionFilenameTag(sectionStart, sectionEnd) : '';
    const isLiveMode = !subtitleOnly && (!!liveFromStart || !!isLive);
    const isSplitChapters = !subtitleOnly && !isSectionCut && !isLiveMode && !!splitChapters;
    // YouTube 不使用 aria2c：实测 googlevideo 对 aria2c 的每条 Range 连接单独限速约 0.15MB/s（16 线程仅约 2.5MB/s），
    // 而 yt-dlp 原生下载器（10M 分块）单连接可达 11MB/s 以上，故 YouTube 一律走原生高速直连
    const aria2Exe = useAria2 && !isYt && !subtitleOnly && !isSectionCut && !isSplitChapters && !isLiveMode ? resolveAria2c() : '';
    const netPreview = aria2Exe ? await networkArgs(loadDownloadSettings(), [cleanUrl]) : null;
    // 直连或 HTTP/HTTPS 代理直接启用 aria2c 16 线程；若用户配置了 SOCKS5 代理，自动启动带会话鉴权的本地 HTTP→SOCKS5 隧道桥
    // 含认证凭据的代理通过临时受限配置文件 --conf-path 传给 aria2c，杜绝命令行泄露与参数注入
    let ariaBridge = null;
    let ariaHttpProxy = '';
    let ariaConfPath = '';
    const writeAriaProxyConf = (proxyOrigin, user, pass) => {
        const cleanOrigin = parseStrictProxyUrl(proxyOrigin);
        if (!cleanOrigin) return '';
        const stripLine = (v) => String(v || '').replace(/[\r\n\0]+/g, '');
        const lines = [`all-proxy=${stripLine(cleanOrigin)}`];
        if (user) lines.push(`all-proxy-user=${stripLine(user)}`);
        if (pass) lines.push(`all-proxy-passwd=${stripLine(pass)}`);
        const authTmpDir = require('./settings').getSecureTmpDir('auth');
        const fp = path.join(authTmpDir, `vk-aria-${crypto.randomBytes(12).toString('hex')}.conf`);
        fs.writeFileSync(fp, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        return fp;
    };
    if (aria2Exe) {
        const p = parseStrictProxyUrl(netPreview?.proxy || '') || '';
        if (!p) {
            ariaHttpProxy = '';
        } else if (/^https?:\/\//i.test(p)) {
            const pu = new URL(p);
            if (pu.username || pu.password) {
                const originOnly = `${pu.protocol}//${pu.host}`;
                ariaConfPath = writeAriaProxyConf(originOnly, decodeURIComponent(pu.username), decodeURIComponent(pu.password));
                ariaHttpProxy = originOnly;
            } else {
                ariaHttpProxy = p;
            }
        } else if (/^socks5h?:\/\//i.test(p)) {
            try {
                ariaBridge = await require('./socksHttpBridge').createSocksHttpBridge(p, { requireAuth: true });
                ariaConfPath = writeAriaProxyConf(ariaBridge.httpProxyUrl, 'vk', ariaBridge.authToken);
                ariaHttpProxy = ariaBridge.httpProxyUrl;
            } catch {
                ariaBridge = null;
            }
        }
    }
    const canUseAria2 = !!aria2Exe && (!netPreview?.proxy || !!ariaHttpProxy || !!ariaConfPath);
    const useUploaderSubdir = !!autoUploaderDir && !safeSubFolder && !isSplitChapters;
    const sponsorArgs = subtitleOnly ? [] : buildSponsorBlockArgs(sponsorBlock, isYt);

    const buildTaskArgs = ({
        withSubtitles = false,
        withEmbedSubs = false,
        withAria2 = false,
        withAudioMeta = true,
        clientFallbackTier = 0,
        withForceIpv4 = !!forceIpv4,
        noHttpChunk = false,
        forceKeyframes = true,
        overrideCustomTitle = '',
    } = {}) => {
        const list = [
            ...namingOutputArgs(effectiveOutputDir, naming, {
                autoUploaderDir: useUploaderSubdir,
                sectionTag,
                customTitle: overrideCustomTitle || (isSectionCut ? customTitle : ''),
            }),
            '--no-playlist',
            '--no-warnings',
            '--no-simulate',
            '--print', 'before_dl:VK_META:%(title)s\t%(duration)s\t%(uploader,channel|)s\t%(thumbnail)s',
            ...PROGRESS_TEMPLATE_ARGS,
            ...RETRY_ARGS,
        ];

        if (withForceIpv4) list.push('--force-ipv4');
        if (safeReferer) list.push('--referer', safeReferer);
        if (clientFallbackTier === 1 && isYt) {
            list.push(...YT_FALLBACK_CLIENT_ARGS);
        } else if (clientFallbackTier >= 2 && isYt) {
            list.push(...YT_FALLBACK_CLIENT_ARGS_2);
        }

        if (subtitleOnly) {
            const langs = resolveSubLangs(subLang || 'zh-Hans,en');
            list.push('--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', langs, '--sleep-subtitles', '2', '--convert-subs', 'srt');
            return list;
        }

        // YouTube 常规单文件流使用 10M 分块防限速；但直播与刚下播回放（&live=1&hang=1&noclen=1 分片流）绝对不可发 10M Range，否则服务端会因 hang=1 挂起连接卡死在 0%
        list.push(
            '--print', 'after_move:VK_FILE:%(filepath)s',
            '--concurrent-fragments', String(Math.min(16, Math.max(1, parseInt(concurrency, 10) || 8))),
            ...(isYt && !withAria2 && !noHttpChunk ? ['--http-chunk-size', '10M'] : []),
        );

        if (isSectionCut) list.push(...buildSectionArgs(sectionStart, sectionEnd, { forceKeyframes }));
        if (isSplitChapters) {
            list.push('--split-chapters', '-o', `chapter:${path.join(effectiveOutputDir, '%(title).44B', '%(section_number)02d - %(section_title).52B.%(ext)s')}`);
        } else if (!isLiveMode) {
            list.push('--embed-chapters');
        }
        if (liveFromStart) list.push('--live-from-start');
        if (sponsorArgs.length) list.push(...sponsorArgs);
        if (useArchive && !isSectionCut && !isSplitChapters && !isLiveMode) list.push('--download-archive', archiveFilePath());
        if (safeRate && !withAria2) list.push('--limit-rate', safeRate);

        if (withAria2 && aria2Exe) {
            let ariaProxyArg = '';
            if (ariaConfPath) {
                const safeConf = ariaConfPath.replace(/\\/g, '/').replace(/"/g, '');
                ariaProxyArg = ` --conf-path="${safeConf}"`;
            } else if (ariaHttpProxy && /^https?:\/\/[A-Za-z0-9._:\-\[\]]+$/.test(ariaHttpProxy)) {
                ariaProxyArg = ` --all-proxy=${ariaHttpProxy}`;
            }
            const ariaRate = safeRate ? ` --max-overall-download-limit=${safeRate}` : '';
            list.push(
                '--downloader', aria2Exe,
                '--downloader', 'dash,m3u8:native',
                '--downloader-args',
                `aria2c:-x 16 -s 16 -k 1M --min-split-size=1M --disk-cache=64M --file-allocation=none --stream-piece-selector=geom --connect-timeout=15 --timeout=30 --max-tries=5 --retry-wait=1 --summary-interval=1 --console-log-level=notice${ariaProxyArg}${ariaRate}`
            );
        }

        const fmtSelector = buildFormatSelector({ audioOnly, isYt, audioLang, audioFormatId });
        if (audioOnly) {
            const audioExt = ['mp3', 'm4a', 'wav', 'flac', 'opus'].includes(ext) ? ext : 'mp3';
            const bitrate = /^(320K|256K|192K|128K|0)$/i.test(String(audioBitrate)) ? String(audioBitrate) : '192K';
            list.push('-f', fmtSelector, '-x', '--audio-format', audioExt, '--audio-quality', bitrate);
            if (withAudioMeta && ['mp3', 'm4a', 'flac', 'opus'].includes(audioExt)) {
                list.push('--embed-thumbnail', '--convert-thumbnails', 'jpg', '--embed-metadata');
            }
        } else {
            list.push(...videoFormatArgs(quality, codecPref, fmtSelector));
            if (['mp4', 'mkv', 'webm', 'mov'].includes(ext)) {
                list.push('--merge-output-format', ext);
            }
            if (ext === 'mp4') {
                list.push('--postprocessor-args', 'Merger+ffmpeg:-movflags +faststart');
            }
        }

        if (withSubtitles && !audioOnly) {
            const langs = resolveSubLangs(subLang || 'en');
            list.push('--write-subs', '--write-auto-subs', '--sub-langs', langs, '--sleep-subtitles', '2', '--convert-subs', 'srt');
            if (withEmbedSubs && ['mp4', 'mkv', 'webm', 'mov'].includes(ext)) {
                list.push('--embed-subs');
            }
        }
        return list;
    };

    if (jobId && activeDownloads.has(jobId)) throw new Error('任务正在下载');
    const controller = new AbortController();
    if (jobId) activeDownloads.set(jobId, controller);

    const beforeSrts = subtitleOnly ? listSrtFilesInDir(effectiveOutputDir) : null;
    const writtenSubFiles = [];
    const SUBTITLE_EXT_RE = /\.(?:srt|vtt|ass|ttml|lrc|srv\d|json3)$/i;
    const resolveSafeOutputCandidate = (rawPath) => {
        if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
        const cleaned = rawPath.trim();
        if (mp.isUncOrDevicePath(cleaned)) return '';
        const resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(effectiveOutputDir, cleaned);
        if (!mp.isPathInsideDir(resolved, effectiveOutputDir)) return '';
        if (fs.existsSync(resolved)) {
            try { return mp.assertRealPathInsideDir(resolved, effectiveOutputDir, { rejectSymlink: true }); } catch { return ''; }
        }
        return resolved;
    };
    let stdoutBuffer = '';
    let stderrBuffer = '';
    let detectedFile = '';
    let lastDestination = '';
    let lastStage = 'starting';
    let archiveSkipped = false;
    const smoothSpeed = createSpeedSmoother();
    const emit = payload => {
        if (typeof onProgress === 'function') {
            try { onProgress({ jobId, url, ...payload }); } catch { }
        }
    };

    const handleLine = (line, streamName = 'stdout') => {
        if (/has already been recorded in the archive/i.test(line)) {
            archiveSkipped = true;
            lastStage = 'already';
            emit({ stage: 'already', percent: 100, message: '已在下载历史归档中，自动跳过重复下载' });
            return;
        }
        const parsed = parseProgressLine(line);
        if (!parsed) return;
        // 安全边界：文件路径类标记仅信任 stdout 且必须严格落在 effectiveOutputDir 之内（阻断 stderr 注入越界读写删）
        if (parsed.filepath) {
            if (streamName !== 'stdout') return;
            const safeFp = resolveSafeOutputCandidate(parsed.filepath);
            if (!safeFp) return;
            parsed.filepath = safeFp;
        }
        if (parsed.stage === 'subtitle_file' && parsed.filepath) {
            if (SUBTITLE_EXT_RE.test(parsed.filepath)) writtenSubFiles.push(parsed.filepath);
            emit({ stage: 'postprocessing', percent: 75, message: parsed.message });
            return;
        }
        if (parsed.stage === 'file' && parsed.filepath) {
            detectedFile = parsed.filepath;
            return;
        }
        if (parsed.stage === 'destination' && parsed.filepath) {
            lastDestination = parsed.filepath;
            detectedFile = parsed.filepath;
            return;
        }
        if (parsed.filepath && (parsed.stage === 'merging' || parsed.stage === 'converting' || parsed.stage === 'already')) {
            detectedFile = parsed.filepath;
        }
        // 原生下载（无 aria2c 连接数）改用平滑速度与剩余时间，避免分块切换时速度乱跳
        if (parsed.stage === 'downloading' && !parsed.connections) {
            const bytesNow = parseByteLabel(parsed.downloaded);
            const bps = smoothSpeed(bytesNow);
            if (bps !== null && bps > 0) {
                parsed.speed = formatSpeedLabel(bps);
                const totalBytes = parseByteLabel(parsed.total);
                if (Number.isFinite(totalBytes) && totalBytes > bytesNow) parsed.eta = formatEtaLabel((totalBytes - bytesNow) / bps);
            } else if (!parsed.speed || /unknown/i.test(parsed.speed)) {
                parsed.speed = '';
            }
        }
        lastStage = parsed.stage;
        emit(parsed);
    };

    const canReuseParsed = !subtitleOnly && !isLiveMode && !sponsorArgs.length && !safeReferer;
    let activeTargetUrl = cleanUrl;
    const runOnce = async (runOpts) => {
        stdoutBuffer = '';
        stderrBuffer = '';
        await runWithNetwork([...buildTaskArgs(runOpts), '--', activeTargetUrl], {
            timeout: 3600000,
            signal: controller.signal,
            reuseAnalyzed: canReuseParsed && !runOpts.clientFallbackTier && activeTargetUrl === cleanUrl,
            label: `(task ${jobId || 'single'})`,
            onData: (chunk, streamName = 'stdout') => {
                if (streamName === 'stderr') {
                    stderrBuffer += String(chunk || '');
                    const parts = stderrBuffer.split(/\r?\n|\r/);
                    stderrBuffer = parts.pop() || '';
                    for (const line of parts) handleLine(line, 'stderr');
                } else {
                    stdoutBuffer += String(chunk || '');
                    const parts = stdoutBuffer.split(/\r?\n|\r/);
                    stdoutBuffer = parts.pop() || '';
                    for (const line of parts) handleLine(line, 'stdout');
                }
            },
        });
        if (stdoutBuffer.trim()) handleLine(stdoutBuffer, 'stdout');
        if (stderrBuffer.trim()) handleLine(stderrBuffer, 'stderr');
    };

    let subtitleSkipped = false;
    let subtitleWarning = '';
    let currentAria2 = canUseAria2;
    let clientFallbackTier = 0;
    let usedIgEmbedFallback = false;
    let igEmbedCustomTitle = '';
    let currentForceIpv4 = !!forceIpv4;
    let currentNoHttpChunk = isLiveMode || isYtLiveUrl || !!analyzed.get(cleanUrl)?.dashSegLive;
    let currentForceKeyframes = !currentNoHttpChunk;
    let currentSub = !!subtitles;
    let currentEmbedSub = !!embedSubs;
    let currentAudioMeta = true;
    const isIg = detectPlatform(cleanUrl) === 'instagram';
    let refreshedIgEmbed = false;
    if (isIg && !netPreview?.cookies && !subtitleOnly) {
        const cachedEmbed = igEmbedCache.get(cleanUrl);
        if (cachedEmbed && cachedEmbed.expires > Date.now() && cachedEmbed.embed?.video_url) {
            activeTargetUrl = cachedEmbed.embed.video_url;
            igEmbedCustomTitle = cachedEmbed.embed.title || `Instagram_${cachedEmbed.embed.id}`;
            usedIgEmbedFallback = true;
        }
    }
    try {
        emit({
            stage: 'starting',
            percent: 0,
            message: subtitleOnly
                ? '正在提取视频字幕与纯文本…'
                : isLiveMode
                    ? (liveFromStart ? '正在连接直播流并从头回溯录制…' : '正在连接直播流录制…')
                    : isSplitChapters
                        ? '正在下载并按官方章节拆分…'
                        : isSectionCut
                            ? '正在定位并截取视频指定片段…'
                            : '正在连接并解析媒体流…',
        });

        if (isYt && canReuseParsed && !audioOnly && !analyzed.has(cleanUrl)) {
            const wantH = quality && quality !== 'best' ? (parseInt(String(quality).replace('p', ''), 10) || 1080) : 2160;
            if (wantH >= 720) {
                const ytNetProbe = await networkArgs(loadDownloadSettings(), [cleanUrl], { forExecution: false });
                if (ytNetProbe.cookies) {
                    await resolvePlayableInfo(cleanUrl, {
                        singleOnly: true,
                        forceIpv4: currentForceIpv4,
                        referer: safeReferer,
                        clientFallback: true,
                    }).catch(() => null);
                }
            }
        }
        if (analyzed.get(cleanUrl)?.dashSegLive) {
            currentNoHttpChunk = true;
            currentForceKeyframes = false;
        }

        let triedDashSectionMux = false;
        if (isYt && isSectionCut && !subtitleOnly && analyzed.get(cleanUrl)?.dashSegLive) {
            triedDashSectionMux = true;
            const muxedClip = await downloadDashSegmentsSection({
                cleanUrl, effectiveOutputDir, quality, audioOnly, ext, audioBitrate,
                audioLang, audioFormatId, sectionStart, sectionEnd, sectionTag,
                customTitle, forceIpv4: currentForceIpv4, referer: safeReferer,
                signal: controller.signal, emit,
            }).catch(() => '');
            if (muxedClip) detectedFile = muxedClip;
        }

        for (let attempt = 0; !detectedFile && attempt < 4; attempt++) {
            try {
                await runOnce({
                    withSubtitles: currentSub,
                    withEmbedSubs: currentEmbedSub,
                    withAria2: currentAria2,
                    withAudioMeta: currentAudioMeta,
                    clientFallbackTier,
                    withForceIpv4: currentForceIpv4,
                    noHttpChunk: currentNoHttpChunk,
                    forceKeyframes: currentForceKeyframes,
                    overrideCustomTitle: igEmbedCustomTitle,
                });
                break;
            } catch (err) {
                if (controller.signal.aborted) {
                    if (isLiveMode || /\/live\//i.test(cleanUrl)) {
                        const rescued = await rescueLivePartFile(lastDestination || detectedFile);
                        if (rescued) {
                            let rSize = 0;
                            try { rSize = fs.statSync(rescued).size; } catch { }
                            emit({ stage: 'done', percent: 100, filepath: rescued, filesize: rSize, message: '已停止直播录制并保存完整 MP4' });
                            return {
                                message: '已停止直播录制并完整保存已录片段',
                                output_path: effectiveOutputDir,
                                filepath: rescued,
                                filesize: rSize,
                                stopped_and_saved: true,
                            };
                        }
                    }
                    throw err;
                }
                const rawErr = `${err.stderr || ''}\n${err.message || ''}`;
                // 0) YouTube 刚下播回放（post_live 分片流）片段截取遇 FFmpeg 直连无序号母链报错时，自动切入内存分片按需切片引擎
                if (isYt && isSectionCut && !subtitleOnly && !triedDashSectionMux
                    && /moov atom not found|Invalid data found when processing input|ffmpeg exited with code 3199971767/i.test(rawErr)) {
                    triedDashSectionMux = true;
                    emit({ stage: 'starting', percent: 5, message: '检测到直播回放分片流，正自动按需拉取目标区间分片…' });
                    const muxedClip = await downloadDashSegmentsSection({
                        cleanUrl, effectiveOutputDir, quality, audioOnly, ext, audioBitrate,
                        audioLang, audioFormatId, sectionStart, sectionEnd, sectionTag,
                        customTitle, forceIpv4: currentForceIpv4, referer: safeReferer,
                        signal: controller.signal, emit,
                    });
                    if (muxedClip) {
                        detectedFile = muxedClip;
                        break;
                    }
                }
                if (isYt && (currentForceKeyframes || !currentNoHttpChunk)
                    && /moov atom not found|Invalid data found when processing input|ffmpeg exited with code 3199971767/i.test(rawErr)) {
                    currentNoHttpChunk = true;
                    currentForceKeyframes = false;
                    emit({ stage: 'starting', percent: 0, message: '检测到直播回放分片流，已自动切换分片原生模式继续下载…' });
                    continue;
                }
                // 1) aria2c 偶发不兼容某站点时自动无感降级到原生下载器
                if (currentAria2 && /aria2c/i.test(rawErr)) {
                    currentAria2 = false;
                    emit({ stage: 'starting', percent: 0, message: 'aria2c 不适用此链接，已自动切换原生多线程继续下载…' });
                    continue;
                }
                // 2) 极少数音频站点不支持封面嵌入时自动跳过封面，保证纯音频顺利下完
                if (audioOnly && currentAudioMeta && /EmbedThumbnail|ThumbnailsConvertor|AtomicParsley|mutagen|thumbnail/i.test(rawErr)) {
                    currentAudioMeta = false;
                    emit({ stage: 'starting', percent: 0, message: '该链接不支持写入封面，正跳过封面继续下载纯音频…' });
                    continue;
                }
                // 3) 内封软字幕遇容器不兼容时降级为外挂 SRT
                if (currentSub && currentEmbedSub && !audioOnly && !subtitleOnly && /EmbedSubtitle|Subtitle.*codec|mov_text/i.test(rawErr)) {
                    currentEmbedSub = false;
                    subtitleWarning = '该视频编码暂不支持内封软字幕，已改为外挂 SRT 字幕保存';
                    emit({ stage: 'starting', percent: 0, message: '软字幕封装不兼容，正改为外挂 SRT 字幕继续…' });
                    continue;
                }
                // 4) 字幕 429 限流时自动跳过字幕完成视频下载
                const isSubErr = currentSub && !audioOnly && !subtitleOnly
                    && (/Unable to download video subtitles|subtitles.*429|timedtext/i.test(rawErr) || /HTTP(?: Error)? 429/i.test(rawErr));
                if (isSubErr) {
                    currentSub = false;
                    currentEmbedSub = false;
                    subtitleSkipped = true;
                    subtitleWarning = '字幕被网站临时限流（429），已自动跳过字幕并下载视频';
                    emit({ stage: 'starting', percent: 0, message: '字幕被限流（429），正自动跳过字幕下载视频…' });
                    continue;
                }
                // 5) YouTube 双梯队免登录客户端兜底（visionos/tv_embedded → ios/mweb/web_embedded + IPv4）
                const isYtClientRetryable = isYt && clientFallbackTier < 2 && !subtitleOnly
                    && YT_CLIENT_RETRYABLE_RE.test(rawErr);
                if (isYtClientRetryable) {
                    clientFallbackTier++;
                    currentForceIpv4 = true;
                    emit({
                        stage: 'starting',
                        percent: 0,
                        message: clientFallbackTier === 1
                            ? '主线路受限，正自动切换 YouTube 免登录备用线路 1 + IPv4 重试…'
                            : '正自动切换 YouTube 免登录备用线路 2（iOS/嵌入式）重试…',
                    });
                    continue;
                }
                // 6) Instagram 公开视频免登录 Embed 兜底（未登录遇 login required / 限流，或缓存直链过期时刷新一次）
                const isIgCachedExpired = isIg && usedIgEmbedFallback && !refreshedIgEmbed && activeTargetUrl !== cleanUrl;
                const isIgAnonRetryable = isIg && !usedIgEmbedFallback && !subtitleOnly
                    && /login|要求登录|rate-limit|empty media|401|403/i.test(rawErr);
                if (isIgAnonRetryable || isIgCachedExpired) {
                    usedIgEmbedFallback = true;
                    if (isIgCachedExpired) {
                        refreshedIgEmbed = true;
                        igEmbedCache.delete(cleanUrl);
                    }
                    emit({ stage: 'starting', percent: 0, message: '正尝试 Instagram 公开视频免登录直解通道…' });
                    const embed = await tryInstagramAnonymousEmbed(cleanUrl);
                    if (embed && embed.video_url) {
                        rememberIgEmbed(cleanUrl, embed);
                        activeTargetUrl = embed.video_url;
                        igEmbedCustomTitle = embed.title || `Instagram_${embed.id}`;
                        emit({ stage: 'meta', title: embed.title, duration: embed.duration || 0, uploader: embed.uploader || '', thumbnail: embed.thumbnail || '' });
                        continue;
                    }
                }
                throw err;
            }
        }

        // 纯字幕模式后处理：自动定位 SRT 并生成干净无时间戳的纯文本 TXT 文稿
        if (subtitleOnly) {
            const afterSrts = listSrtFilesInDir(effectiveOutputDir);
            const createdSrts = [];
            for (const f of afterSrts) {
                if (!beforeSrts.has(f)) createdSrts.push(f);
            }
            for (const rawSub of writtenSubFiles) {
                const safeRaw = resolveSafeOutputCandidate(rawSub);
                if (!safeRaw || !SUBTITLE_EXT_RE.test(safeRaw)) continue;
                const asSrt = safeRaw.replace(/\.(vtt|ttml|srv\d|json3|ass|lrc)$/i, '.srt');
                const safeAsSrt = resolveSafeOutputCandidate(asSrt);
                if (safeAsSrt && fs.existsSync(safeAsSrt) && !createdSrts.includes(safeAsSrt)) createdSrts.push(safeAsSrt);
                else if (fs.existsSync(safeRaw) && !createdSrts.includes(safeRaw)) createdSrts.push(safeRaw);
            }
            if (!createdSrts.length) {
                throw new Error('该视频没有找到对应语言的字幕（可切换为「全部可用语言」或「中英双语」重试）。');
            }
            const generatedTxts = [];
            if (subOnlyFormat === 'srt_txt' || subOnlyFormat === 'txt') {
                for (const srtPath of createdSrts) {
                    try {
                        const safeSrt = resolveSafeOutputCandidate(srtPath);
                        if (!safeSrt || !SUBTITLE_EXT_RE.test(safeSrt)) continue;
                        const rawText = fs.readFileSync(safeSrt, 'utf8');
                        const plain = srtToPlainText(rawText);
                        if (plain.trim()) {
                            const txtPath = safeSrt.replace(/\.[^.\\/]+$/, '.txt');
                            if (mp.isPathInsideDir(txtPath, effectiveOutputDir)) {
                                fs.writeFileSync(txtPath, plain, 'utf8');
                                generatedTxts.push(txtPath);
                            }
                        }
                        if (subOnlyFormat === 'txt') {
                            try { fs.unlinkSync(safeSrt); } catch { }
                        }
                    } catch { }
                }
            }
            const primaryFile = (subOnlyFormat === 'txt' && generatedTxts[0]) ? generatedTxts[0] : (createdSrts[0] || generatedTxts[0] || '');
            let subSize = 0;
            if (primaryFile && fs.existsSync(primaryFile)) {
                try { subSize = fs.statSync(primaryFile).size; } catch { }
            }
            const subMsg = subOnlyFormat === 'srt_txt'
                ? `已导出 ${createdSrts.length} 份 SRT 字幕 + ${generatedTxts.length} 份纯文本 TXT`
                : subOnlyFormat === 'txt'
                    ? `已导出 ${generatedTxts.length || createdSrts.length} 份纯文本 TXT 文稿`
                    : `已导出 ${createdSrts.length} 份 SRT 字幕`;
            emit({ stage: 'done', percent: 100, filepath: primaryFile, filesize: subSize, message: subMsg });
            return {
                message: subMsg,
                output_path: effectiveOutputDir,
                filepath: primaryFile,
                filesize: subSize,
                subtitle_files: createdSrts,
                text_files: generatedTxts,
                subtitle_only: true,
            };
        }

        let compatConverted = false;
        const safeDetected = resolveSafeOutputCandidate(detectedFile);
        detectedFile = safeDetected;
        if (!audioOnly && !subtitleOnly && codecPref === 'strict_h264' && ext === 'mp4' && detectedFile && fs.existsSync(detectedFile)) {
            const cRes = await ensureCompatibleMp4(detectedFile, emit);
            compatConverted = !!cRes.converted;
        }

        let filesize = 0;
        let mediaDuration = 0;
        if (detectedFile && fs.existsSync(detectedFile)) {
            try { filesize = fs.statSync(detectedFile).size; } catch { }
            mediaDuration = probeMediaDuration(detectedFile);
        }
        const finalMsg = archiveSkipped
            ? '已跳过（去重归档已记录）'
            : (isSplitChapters
                ? '已按章节拆分保存完成'
                : (compatConverted ? '下载完成（已自动转为手机/微信 100% 兼容 H.264+AAC）' : (subtitleWarning || '下载完成')));
        emit({ stage: 'done', percent: 100, filepath: detectedFile, filesize, subtitleWarning, message: finalMsg });
        return {
            message: finalMsg,
            output_path: effectiveOutputDir,
            filepath: detectedFile,
            filesize,
            duration: mediaDuration,
            already: lastStage === 'already' || archiveSkipped,
            archive_skipped: archiveSkipped,
            subtitle_skipped: subtitleSkipped,
            subtitle_warning: subtitleWarning,
            client_fallback_used: clientFallbackTier > 0,
            client_fallback_tier: clientFallbackTier,
            ig_embed_used: usedIgEmbedFallback && activeTargetUrl !== cleanUrl,
            compat_converted: compatConverted,
        };
    } finally {
        if (jobId) activeDownloads.delete(jobId);
        if (ariaConfPath) {
            try { fs.unlinkSync(ariaConfPath); } catch { }
        }
        if (ariaBridge) {
            try { await ariaBridge.close(); } catch { }
        }
    }
}

/** 单独保存视频高清封面图（自动转为通用 JPG） */
async function saveThumbnail(url, options = {}) {
    if (typeof url !== 'string' || !url.trim()) throw new Error('缺少视频链接');
    const safeUrl = assertSafeExternalHttpUrl(unwrapAndCleanUrl(url));
    const mp = require('./mediaPaths');
    const outputDir = mp.assertSafeLocalPath(options.outputDir || require('./outputRoot').defaultOutputRoot(), '输出目录');
    fs.mkdirSync(outputDir, { recursive: true });
    const args = [
        ...titleOutputArgs(outputDir),
        '--skip-download',
        '--write-thumbnail',
        '--convert-thumbnails', 'jpg',
        '--no-warnings',
        '--', safeUrl,
    ];
    const res = await runWithNetwork(args, { timeout: 60000, label: '(thumbnail)' });
    const stdoutText = String(res.stdout || '');
    const pickSafeThumb = (rawCand) => {
        try {
            const resolved = path.isAbsolute(rawCand) ? path.resolve(rawCand) : path.resolve(outputDir, rawCand);
            if (!fs.existsSync(resolved)) return '';
            return mp.assertRealPathInsideDir(resolved, outputDir, { rejectSymlink: true });
        } catch { return ''; }
    };
    let savedPath = '';
    const convMatch = stdoutText.match(/\[ThumbnailsConvertor\]\s+Converting thumbnail\s+"([^"]+)"\s+to\s+jpg/i);
    if (convMatch) {
        savedPath = pickSafeThumb(convMatch[1].replace(/\.[^.\\/]+$/, '.jpg'));
    }
    if (!savedPath) {
        const writeMatch = stdoutText.match(/Writing video thumbnail[^:]*:\s*(.+)/i);
        if (writeMatch) {
            const rawPath = writeMatch[1].trim();
            savedPath = pickSafeThumb(rawPath.replace(/\.[^.\\/]+$/, '.jpg')) || pickSafeThumb(rawPath);
        }
    }
    return { message: '高清封面已保存', filepath: savedPath, output_path: outputDir };
}

/** 下载单个视频 */
async function downloadVideo(url, options = {}) {
    const safeUrl = assertSafeExternalHttpUrl(unwrapAndCleanUrl(url));
    const mp = require('./mediaPaths');
    const {
        quality = 'best',
        outputDir: rawOutputDir = require('./outputRoot').defaultOutputRoot(),
        downloadSubtitle = false,
    } = options;
    const outputDir = mp.assertSafeLocalPath(rawOutputDir, '输出目录');

    fs.mkdirSync(outputDir, { recursive: true });

    const args = [
        ...titleOutputArgs(outputDir),
        '--no-warnings', '--quiet',
        ...RETRY_ARGS,
    ];

    args.push(...videoFormatArgs(quality), '--merge-output-format', 'mp4');

    if (downloadSubtitle) {
        args.push('--write-subs', '--sub-langs', 'en,zh-Hans');
    }

    // '--' 之后的内容只当作网址，避免以 - 开头的文本被 yt-dlp 当成选项（如 --exec）。
    args.push('--', safeUrl);
    await runYtDlp(args);

    return { message: '下载完成', output_path: outputDir };
}

/** 批量下载 */
async function downloadBatch(items, options = {}) {
    const mp = require('./mediaPaths');
    const {
        outputDir: rawOutputDir = require('./outputRoot').defaultOutputRoot(),
        audioOnly = false,
        ext = 'mp4',
        quality = 'best',
        subtitles = false,
        subLang = 'en',
        onProgress = null,
    } = options;
    const outputDir = mp.assertSafeLocalPath(rawOutputDir, '输出目录');

    fs.mkdirSync(outputDir, { recursive: true });

    const args = [
        ...titleOutputArgs(outputDir),
        '--no-warnings',
        ...(typeof onProgress === 'function' ? PROGRESS_TEMPLATE_ARGS : ['--quiet']),
        ...RETRY_ARGS,
        '--concurrent-fragments', String(Math.min(8, Math.max(1, parseInt(options.concurrency, 10) || 4))),
    ];

    if (audioOnly) {
        const safeExt = /^(mp3|m4a|opus|aac|flac|wav|ogg|vorbis)$/i.test(String(ext || '')) ? String(ext).toLowerCase() : 'mp3';
        args.push('-f', 'bestaudio/best', '-x', '--audio-format', safeExt, '--audio-quality', '192K');
    } else {
        args.push(...videoFormatArgs(quality));

        if (['mp4', 'mkv', 'webm', 'mov'].includes(ext)) {
            args.push('--merge-output-format', ext);
        }
    }

    if (subtitles) {
        args.push('--write-subs', '--sub-langs', `${subLang},en,zh-Hans`);
    }

    const rawUrls = items.map(i => typeof i === 'string' ? i : i?.url);
    if (!rawUrls.length || rawUrls.some(u => typeof u !== 'string' || !u.trim())) throw new Error('缺少视频链接');
    const urls = rawUrls.map(u => assertSafeExternalHttpUrl(unwrapAndCleanUrl(u)));
    const id = options.jobId;
    if (id && activeDownloads.has(id)) throw new Error('任务正在下载');
    const job = new AbortController();
    if (id) activeDownloads.set(id, job);
    try {
        for (const url of urls) {
            let buf = '';
            await runWithNetwork([...args, '--', url], {
                timeout: 3600000,
                signal: job.signal,
                onData: typeof onProgress === 'function' ? chunk => {
                    buf += String(chunk || '');
                    const lines = buf.split(/\r?\n|\r/);
                    buf = lines.pop() || '';
                    for (const l of lines) {
                        const parsed = parseProgressLine(l);
                        if (parsed && parsed.stage !== 'destination') onProgress({ jobId: id, url, ...parsed });
                    }
                } : undefined,
            });
        }
        return { message: '成功下载 ' + urls.length + ' 个视频', output_path: outputDir, count: urls.length };
    } finally {
        if (id) activeDownloads.delete(id);
    }
}

/**
 * 逐个下载链接（带进度回调）
 * 适合批量粘贴链接场景：每个链接独立下载，可报告进度
 */
async function downloadBatchSequential(urls, options = {}) {
    const mp = require('./mediaPaths');
    const {
        outputDir: rawOutputDir = require('./outputRoot').defaultOutputRoot(),
        quality = 'best',
        ext = 'mp4',
        audioOnly = false,
        outputTemplate = '%(id)s.%(ext)s',
        concurrency = 4,
        jobId = '',
        onProgress = () => { },
    } = options;
    const outputDir = mp.assertSafeLocalPath(rawOutputDir, '输出目录');

    fs.mkdirSync(outputDir, { recursive: true });

    const controller = new AbortController();
    if (jobId) activeDownloads.set(jobId, controller);

    const results = [];
    let successCount = 0;
    let failCount = 0;

    try {
        for (let i = 0; i < urls.length; i++) {
            if (controller.signal.aborted) break;
            let url;
            try {
                url = assertSafeExternalHttpUrl(unwrapAndCleanUrl(urls[i]));
            } catch (urlErr) {
                failCount++;
                results.push({ index: i, url: String(urls[i] || ''), success: false, error: urlErr.message });
                onProgress(i, urls.length, 'error', `❌ ${i + 1}/${urls.length}: ${urlErr.message}`);
                continue;
            }
            onProgress(i, urls.length, 'downloading', `正在下载 ${i + 1}/${urls.length}: ${url.substring(0, 60)}...`);

            const useSmartTitle = outputTemplate === '%(title)s.%(ext)s';
            const safeTpl = path.basename(String(outputTemplate || '%(id)s.%(ext)s')).replace(/[\\/]/g, '_');
            const baseNameArgs = useSmartTitle
                ? titleOutputArgs(outputDir)
                : [
                    '-o', path.join(outputDir, safeTpl && safeTpl !== '.' && safeTpl !== '..' ? safeTpl : '%(id)s.%(ext)s'),
                    '--trim-filenames', String(trimFilenameLength(outputDir)),
                    ...(process.platform === 'win32' ? ['--windows-filenames'] : []),
                ];

            const args = [
                ...baseNameArgs,
                '--no-warnings',
                '--newline',
                ...RETRY_ARGS,
                '--concurrent-fragments', String(Math.min(8, Math.max(1, parseInt(concurrency, 10) || 4))),
            ];

            if (audioOnly) {
                const safeAudioExt = ['mp3', 'm4a', 'wav', 'flac', 'opus', 'aac'].includes(String(ext)) ? String(ext) : 'mp3';
                args.push('-f', 'bestaudio/best', '-x', '--audio-format', safeAudioExt, '--audio-quality', '192K');
            } else {
                args.push(...videoFormatArgs(quality));
                if (['mp4', 'mkv', 'webm', 'mov'].includes(ext)) {
                    args.push('--merge-output-format', ext);
                }
            }

            args.push('--', url);

            try {
                let lastLine = '';
                await runWithNetwork(args, {
                    timeout: 600000,
                    signal: controller.signal,
                    label: `(batch ${i + 1}/${urls.length})`,
                    onData: (text) => {
                        const lines = text.trim().split('\n').filter(Boolean);
                        if (lines.length > 0) {
                            lastLine = lines[lines.length - 1].trim();
                            onProgress(i, urls.length, 'progress', lastLine);
                        }
                    },
                });
                successCount++;
                results.push({ index: i, url, success: true });
                onProgress(i, urls.length, 'done', `✅ ${i + 1}/${urls.length} 完成`);
            } catch (err) {
                if (controller.signal.aborted) {
                    results.push({ index: i, url, success: false, error: '已停止下载' });
                    onProgress(i, urls.length, 'error', `⏹ ${i + 1}/${urls.length}: 已停止`);
                    break;
                }
                failCount++;
                const safeErr = maskProxyUrl(err?.message || String(err));
                results.push({ index: i, url, success: false, error: safeErr });
                onProgress(i, urls.length, 'error', `❌ ${i + 1}/${urls.length}: ${safeErr.substring(0, 80)}`);
            }
        }
    } finally {
        if (jobId) activeDownloads.delete(jobId);
    }

    return {
        message: `下载完成: ${successCount} 成功, ${failCount} 失败`,
        output_path: outputDir,
        total: urls.length,
        success_count: successCount,
        fail_count: failCount,
        results,
    };
}

/** 读取下载引擎与内置组件状态（yt-dlp / Node JS 运行时 / FFmpeg / aria2c / 登录浏览器） */
async function getEngineInfo() {
    const resolved = resolveYtDlp();
    const ffmpegDir = resolveFfmpegLocation();
    const aria2Path = resolveAria2c();
    const nodeArgs = youtubeRuntime(resolved.cmd);
    const nodePath = nodeArgs[1] ? nodeArgs[1].replace(/^node:/, '') : '';
    const loginBrowser = (() => { try { return require('./siteLogin').getLoginBrowserInfo(); } catch { return { available: false, name: '' }; } })();
    const canSelfUpdate = process.platform === 'win32'
        && resolved.args.length === 0
        && path.isAbsolute(resolved.cmd)
        && path.basename(resolved.cmd).toLowerCase() === 'yt-dlp.exe'
        && fs.existsSync(resolved.cmd);
    let version = '';
    try {
        const res = await spawnYtDlp(['--version'], { timeout: 15000, label: '(version)' });
        version = String(res.stdout || '').trim().split(/\r?\n/)[0] || '';
    } catch { }
    return {
        ytdlp_path: resolved.cmd,
        version: version || '未检测到',
        has_ytdlp: !!version,
        has_node_runtime: !!nodePath,
        node_runtime_path: nodePath,
        has_ffmpeg: !!ffmpegDir,
        ffmpeg_dir: ffmpegDir || '',
        has_aria2: !!aria2Path,
        aria2_path: aria2Path,
        login_browser: loginBrowser.name || '',
        archive_count: getArchiveStats().count,
        can_self_update: canSelfUpdate,
    };
}

/** 轻量探测单个站点连通性（不带 Cookie、不发个人数据；优先 System32\curl.exe，缺失时自动走纯 Node 原生 HTTPS 零依赖兜底） */
function probeUrlConnectivity(targetUrl, proxy) {
    const winCurl = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe')
        : 'curl';
    const hasCurl = process.platform !== 'win32' || fs.existsSync(winCurl);
    if (!hasCurl) {
        return getEmbedHelper().probeUrlNode(targetUrl, { proxy: proxy || '', timeoutMs: 6000 });
    }
    return new Promise(resolve => {
        const started = Date.now();
        const args = ['-sS', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null', '-w', '%{http_code}', '--max-time', '6', '--connect-timeout', '5'];
        if (proxy) args.push('--proxy', proxy.replace(/^socks5:\/\//i, 'socks5h://'));
        args.push('--', targetUrl);
        const proc = spawn(winCurl, args, { windowsHide: true, timeout: 7500 });
        let out = '';
        proc.stdout?.on('data', d => { out += d.toString(); });
        proc.on('error', () => {
            getEmbedHelper().probeUrlNode(targetUrl, { proxy: proxy || '', timeoutMs: 6000 }).then(resolve);
        });
        proc.on('close', code => {
            const status = parseInt(out.trim(), 10) || 0;
            const ok = code === 0 && status >= 200 && status < 500;
            resolve({ ok, status, ms: Date.now() - started });
        });
    });
}

/** 启动期极速静默网络探测（仅测 YouTube 204，不带 Cookie） */
async function quickNetworkCheck() {
    const netInfo = await networkArgs(loadDownloadSettings());
    const yt = await probeUrlConnectivity('https://www.youtube.com/generate_204', netInfo.proxy);
    return { youtube_ok: yt.ok, ms: yt.ms, proxy: maskProxyUrl(netInfo.proxy || '') };
}

/** 一键环境与网络体检（返回逐项状态 + 小白一眼看懂的中文总结） */
async function runDiagnostics(outputDir = '') {
    const mp = require('./mediaPaths');
    const rawDir = outputDir && outputDir.trim() ? outputDir.trim() : require('./outputRoot').defaultOutputRoot();
    const dir = mp.isUncOrDevicePath(rawDir) ? require('./outputRoot').defaultOutputRoot() : path.resolve(rawDir);
    const settings = loadDownloadSettings();
    await detectLocalProxy({ refresh: true });
    const netInfo = await networkArgs(settings);
    const engine = await getEngineInfo();

    let freeBytes = -1;
    try {
        fs.mkdirSync(dir, { recursive: true });
        if (typeof fs.statfsSync === 'function') {
            const st = fs.statfsSync(dir);
            freeBytes = Number(st.bavail) * Number(st.bsize);
        }
    } catch { }

    const [yt, fb, ig] = await Promise.all([
        probeUrlConnectivity('https://www.youtube.com/generate_204', netInfo.proxy),
        probeUrlConnectivity('https://www.facebook.com/', netInfo.proxy),
        probeUrlConnectivity('https://www.instagram.com/', netInfo.proxy),
    ]);

    const safeDiagProxy = maskProxyUrl(netInfo.proxy);
    const items = [
        {
            name: '网络代理',
            ok: !!netInfo.proxy || yt.ok,
            detail: safeDiagProxy ? `已连接代理 ${safeDiagProxy}` : (yt.ok ? '直连可访问海外站点' : '未检测到 VPN/代理'),
        },
        {
            name: 'YouTube 连通性',
            ok: yt.ok,
            detail: yt.ok ? `畅通 (${yt.ms} ms)` : '无法连接（通常需要开启 VPN/代理）',
        },
        {
            name: 'Facebook 连通性',
            ok: fb.ok,
            detail: fb.ok ? `畅通 (${fb.ms} ms)` : '无法连接',
        },
        {
            name: 'Instagram 连通性',
            ok: ig.ok,
            detail: ig.ok ? `畅通 (${ig.ms} ms)` : '无法连接',
        },
        {
            name: '内置下载组件',
            ok: engine.has_ytdlp && engine.has_node_runtime && engine.has_ffmpeg,
            detail: `yt-dlp ${engine.version} · JS运行时 ${engine.has_node_runtime ? '正常' : '缺失'} · FFmpeg ${engine.has_ffmpeg ? '正常' : '缺失'} · aria2c ${engine.has_aria2 ? '已内置' : '未内置'}`,
        },
        {
            name: '登录浏览器',
            ok: !!engine.login_browser,
            detail: engine.login_browser ? `已检测到正版 ${engine.login_browser}（支持一键安全登录）` : '未检测到 Chrome/Edge，将使用内置窗口',
        },
        {
            name: '磁盘可用空间',
            ok: freeBytes < 0 || freeBytes >= 2 * 1024 * 1024 * 1024,
            detail: freeBytes >= 0 ? `剩余 ${(freeBytes / (1024 * 1024 * 1024)).toFixed(1)} GB (${dir})` : `目录正常 (${dir})`,
        },
    ];

    let verdict = '✅ 环境全部正常，可以流畅高速下载 YouTube / Facebook / Instagram！';
    if (!engine.has_ytdlp || !engine.has_ffmpeg) {
        verdict = '❌ 内置下载组件不完整，请重新完整解压软件压缩包（不要在压缩包内直接双击）。';
    } else if (!yt.ok && !netInfo.proxy) {
        verdict = '⚠️ 未检测到本机 VPN/代理，直连无法访问 YouTube。请先打开您的 VPN 工具，再点「重新检测」。';
    } else if (!yt.ok && netInfo.proxy) {
        verdict = `⚠️ 已检测到代理 ${safeDiagProxy}，但连不上 YouTube。请检查您的 VPN 节点是否正常或更换节点。`;
    } else if (freeBytes >= 0 && freeBytes < 2 * 1024 * 1024 * 1024) {
        verdict = '⚠️ 下载目录所在磁盘剩余空间不足 2 GB，建议先更改保存目录到其他盘。';
    }

    return { ok: items.every(i => i.ok), verdict, proxy: safeDiagProxy, items };
}

/** 校验下载后的 yt-dlp.exe 是否与官方 GitHub Release SHA2-256SUMS 一致（防供应链/中间人篡改） */
async function verifyOfficialYtDlpChecksum(exePath, version, proxy = '') {
    const safeVer = String(version || '').trim();
    if (!/^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[0-9]+)?$/.test(safeVer)) {
        throw new Error(`异常的 yt-dlp 版本格式（${safeVer || '空'}），已拒绝落地`);
    }
    const appUpdater = require('./appUpdater');
    const sumsUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${encodeURIComponent(safeVer)}/SHA2-256SUMS`;
    const sumsText = await appUpdater.fetchOfficialHttpsText(sumsUrl, {
        allowedHosts: ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
        proxy,
        timeoutMs: 20000,
    });
    const baseName = path.basename(exePath);
    const re = new RegExp(`^([0-9a-f]{64})\\s+\\*?${baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'im');
    const m = String(sumsText || '').match(re);
    if (!m) {
        throw new Error(`官方 SHA2-256SUMS 中未找到 ${baseName} 校验值，已回滚`);
    }
    const expected = m[1].toLowerCase();
    const actual = crypto.createHash('sha256').update(fs.readFileSync(exePath)).digest('hex').toLowerCase();
    if (actual !== expected) {
        throw new Error(`安全校验失败：新下载的 ${baseName} SHA-256 与官方发布清单不一致，已自动回滚`);
    }
    return { expected, actual };
}

/** 一键更新内置 yt-dlp.exe（先验官方 SHA2-256SUMS、下载至非可执行 .tmp 文件校验通过后再原子替换，零未验先执行 TOCTOU） */
async function updateEngine() {
    const before = await getEngineInfo();
    if (!before.can_self_update) {
        throw new Error('当前下载引擎不是独立 yt-dlp.exe，无法自动更新');
    }
    const appUpdater = require('./appUpdater');
    const netInfo = await networkArgs(loadDownloadSettings());
    const proxy = netInfo.proxy || '';
    const binName = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';

    // 1. 先通过官方 HTTPS Release 获取最新版本号（支持 API 限流自动回退 /releases/latest 302）
    let latestTag = '';
    try {
        const metaJson = await appUpdater.fetchOfficialHttpsText(
            'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest',
            { allowedHosts: ['api.github.com', 'github.com'], proxy, timeoutMs: 18000 }
        );
        latestTag = String(JSON.parse(metaJson)?.tag_name || '').trim();
    } catch {
        // GitHub API 403/429 时通过官方 releases/latest 页面提取 tag
        const html = await appUpdater.fetchOfficialHttpsText(
            'https://github.com/yt-dlp/yt-dlp/releases/latest',
            { allowedHosts: ['github.com'], proxy, timeoutMs: 18000, maxBytes: 512 * 1024 }
        );
        const tm = String(html || '').match(/\/yt-dlp\/yt-dlp\/releases\/tag\/([0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[0-9]+)?)/);
        if (tm) latestTag = tm[1];
    }
    if (!/^[0-9]{4}\.[0-9]{2}\.[0-9]{2}(?:\.[0-9]+)?$/.test(latestTag)) {
        throw new Error(`无法获取合法的官方 yt-dlp 版本号（${latestTag || '网络受限'}）`);
    }

    if (latestTag === before.version) {
        await verifyOfficialYtDlpChecksum(before.ytdlp_path, before.version, proxy);
        return {
            ok: true,
            updated: false,
            checksum_verified: true,
            migrated_to_user_dir: false,
            old_version: before.version,
            new_version: before.version,
            message: `当前已是最新版本（${before.version}，官方 SHA-256 校验通过）`,
            detail: '',
        };
    }

    // 2. 先拉取官方 SHA2-256SUMS 提取目标二进制哈希（绝不执行未校验二进制）
    const sumsUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${encodeURIComponent(latestTag)}/SHA2-256SUMS`;
    const sumsText = await appUpdater.fetchOfficialHttpsText(sumsUrl, {
        allowedHosts: ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
        proxy,
        timeoutMs: 20000,
    });
    const escapedBin = binName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const sumMatch = String(sumsText || '').match(new RegExp(`^([0-9a-f]{64})\\s+\\*?${escapedBin}\\s*$`, 'im'));
    if (!sumMatch) {
        throw new Error(`官方 SHA2-256SUMS 中未找到 ${binName} 校验值，已中止更新`);
    }
    const expectedSha256 = sumMatch[1].toLowerCase();

    // 3. 确定可写目标路径（Program Files 等只读目录自动迁往用户数据目录）
    let exePath = before.ytdlp_path;
    let migratedToUserDir = false;
    try {
        fs.accessSync(path.dirname(exePath), fs.constants.W_OK);
    } catch {
        const writableTarget = userUpdatedYtDlpPath();
        if (!writableTarget || path.resolve(writableTarget) === path.resolve(exePath)) {
            throw new Error('当前程序目录为只读且无法定位可写的用户引擎目录');
        }
        fs.mkdirSync(path.dirname(writableTarget), { recursive: true });
        exePath = writableTarget;
        migratedToUserDir = true;
    }

    // 4. 流式下载到非可执行 .tmp 文件，在主进程完成 SHA-256 校验通过后才原子替换并执行 --version 确认
    const tmpDownload = `${exePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const backupPath = `${exePath}.bak`;
    try {
        const binUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${encodeURIComponent(latestTag)}/${binName}`;
        await appUpdater.downloadOfficialHttpsBinary(binUrl, tmpDownload, {
            allowedHosts: ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
            proxy,
            timeoutMs: 120000,
            maxBytes: 64 * 1024 * 1024,
        });
        const actualSha256 = crypto.createHash('sha256').update(fs.readFileSync(tmpDownload)).digest('hex').toLowerCase();
        if (actualSha256 !== expectedSha256) {
            throw new Error(`安全校验失败：下载的 ${binName} SHA-256 与官方发布清单不一致，已拦截落地`);
        }
        if (fs.existsSync(exePath)) {
            fs.copyFileSync(exePath, backupPath);
        }
        if (process.platform !== 'win32') {
            try { fs.chmodSync(tmpDownload, 0o755); } catch { }
        }
        fs.renameSync(tmpDownload, exePath);

        const after = await getEngineInfo();
        if (!after.has_ytdlp) throw new Error('更新后的引擎无法运行，已自动回滚');
        try { if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath); } catch { }
        return {
            ok: true,
            updated: true,
            checksum_verified: true,
            migrated_to_user_dir: migratedToUserDir,
            old_version: before.version,
            new_version: after.version,
            message: `下载引擎已更新并通过官方 SHA-256 校验：${before.version} → ${after.version}`,
            detail: `SHA-256: ${actualSha256}`,
        };
    } catch (err) {
        try { if (fs.existsSync(tmpDownload)) fs.unlinkSync(tmpDownload); } catch { }
        try {
            if (fs.existsSync(backupPath)) {
                fs.copyFileSync(backupPath, exePath);
                fs.unlinkSync(backupPath);
            }
        } catch { }
        const hint = explainYtDlpError(err.stderr || err.message, netInfo);
        throw new Error(hint || `更新引擎失败：${maskProxyUrl(err.message)}`);
    }
}

/** 检测本机已安装浏览器及其 Cookie 是否可被 yt-dlp 直接免密读取（离线探测，不联网） */
function listInstalledBrowsers() {
    const found = [];
    if (process.platform === 'win32') {
        const appData = process.env.APPDATA || '';
        const localApp = process.env.LOCALAPPDATA || '';
        // 1. Firefox（不加密，成功率最高，排第一）
        const ffProfiles = path.join(appData, 'Mozilla', 'Firefox', 'Profiles');
        try {
            if (fs.existsSync(ffProfiles) && fs.readdirSync(ffProfiles).some(d => fs.existsSync(path.join(ffProfiles, d, 'cookies.sqlite')))) {
                found.push({ id: 'firefox', name: 'Firefox' });
            }
        } catch { }
        // 2. Edge / Chrome / Brave
        const chromium = [
            { id: 'edge', name: 'Microsoft Edge', base: path.join(localApp, 'Microsoft', 'Edge', 'User Data') },
            { id: 'chrome', name: 'Google Chrome', base: path.join(localApp, 'Google', 'Chrome', 'User Data') },
            { id: 'brave', name: 'Brave', base: path.join(localApp, 'BraveSoftware', 'Brave-Browser', 'User Data') },
        ];
        for (const b of chromium) {
            if (fs.existsSync(path.join(b.base, 'Default', 'Network', 'Cookies')) || fs.existsSync(path.join(b.base, 'Default', 'Cookies'))) {
                found.push({ id: b.id, name: b.name });
            }
        }
    } else if (process.platform === 'darwin') {
        const home = os.homedir();
        if (fs.existsSync(path.join(home, 'Library', 'Application Support', 'Firefox', 'Profiles'))) found.push({ id: 'firefox', name: 'Firefox' });
        if (fs.existsSync(path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'))) found.push({ id: 'chrome', name: 'Google Chrome' });
        if (fs.existsSync(path.join(home, 'Library', 'Application Support', 'Microsoft Edge'))) found.push({ id: 'edge', name: 'Microsoft Edge' });
        if (fs.existsSync(path.join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser'))) found.push({ id: 'brave', name: 'Brave' });
    }
    return found;
}

async function detectReadableBrowsers() {
    const installed = listInstalledBrowsers();
    const browsers = [];
    for (const b of installed) {
        let readable = false;
        let reason = '';
        let cookieCount = 0;
        try {
            const res = await spawnYtDlp(['--cookies-from-browser', b.id, '--simulate', '--no-warnings', '--', 'https://127.0.0.1:1/probe'], {
                timeout: 8000,
                label: `(probe-browser ${b.id})`,
            });
            const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
            const m = combined.match(/Extracted\s+(\d+)\s+cookies/i);
            cookieCount = m ? parseInt(m[1], 10) : 0;
            readable = true;
            reason = cookieCount > 0 ? `可直接读取（${cookieCount} 条）` : '可直接读取';
        } catch (err) {
            const text = `${err.stderr || ''}\n${err.message || ''}`;
            const m = text.match(/Extracted\s+(\d+)\s+cookies/i);
            if (m && !COOKIE_READ_RE.test(text)) {
                cookieCount = parseInt(m[1], 10);
                readable = true;
                reason = `可直接读取（${cookieCount} 条）`;
            } else if (/Could not copy|locked|permission/i.test(text)) {
                reason = '浏览器正在运行锁定了文件，或受系统保护';
            } else if (/decrypt|DPAPI/i.test(text)) {
                reason = '新版系统加密限制，请改用上方「一键登录」';
            } else {
                reason = '无法直接读取，请改用上方「一键登录」';
            }
        }
        browsers.push({ ...b, readable, cookieCount, reason });
    }
    const recommended = browsers.find(b => b.readable) || null;
    return { browsers, recommended };
}

module.exports = {
    analyzeVideo,
    resolvePlayableInfo,
    cancelDownload,
    clearAnalyzedVideos: () => { analyzed.clear(); igEmbedCache.clear(); lastYoutubeRoute = null; },
    downloadTask,
    downloadVideo,
    downloadBatch,
    downloadBatchSequential,
    trimFilenameLength,
    safeNameArgs,
    titleOutputArgs,
    namingOutputArgs,
    ytdlpEnv,
    networkArgs,
    detectLocalProxy,
    normalizeWinSystemProxy,
    parseStrictProxyUrl,
    assertSafeExternalHttpUrl,
    maskProxyUrl,
    isUrlHostIn,
    verifyOfficialYtDlpChecksum,
    explainYtDlpError,
    parseProgressLine,
    parseByteLabel,
    createSpeedSmoother,
    formatSpeedLabel,
    formatEtaLabel,
    detectPlatform,
    resolveYtDlp,
    userUpdatedYtDlpPath,
    resolveFfmpegLocation,
    resolveAria2c,
    archiveFilePath,
    getArchiveStats,
    clearArchive,
    normalizeTimestamp,
    buildSectionArgs,
    saveThumbnail,
    quickNetworkCheck,
    runDiagnostics,
    extractQualityOptions,
    inspectYoutubePlayableHeights,
    needsYoutubeHdUpgrade,
    extractAudioTracks,
    extractChapters,
    sanitizeSubfolderName,
    formatSectionFilenameTag,
    unwrapAndCleanUrl,
    cleanDownloadTempFiles,
    srtToPlainText,
    buildFormatSelector,
    videoFormatArgs,
    buildSponsorBlockArgs,
    extractSingleVideoUrl,
    normalizeAnalyzeUrl,
    normalizeLimitRate,
    getEngineInfo,
    updateEngine,
    listInstalledBrowsers,
    detectReadableBrowsers,
    _settingsOverride: null,
};
