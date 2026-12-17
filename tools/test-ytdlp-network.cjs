// 视频下载网络与登录回归（11-26）：本机直连 YouTube 被判机器人、TikTok 连不上、Instagram 要登录。
// 不联网：拦截 spawn，检查代理/登录参数、自动代理失败改直连重试、报错中文提示、设置规范化。
'use strict';
const assert = require('assert');
const net = require('net');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');

const calls = [];
let script = []; // 每次 spawn 依次取：{ code, stderr }
cp.spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const step = script.shift() || { code: 0, stderr: '' };
    const p = new EventEmitter();
    p.stdin = new EventEmitter();
    const call = calls.at(-1);
    p.stdin.end = value => { call.input = value; };
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    setImmediate(() => {
        if (step.stdout) p.stdout.emit('data', Buffer.from(step.stdout));
        if (step.stderr) p.stderr.emit('data', Buffer.from(step.stderr));
        p.emit('close', step.code, null);
    });
    return p;
};

const ytdlp = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'ytdlp.js'));
const settings = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'settings.js'));
const argOf = (a, k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const IG = 'https://www.instagram.com/reel/DemfRXXmOOc/';

(async () => {
    // 设置规范化
    const n = settings.normalizeDownloadSettings;
    assert.deepStrictEqual(n({}), { proxy: 'auto', cookies_browser: '', cookies_file: '' });
    assert.strictEqual(n({ proxy: 'socks5://127.0.0.1:1080' }).proxy, 'socks5://127.0.0.1:1080');
    assert.strictEqual(n({ proxy: 'rm -rf /' }).proxy, 'auto', '非法代理地址回到自动');
    assert.strictEqual(n({ cookies_browser: 'Firefox' }).cookies_browser, 'firefox');
    assert.strictEqual(n({ cookies_browser: 'evil' }).cookies_browser, '');

    // 自动检测：起一个本地监听，确认端口探测能连上
    const srv = net.createServer(s => s.destroy());
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const ok = await new Promise(r => { const s = net.connect(srv.address().port, '127.0.0.1'); s.once('connect', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); });
    assert(ok); srv.close();

    // 1) 自动代理 + Firefox 登录：参数都带上
    ytdlp.detectLocalProxy = async () => 'socks5://127.0.0.1:1080';
    ytdlp._settingsOverride = { proxy: 'auto', cookies_browser: 'firefox', cookies_file: '' };
    await ytdlp.analyzeVideo(IG).catch(() => { });
    let a = calls.at(-1).args;
    assert.strictEqual(argOf(a, '--proxy'), 'socks5://127.0.0.1:1080');
    assert.strictEqual(argOf(a, '--cookies-from-browser'), 'firefox');
    assert(a.indexOf('--proxy') < a.indexOf('--'), '代理参数必须在网址前');

    // 2) 不用代理
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    await ytdlp.analyzeVideo(IG).catch(() => { });
    a = calls.at(-1).args;
    assert(!a.includes('--proxy') && !a.includes('--cookies-from-browser'));

    // 3) 手动代理
    ytdlp._settingsOverride = { proxy: 'http://127.0.0.1:10809', cookies_browser: '', cookies_file: '' };
    await ytdlp.downloadVideo('https://www.tiktok.com/@a/video/1', { outputDir: require('os').tmpdir() });
    assert.strictEqual(argOf(calls.at(-1).args, '--proxy'), 'http://127.0.0.1:10809');

    // 4) 自动代理连不上 → 改直连重试一次并成功
    ytdlp._settingsOverride = { proxy: 'auto', cookies_browser: '', cookies_file: '' };
    const before = calls.length;
    script = [{ code: 1, stderr: 'ERROR: Unable to download webpage: Failed to connect to www.tiktok.com port 443 (caused by TransportError)' }, { code: 0 }];
    await ytdlp.downloadVideo('https://www.tiktok.com/@a/video/1', { outputDir: require('os').tmpdir() });
    assert.strictEqual(calls.length - before, 2, '应重试一次');
    assert(calls.at(-2).args.includes('--proxy') && !calls.at(-1).args.includes('--proxy'), '第二次应直连');

    // 5) IG 要登录 → 中文提示指向「网络与登录」
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    script = [{ code: 1, stderr: 'ERROR: [Instagram] DemfRXXmOOc: Requested content is not available, rate-limit reached or login required. Use --cookies-from-browser or --cookies' }];
    let err = await ytdlp.analyzeVideo(IG).then(() => null, e => e);
    assert(err && /要求登录/.test(err.message) && /网络与登录/.test(err.message), err && err.message);

    // 6) YouTube 机器人验证 → 同样是登录提示
    script = [{ code: 1, stderr: "ERROR: [youtube] x: Sign in to confirm you're not a bot. Use --cookies-from-browser" }];
    err = await ytdlp.analyzeVideo('https://www.youtube.com/watch?v=x').then(() => null, e => e);
    assert(/要求登录/.test(err.message));

    // 7) 直连连不上 → 提示开 VPN
    script = [{ code: 1, stderr: 'ERROR: Failed to connect to www.tiktok.com port 443' }];
    err = await ytdlp.analyzeVideo('https://www.tiktok.com/@a/video/1').then(() => null, e => e);
    assert(/VPN/.test(err.message), err.message);

    // 8) 浏览器登录信息读不到
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: 'chrome', cookies_file: '' };
    script = [{ code: 1, stderr: 'ERROR: Failed to decrypt with DPAPI' }];
    err = await ytdlp.analyzeVideo(IG).then(() => null, e => e);
    assert(/读取chrome 浏览器的登录信息失败/.test(err.message), err.message);

    // 9) 软件内登录：cookies.txt 格式、登录状态判断、只对 IG/FB 链接使用
    const siteLogin = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'siteLogin.js'));
    const future = Date.now() / 1000 + 86400;
    const txt = siteLogin.toNetscape([
        { domain: '.instagram.com', path: '/', secure: true, httpOnly: true, expirationDate: future, name: 'sessionid', value: 'abc' },
        { domain: 'www.facebook.com', hostOnly: true, path: '/', secure: true, session: true, name: 'datr', value: 'x' },
        { domain: '.facebook.com', path: '/', secure: true, expirationDate: future - 172800, name: 'c_user', value: '1' }, // 已过期
    ]);
    assert(txt.startsWith('# Netscape HTTP Cookie File'));
    assert(txt.includes('#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t'), txt);
    assert(txt.includes('www.facebook.com\tFALSE\t/\tTRUE\t0\tdatr\tx'), txt);
    const tmpFile = path.join(require('os').tmpdir(), `vk-site-cookies-${process.pid}.txt`);
    require('fs').writeFileSync(tmpFile, txt);
    const st = siteLogin.status(tmpFile);
    assert.strictEqual(st.instagram, true, 'IG sessionid 有效 → 已登录');
    assert.strictEqual(st.facebook, false, 'FB c_user 过期 → 未登录');
    require('fs').unlinkSync(tmpFile);

    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    ytdlp._siteCookiesOverride = 'C:\\fake\\site_cookies.txt';
    script = [];
    await ytdlp.analyzeVideo(IG).catch(() => { });
    assert.strictEqual(argOf(calls.at(-1).args, '--cookies'), 'C:\\fake\\site_cookies.txt', 'IG 链接应自动用软件内登录');
    await ytdlp.analyzeVideo('https://www.youtube.com/watch?v=x').catch(() => { });
    assert(!calls.at(-1).args.includes('--cookies'), 'YouTube 链接不应带 IG/FB 登录');
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: 'firefox', cookies_file: '' };
    await ytdlp.analyzeVideo(IG).catch(() => { });
    assert(argOf(calls.at(-1).args, '--cookies') === 'C:\\fake\\site_cookies.txt' && !calls.at(-1).args.includes('--cookies-from-browser'), 'IG/FB 链接优先用已导入的 Cookie（11-29 用户要求）');
    await ytdlp.analyzeVideo('https://www.youtube.com/watch?v=x').catch(() => { });
    assert.strictEqual(argOf(calls.at(-1).args, '--cookies-from-browser'), 'firefox', '其它网站仍按设置用浏览器');
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    script = [{ code: 1, stderr: 'ERROR: [Instagram] x: login required' }];
    err = await ytdlp.analyzeVideo(IG).then(() => null, e => e);
    assert(/导入 Cookie」再导入一次/.test(err.message), err.message);

    // 10) 实测：IG 带 Cookie 走代理 401、直连正常 → 自动代理下 401 改直连重试
    ytdlp._settingsOverride = { proxy: 'auto', cookies_browser: '', cookies_file: '' };
    const n0 = calls.length;
    script = [{ code: 1, stderr: 'ERROR: [Instagram] DemfRXXmOOc: Video info extraction failed: HTTP Error 401: Unauthorized' }, { code: 0 }];
    await ytdlp.analyzeVideo(IG).catch(e => assert(/无法解析视频信息/.test(e.message), e.message)); // 模拟进程没有输出 JSON
    assert.strictEqual(calls.length - n0, 2);
    assert(calls.at(-2).args.includes('--proxy') && !calls.at(-1).args.includes('--proxy') && calls.at(-1).args.includes('--cookies'), '直连重试保留 Cookie');
    ytdlp._siteCookiesOverride = undefined;

    // 11) 导入 Cookie：三种格式 + 合并
    const P = siteLogin.parseCookieText;
    let cs = P('c_user=100012345; xs=48%3Aabc; datr=zz', 'facebook');
    assert.deepStrictEqual(cs.map(c => c.name), ['c_user', 'xs', 'datr']);
    assert(cs.every(c => c.domain === '.facebook.com'));
    cs = P('Cookie: sessionid=1%3Aab; csrftoken=t', 'instagram');
    assert(cs.some(c => c.name === 'sessionid' && c.domain === '.instagram.com'));
    assert.throws(() => P('a=b; c=d', ''), /选是 Instagram 还是 Facebook/);
    cs = P(JSON.stringify([{ domain: '.instagram.com', name: 'sessionid', value: 'v', path: '/', secure: true, httpOnly: true, expirationDate: future }, { domain: '.google.com', name: 'x', value: 'y' }]));
    assert.strictEqual(cs.length, 1, '只要 IG/FB 的');
    assert.throws(() => P('[{"domain":".google.com","name":"a","value":"b"}]'), /认不出/);
    // Share Your Cookies 导出码（与扩展 1.0.3 popup.js 同样的编码：btoa(JSON 用 ; 连接)）
    const syc = arr => Buffer.from(arr.map(o => JSON.stringify(o)).join(';'), 'latin1').toString('base64');
    const fbObjs = [
        { domain: '.facebook.com', expirationDate: future, hostOnly: false, httpOnly: false, name: 'c_user', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: '100000000000001' },
        { domain: '.facebook.com', expirationDate: future, hostOnly: false, httpOnly: true, name: 'xs', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: '12%3Aab;c%3D1' },
        { domain: '.facebook.com', hostOnly: false, httpOnly: false, name: 'presence', path: '/', secure: true, session: true, storeId: '0', value: 'C%7B%22t3%22%3A%5B%5D%7D' },
    ];
    cs = P(syc(fbObjs));
    assert.deepStrictEqual(cs.map(c => c.name), ['c_user', 'xs', 'presence'], 'Share Your Cookies 导出码应能识别');
    assert.strictEqual(cs[1].value, '12%3Aab;c%3D1', '值里带分号也不能拆坏');
    assert(cs[1].httpOnly && cs[2].session);
    cs = P(syc(fbObjs).replace(/(.{40})/g, '$1\n')); // 复制时被折行
    assert.strictEqual(cs.length, 3);
    assert.throws(() => P(syc([{ domain: '.google.com', name: 'SID', value: 'x', path: '/' }])), /这是 google\.com 的 Cookie/);
    assert.throws(() => P('aGVsbG8gd29ybGQgdGhpcyBpcyBub3QgY29va2llcw==', 'facebook'), /认不出/, '随便一段 base64 不能被当成一行 Cookie');
    const ck = path.join(require('os').tmpdir(), `vk-import-${process.pid}.txt`);
    let r = siteLogin.importCookies('c_user=1; xs=2', 'facebook', ck);
    assert(r.facebook && !r.instagram && !r.warning);
    r = siteLogin.importCookies(`# Netscape HTTP Cookie File\n#HttpOnly_.instagram.com\tTRUE\t/\tTRUE\t${Math.floor(future)}\tsessionid\tabc\n`, '', ck);
    assert(r.instagram && r.facebook, '导入 IG 不应覆盖已有的 FB');
    r = siteLogin.importCookies('datr=only', 'facebook', ck);
    assert(!r.facebook && r.instagram && /缺少 c_user/.test(r.warning), '重新导入 FB 替换旧 FB，缺 c_user 要提醒');
    require('fs').unlinkSync(ck);

    // Facebook 小组帖的帖子编号和视频编号不同，公开页与登录页字段也不同。
    const group = 'https://www.facebook.com/groups/123/permalink/456/';
    const out = { outputDir: require('os').tmpdir(), concurrency: 5 };
    const missing = { code: 1, stderr: 'ERROR: [facebook] 456: No video formats found!' };
    const info = { code: 0, stdout: JSON.stringify({ id: '789', extractor: 'facebook', title: 'test',
        webpage_url: 'https://www.facebook.com/watch/?v=789', formats: [{url:'https://example.org/file.mp4'}] }) };
    ytdlp._siteCookiesOverride = 'test.txt';
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: 'firefox' };
    script = [info];
    const video = await ytdlp.analyzeVideo(group);
    assert.strictEqual(video.webpage_url, group);
    assert(!calls.at(-1).args.some(a => a.startsWith('--cookies')));
    await ytdlp.downloadBatch([video], out);
    const cached = calls.at(-1);
    assert.strictEqual(argOf(cached.args, '--load-info-json'), '-');
    assert.strictEqual(JSON.parse(cached.input).id,'789');
    assert.strictEqual(argOf(cached.args,'--concurrent-fragments'),'5');
    assert(!cached.args.includes('--ignore-errors') && !cached.args.includes('--cookies'));
    script = [{code:1,stderr:'HTTP Error 403'}, {code:0}];
    await ytdlp.downloadBatch([video], out);
    assert.strictEqual(calls.at(-1).args.at(-1),group);
    script = [{code:1,stderr:'login required'},info];
    await ytdlp.analyzeVideo(group);
    assert.strictEqual(argOf(calls.at(-1).args,'--cookies'),'test.txt');
    ytdlp.clearAnalyzedVideos();
    script = [missing,missing];
    await assert.rejects(ytdlp.downloadBatch([video], out), /Facebook 没有返回/);
    script = [missing,info];
    await ytdlp.analyzeVideo('https://www.facebook.com/reel/789');
    assert(!calls.at(-1).args.includes('--cookies'));
    assert.strictEqual(script.length,0);
    assert(!ytdlp.cancelDownload('unknown').stopped);

    // YouTube：Shorts 分析失败后匿名直连，下载复用线路，手动代理始终保留。
    const yt = 'https://www.youtube.com/shorts/53BVSQuddxk';
    const watch = 'https://www.youtube.com/watch?v=53BVSQuddxk';
    const noFmt = { code: 1, stderr: 'ERROR: [youtube] 53BVSQuddxk: Requested format is not available' };
    const okYT = { code: 0, stdout: JSON.stringify({ title: 'test', webpage_url: watch }) };
    const proxy = 'socks5://127.0.0.1:1080';
    ytdlp._settingsOverride = { proxy: 'auto', cookies_browser: 'firefox' };
    const start = calls.length;
    script = [noFmt, okYT, { code: 0 }];
    const parsed = await ytdlp.analyzeVideo(yt);
    assert.strictEqual(parsed.url, watch);
    assert.strictEqual(argOf(calls.at(-2).args, '--proxy'), proxy);
    assert.strictEqual(argOf(calls.at(-1).args, '--proxy'), '');
    assert(!calls.at(-1).args.some(x => x.startsWith('--cookies')));
    await ytdlp.downloadBatch([parsed], { ...out, quality: '1080p' });
    assert.strictEqual(calls.length, start + 3);
    a = calls.at(-1).args;
    assert.strictEqual(argOf(a, '--proxy'), '');
    assert.strictEqual(argOf(a, '-S'), 'res:1080,vcodec:h264,acodec:aac');
    assert.deepStrictEqual(a.slice(-2), ['--', watch]);
    if (process.platform === 'win32' && process.env.YTDLP_PATH &&
        require('fs').existsSync(path.join(path.dirname(process.env.YTDLP_PATH), 'node.exe'))) {
        assert.strictEqual(argOf(a, '--js-runtimes'), 'node:' + path.join(path.dirname(process.env.YTDLP_PATH), 'node.exe'));
    }
    ytdlp.clearAnalyzedVideos();
    script = [{ code: 1, stderr: 'Sign in to confirm' }, okYT];
    await ytdlp.analyzeVideo(yt);
    assert.strictEqual(argOf(calls.at(-1).args, '--proxy'), '');
    ytdlp._settingsOverride = { proxy, cookies_browser: 'firefox' };
    script = [noFmt, noFmt];
    await assert.rejects(ytdlp.downloadVideo(yt, out), /YouTube 未返回/);
    for (const call of calls.slice(-2)) assert.strictEqual(argOf(call.args, '--proxy'), proxy);
    assert(!calls.at(-1).args.includes('--cookies-from-browser'));
    ytdlp._settingsOverride = { proxy: 'auto' };
    ytdlp.clearAnalyzedVideos();
    script = [noFmt, noFmt];
    await assert.rejects(ytdlp.analyzeVideo(yt), /YouTube 未返回/);
    assert.strictEqual(script.length, 0);
    script = [{ code: 1, stderr: 'Permission denied' }];
    await assert.rejects(ytdlp.downloadBatch([watch], out), /Permission denied/);
    script = [noFmt];
    await assert.rejects(ytdlp.analyzeVideo('https://youtube.com.invalid/shorts/53BVSQuddxk'), /Requested format/);
    assert(!calls.at(-1).args.includes('--js-runtimes'));
    assert.strictEqual(script.length, 0);
    console.log('test-ytdlp-network: ok');
})().catch(e => { console.error(e); process.exit(1); });
