'use strict';
// VideoKit Downloader 专版与高速多线程下载回归测试（离线，不联网）
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');

const calls = [];
let script = [];
cp.spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const step = script.shift() || { code: 0, stdout: '', stderr: '' };
    const p = new EventEmitter();
    p.pid = 99999;
    p.exitCode = null;
    p.stdin = new EventEmitter();
    const callRef = calls.at(-1);
    p.stdin.end = v => { callRef.input = v; };
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {
        p.exitCode = 1;
        p.emit('close', 1, 'SIGTERM');
    };
    setImmediate(() => {
        if (step.hang) return;
        if (step.stdout) p.stdout.emit('data', Buffer.from(step.stdout));
        if (step.stderr) p.stderr.emit('data', Buffer.from(step.stderr));
        p.exitCode = step.code ?? 0;
        p.emit('close', p.exitCode, null);
    });
    return p;
};

const ytdlp = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'ytdlp.js'));
const siteLogin = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'siteLogin.js'));
const trusted = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'trustedRenderer.js'));
const edition = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'edition.js'));

const argOf = (a, k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };

(async () => {
    // 1) 结构化进度解析
    let ev = ytdlp.parseProgressLine('VK_PROG| 64.5%| 14.2MiB/s|00:08|120.0MiB|NA|77.4MiB|mp4');
    assert.strictEqual(ev.stage, 'downloading');
    assert.strictEqual(ev.percent, 64.5);
    assert.strictEqual(ev.speed, '14.2MB/s');
    assert.strictEqual(ev.eta, '00:08');
    assert.strictEqual(ev.total, '120.0MB');
    assert.strictEqual(ev.downloaded, '77.4MB');

    ev = ytdlp.parseProgressLine('[Merger] Merging formats into "C:\\dl\\demo [abc].mp4"');
    assert.strictEqual(ev.stage, 'merging');
    assert.strictEqual(ev.filepath, 'C:\\dl\\demo [abc].mp4');

    ev = ytdlp.parseProgressLine('VK_FILE:C:\\dl\\final [abc].mp4');
    assert.strictEqual(ev.stage, 'file');
    assert.strictEqual(ev.filepath, 'C:\\dl\\final [abc].mp4');

    ev = ytdlp.parseProgressLine('[download] C:\\dl\\exists.mp4 has already been downloaded');
    assert.strictEqual(ev.stage, 'already');
    assert.strictEqual(ev.filepath, 'C:\\dl\\exists.mp4');

    // 2) Windows 系统代理规范化
    assert.strictEqual(ytdlp.normalizeWinSystemProxy('127.0.0.1:7890'), 'http://127.0.0.1:7890');
    assert.strictEqual(ytdlp.normalizeWinSystemProxy('http=127.0.0.1:7890;https=127.0.0.1:7890'), 'http://127.0.0.1:7890');
    assert.strictEqual(ytdlp.normalizeWinSystemProxy('socks=127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
    assert.strictEqual(ytdlp.normalizeWinSystemProxy('socks5://127.0.0.1:10808'), 'socks5://127.0.0.1:10808');

    // 3) downloadTask：多线程分片 + YouTube 10M 分块防限速 + 进度回调 + 最终文件路径
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-test-'));
    const fakeFile = path.join(tmpDir, 'Demo [dQw4w9WgXcQ].mp4');
    fs.writeFileSync(fakeFile, Buffer.alloc(1024));
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    const events = [];
    script = [{
        code: 0,
        stdout: [
            'VK_PROG| 25.0%| 8.5MiB/s|00:12|100.0MiB|NA|25.0MiB|mp4',
            '[Merger] Merging formats into "' + fakeFile + '"',
            'VK_FILE:' + fakeFile,
        ].join('\n') + '\n',
    }];
    const res = await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        quality: '1080p',
        ext: 'mp4',
        concurrency: 12,
        subtitles: true,
        subLang: 'zh-Hans',
        jobId: 'job-1',
        onProgress: e => events.push(e),
    });
    const a = calls.at(-1).args;
    assert.strictEqual(argOf(a, '--concurrent-fragments'), '12');
    assert.strictEqual(argOf(a, '--http-chunk-size'), '10M', 'YouTube 应启用 10M 分块防限速');
    assert.strictEqual(argOf(a, '--retries'), '5');
    assert.strictEqual(argOf(a, '--fragment-retries'), '5');
    assert(a.includes('--no-simulate') && a.includes('--print'));
    assert.strictEqual(res.filepath, fakeFile);
    assert.strictEqual(res.filesize, 1024);
    assert(events.some(e => e.stage === 'downloading' && e.percent === 25));
    assert(events.some(e => e.stage === 'merging'));
    assert(events.some(e => e.stage === 'done' && e.filepath === fakeFile));

    // 4) 非 YouTube 链接不强制加 --http-chunk-size，且支持音频 320K
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.facebook.com/reel/123456', {
        outputDir: tmpDir,
        audioOnly: true,
        ext: 'mp3',
        audioBitrate: '320K',
        concurrency: 8,
        naming: 'id_only',
        jobId: 'job-2',
    });
    const fbArgs = calls.at(-1).args;
    assert(!fbArgs.includes('--http-chunk-size'));
    assert.strictEqual(argOf(fbArgs, '--audio-format'), 'mp3');
    assert.strictEqual(argOf(fbArgs, '--audio-quality'), '320K');
    assert(argOf(fbArgs, '-o').endsWith('%(id)s.%(ext)s'));

    // 4.5) 字幕 429 限流时自动跳过字幕完成视频下载（绝不因字幕拖垮整个视频）
    script = [
        { code: 1, stderr: "ERROR: Unable to download video subtitles for 'zh-Hans': HTTP Error 429: Too Many Requests" },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const subFallback = await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        quality: '480p',
        ext: 'mp4',
        subtitles: true,
        subLang: 'zh-Hans',
        jobId: 'job-sub-429',
    });
    assert.strictEqual(subFallback.subtitle_skipped, true);
    assert.strictEqual(subFallback.filepath, fakeFile);
    assert(calls.at(-2).args.includes('--write-subs') && !calls.at(-1).args.includes('--write-subs'), '重试时应自动去掉字幕参数');

    // 4.6) 片段区间截取与去重归档参数校验
    assert.deepStrictEqual(ytdlp.buildSectionArgs('00:01:20', '00:03:00'), ['--download-sections', '*00:01:20-00:03:00', '--force-keyframes-at-cuts']);
    assert.deepStrictEqual(ytdlp.buildSectionArgs('', '00:00:45'), ['--download-sections', '*0-00:00:45', '--force-keyframes-at-cuts']);
    assert.deepStrictEqual(ytdlp.buildSectionArgs('bad', 'bad'), []);
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        sectionStart: '00:00:10',
        sectionEnd: '00:00:30',
        useArchive: true,
        jobId: 'job-section',
    });
    const secArgs = calls.at(-1).args;
    assert.strictEqual(argOf(secArgs, '--download-sections'), '*00:00:10-00:00:30');
    assert(!secArgs.includes('--download-archive'), '片段截取不应写入整片去重归档');

    // 4.7) aria2c 报错时自动无感回退原生下载器
    const fakeAria = path.join(tmpDir, 'aria2c.exe');
    fs.writeFileSync(fakeAria, 'stub');
    process.env.ARIA2C_PATH = fakeAria;
    script = [
        { code: 1, stderr: 'ERROR: aria2c exited with code 22' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const ariaRes = await ytdlp.downloadTask('https://www.facebook.com/reel/123456', {
        outputDir: tmpDir,
        useAria2: true,
        jobId: 'job-aria-fallback',
    });
    assert.strictEqual(ariaRes.filepath, fakeFile);
    assert(calls.at(-2).args.includes('--downloader') && !calls.at(-1).args.includes('--downloader'), 'aria2c 失败应自动降级原生下载');
    delete process.env.ARIA2C_PATH;

    // 5) 三站 Cookie 隔离：YouTube Cookie 独立保存、仅用于 YouTube 链接，不污染 IG/FB
    const baseCk = path.join(tmpDir, 'site_cookies.txt');
    const ytCk = siteLogin.youtubeCookiesFilePath(baseCk);
    const future = Date.now() / 1000 + 86400;
    const ytImport = siteLogin.importCookies(JSON.stringify([
        { domain: '.youtube.com', name: 'SAPISID', value: 'yt_tok', path: '/', secure: true, expirationDate: future },
    ]), '', baseCk);
    assert.strictEqual(ytImport.youtube, true);
    assert.strictEqual(ytImport.facebook, false);
    assert(fs.existsSync(ytCk) && !fs.existsSync(baseCk), 'YouTube Cookie 应存独立文件');

    const fbImport = siteLogin.importCookies('c_user=123; xs=456', 'facebook', baseCk);
    assert.strictEqual(fbImport.facebook, true);
    assert.strictEqual(fbImport.youtube, true, '导入 FB 不应影响已有 YouTube Cookie');

    ytdlp._siteCookiesOverride = baseCk;
    ytdlp._youtubeCookiesOverride = ytCk;
    const ytNet = await ytdlp.networkArgs({ proxy: 'none', cookies_browser: '', cookies_file: '' }, ['https://www.youtube.com/watch?v=abc12345678']);
    assert.strictEqual(argOf(ytNet.args, '--cookies'), ytCk);
    const fbNet = await ytdlp.networkArgs({ proxy: 'none', cookies_browser: '', cookies_file: '' }, ['https://www.facebook.com/reel/999']);
    assert.strictEqual(argOf(fbNet.args, '--cookies'), baseCk);
    ytdlp._siteCookiesOverride = undefined;
    ytdlp._youtubeCookiesOverride = undefined;

    // 6) 一体化登录自动感应判断（YouTube / Facebook 需 c_user+xs / Instagram 需 sessionid / 过期不认）
    const expired = Date.now() / 1000 - 100;
    assert.strictEqual(siteLogin.hasSessionSiteLogin([
        { domain: '.instagram.com', name: 'sessionid', value: 'x', expirationDate: future },
    ], 'instagram'), true);
    assert.strictEqual(siteLogin.hasSessionSiteLogin([
        { domain: '.instagram.com', name: 'sessionid', value: 'x', expirationDate: expired },
    ], 'instagram'), false);
    assert.strictEqual(siteLogin.hasSessionSiteLogin([
        { domain: '.facebook.com', name: 'c_user', value: '1', expirationDate: future },
    ], 'facebook'), false, 'Facebook 缺少 xs 不算登录完成');
    assert.strictEqual(siteLogin.hasSessionSiteLogin([
        { domain: '.facebook.com', name: 'c_user', value: '1', expirationDate: future },
        { domain: '.facebook.com', name: 'xs', value: '2', expirationDate: future },
    ], 'facebook'), true);
    assert.strictEqual(siteLogin.hasSessionSiteLogin([
        { domain: '.youtube.com', name: 'SAPISID', value: 'y', expirationDate: future },
    ], 'youtube'), true);

    // 6.5) CDP 客户端环回通信与 Cookie 格式归一化验证
    const cdpClient = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'cdpClient.js'));
    const norm = siteLogin.normalizeCdpCookies([
        { domain: '.youtube.com', name: 'SAPISID', value: 'v1', path: '/', expires: future, httpOnly: true, secure: true, session: false },
        { domain: 'www.youtube.com', name: 'PREF', value: 'v2', path: '/', expires: -1, httpOnly: false, secure: true, session: true },
    ]);
    assert.strictEqual(norm[0].hostOnly, false);
    assert.strictEqual(norm[0].session, false);
    assert.strictEqual(norm[1].hostOnly, true);
    assert.strictEqual(norm[1].session, true);
    const freePort = await cdpClient.getFreeLoopbackPort();
    assert(freePort > 1024 && freePort !== 9333);

    // 7) trustedRenderer 允许 downloader.html，edition 切换与中文命名「视频工具箱」正常
    const dlHtmlUrl = require('url').pathToFileURL(path.join(__dirname, '..', 'app', 'dist', 'downloader.html')).href;
    assert.strictEqual(trusted.isTrustedRendererUrl(dlHtmlUrl, { packaged: true }), true);
    process.env.VIDEOKIT_EDITION = 'downloader';
    const dlEd = edition.getEdition({ refresh: true });
    assert.strictEqual(dlEd.isDownloader, true);
    assert.strictEqual(dlEd.appName, '视频工具箱');
    delete process.env.VIDEOKIT_EDITION;
    assert.strictEqual(edition.getEdition({ refresh: true }).isDownloader, false);

    // 8) v2.1 大白话报错、清晰度帧率+预估大小解析、大播放列表默认 50 条上限防卡死
    assert(/磁盘空间不足/.test(ytdlp.explainYtDlpError('ERROR: [Errno 28] No space left on device')));
    assert(/429/.test(ytdlp.explainYtDlpError('HTTP Error 429: Too Many Requests')));
    assert(/会员专属/.test(ytdlp.explainYtDlpError('ERROR: Join this channel to get access to members-only content')));
    assert(/直播\/首播/.test(ytdlp.explainYtDlpError('ERROR: Premieres in 3 hours')));
    assert(/地区版权限制/.test(ytdlp.explainYtDlpError('The uploader has not made this video available in your country')));
    assert(/版权原因/.test(ytdlp.explainYtDlpError('This video is no longer available due to a copyright claim')));
    assert(/私密/.test(ytdlp.explainYtDlpError('ERROR: Private video. Sign in if you have been granted access')));
    assert(/年龄限制/.test(ytdlp.explainYtDlpError('Sign in to confirm your age')));
    assert(/删除或下架/.test(ytdlp.explainYtDlpError('ERROR: Video unavailable')));
    assert(/403/.test(ytdlp.explainYtDlpError('ERROR: unable to download video data: HTTP Error 403: Forbidden')));

    const qOpts = ytdlp.extractQualityOptions({
        duration: 100,
        formats: [
            { vcodec: 'none', acodec: 'mp4a.40.2', filesize: 2000000 },
            { vcodec: 'avc1.640028', acodec: 'none', width: 1920, height: 1080, fps: 60, filesize: 50000000 },
            { vcodec: 'avc1.4d401f', acodec: 'mp4a.40.2', width: 1280, height: 720, fps: 30, filesize: 22000000 },
        ],
    });
    assert.strictEqual(qOpts.length, 2);
    assert.strictEqual(qOpts[0].value, '1080p');
    assert.strictEqual(qOpts[0].fps, 60);
    assert.strictEqual(qOpts[0].bytes, 52000000, '分离流应自动加上最佳音轨体积');
    assert.strictEqual(qOpts[1].value, '720p');
    assert.strictEqual(qOpts[1].bytes, 22000000, '含音轨合流不应重复加音轨体积');

    script = [{
        code: 0,
        stdout: [
            JSON.stringify({ id: 'v1', title: 'Video 1', url: 'https://www.youtube.com/watch?v=v1', duration: 60 }),
            JSON.stringify({ id: 'v2', title: 'Video 2', url: 'https://www.youtube.com/watch?v=v2', duration: 90 }),
        ].join('\n') + '\n',
    }];
    const plRes = await ytdlp.analyzeVideo('https://www.youtube.com/playlist?list=PLtest', { maxEntries: 2 });
    assert.strictEqual(argOf(calls.at(-1).args, '--playlist-end'), '2');
    assert.strictEqual(plRes.is_playlist, true);
    assert.strictEqual(plRes.truncated, true);
    assert.strictEqual(plRes.entries.length, 2);

    script = [{
        code: 0,
        stdout: JSON.stringify({ id: 's1', title: 'Single', webpage_url: 'https://www.youtube.com/watch?v=s1', duration: 10, formats: [] }) + '\n',
    }];
    await ytdlp.analyzeVideo('https://www.youtube.com/watch?v=s1');
    assert.strictEqual(argOf(calls.at(-1).args, '--playlist-end'), '50', '默认解析应带 --playlist-end 50 防大频道卡死');

    // 9) v2.2 YouTube Mix 自动电台清洗、混合链接提取单视频链接、以及限速参数
    assert.strictEqual(
        ytdlp.normalizeAnalyzeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ&start_radio=1'),
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'YouTube RD 自动电台合集应自动清洗为单条视频'
    );
    assert.strictEqual(
        ytdlp.normalizeAnalyzeUrl('https://www.youtube.com/watch?v=abc123&list=PLxyz&index=3'),
        'https://www.youtube.com/watch?v=abc123&list=PLxyz&index=3',
        '普通播放列表链接默认保留列表以便用户勾选'
    );
    assert.strictEqual(
        ytdlp.extractSingleVideoUrl('https://www.youtube.com/watch?v=abc123&list=PLxyz&index=3'),
        'https://www.youtube.com/watch?v=abc123',
        '混合链接应提供可一键切换的单条视频链接'
    );
    assert.strictEqual(
        ytdlp.normalizeAnalyzeUrl('https://www.youtube.com/watch?v=abc123&list=PLxyz&index=3', { singleOnly: true }),
        'https://www.youtube.com/watch?v=abc123',
        'singleOnly=true 应强制只解析当前单条视频'
    );

    assert.strictEqual(ytdlp.normalizeLimitRate('10M'), '10M');
    assert.strictEqual(ytdlp.normalizeLimitRate('5'), '5M');
    assert.strictEqual(ytdlp.normalizeLimitRate(''), '');
    assert.strictEqual(ytdlp.normalizeLimitRate('0'), '');

    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        limitRate: '5M',
        jobId: 'job-rate',
    });
    assert.strictEqual(argOf(calls.at(-1).args, '--limit-rate'), '5M', '下载限速应透传给 yt-dlp --limit-rate');

    // 10) v2.3 极速下载实时元数据回填解析（VK_META）
    const metaEv = ytdlp.parseProgressLine('VK_META:测试标题 4K\t245\t某频道作者\thttps://i.ytimg.com/vi/abc/hqdefault.jpg');
    assert.strictEqual(metaEv.stage, 'meta');
    assert.strictEqual(metaEv.title, '测试标题 4K');
    assert.strictEqual(metaEv.duration, 245);
    assert.strictEqual(metaEv.uploader, '某频道作者');
    assert.strictEqual(metaEv.thumbnail, 'https://i.ytimg.com/vi/abc/hqdefault.jpg');

    const metaEvents = [];
    script = [{
        code: 0,
        stdout: [
            'VK_META:极速直下真实标题\t123\t作者A\thttps://example.com/t.jpg',
            'VK_FILE:' + fakeFile,
        ].join('\n') + '\n',
    }];
    await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        jobId: 'job-meta',
        onProgress: e => metaEvents.push(e),
    });
    assert(calls.at(-1).args.some(x => String(x).startsWith('before_dl:VK_META:')), 'downloadTask 应携带零开销实时元数据打印参数');
    assert(metaEvents.some(e => e.stage === 'meta' && e.title === '极速直下真实标题' && e.duration === 123));

    // 11) v2.4 仅音频自动嵌入专辑封面与元数据 + 封面异常时自动跳过继续下完
    script = [
        { code: 1, stderr: 'ERROR: EmbedThumbnail: could not embed thumbnail' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const audioRes = await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        audioOnly: true,
        ext: 'mp3',
        audioBitrate: '320K',
        jobId: 'job-audio-embed',
    });
    assert.strictEqual(audioRes.filepath, fakeFile);
    assert(calls.at(-2).args.includes('--embed-thumbnail') && calls.at(-2).args.includes('--embed-metadata'), '音频下载默认应携带嵌入封面与元数据参数');
    assert(!calls.at(-1).args.includes('--embed-thumbnail'), '封面嵌入报错时应自动回退跳过封面确保纯音频下完');

    // 12) v2.7 多语种音轨解析 & 防 YouTube 自动 AI 配音选择器
    const tracks = ytdlp.extractAudioTracks({
        formats: [
            { format_id: '137', vcodec: 'avc1', acodec: 'none', height: 1080 },
            { format_id: '140-zh', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, language: 'zh-Hans', language_preference: -1, format_note: 'Chinese (auto-dubbed), medium' },
            { format_id: '140-en', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, language: 'en', language_preference: 10, format_note: 'English (original), medium' },
            { format_id: '140-pt', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, language: 'pt', language_preference: -1, format_note: 'Portuguese (dubbed), medium' },
        ],
    });
    assert.strictEqual(tracks.length, 3);
    assert.strictEqual(tracks[0].lang, 'en');
    assert.strictEqual(tracks[0].original, true, '原声音轨应排第一位');
    assert(tracks[0].label.includes('原声'));
    assert(tracks.some(t => t.lang === 'zh-Hans' && t.dubbed));
    assert(ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original' }).includes('format_note*=original'));
    assert(!/!\*\?=/.test(ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original' })), '否定匹配必须写成 !*=? 而非 !*?=');
    assert(!/!\*\?=/.test(ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original', audioOnly: true })));
    assert.strictEqual(ytdlp.buildFormatSelector({ isYt: false, audioLang: 'original' }), 'bv*+ba/b');
    assert.strictEqual(ytdlp.buildFormatSelector({ isYt: true, audioLang: 'pt' }), 'bv*+ba[language^=pt]/bv*+ba/b');
    assert.strictEqual(ytdlp.buildFormatSelector({ isYt: true, audioFormatId: '140-pt' }), 'bv*+140-pt/bv*+ba/b');

    // 13) v2.7 官方章节提取 + 默认内嵌章节书签 + 按章节拆分成独立文件
    const chaps = ytdlp.extractChapters({
        chapters: [
            { start_time: 0, end_time: 120, title: 'Intro' },
            { start_time: 120, end_time: 360, title: 'Main Song' },
            { start_time: 500, end_time: 400, title: 'Invalid' },
        ],
    });
    assert.strictEqual(chaps.length, 2);
    assert.strictEqual(chaps[1].title, 'Main Song');
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        splitChapters: true,
        sponsorBlock: 'remove_sponsor',
        codecPref: 'best_codec',
        subFolder: 'My:Invalid*Playlist?',
        jobId: 'job-v27-split',
    });
    const spArgs = calls.at(-1).args;
    assert(spArgs.includes('--split-chapters'), '应启用 --split-chapters');
    assert.strictEqual(argOf(spArgs, '--sponsorblock-remove'), 'sponsor', '应启用 SponsorBlock 去赞助');
    assert(!argOf(spArgs, '-S').includes('vcodec:h264'), 'best_codec 不应强制降级 h264');
    assert.strictEqual(ytdlp.sanitizeSubfolderName('My:Invalid*Playlist?'), 'My Invalid Playlist');

    // 14) v2.7 纯字幕模式（SRT + 自动生成干净纯文本 TXT 文稿）& 软字幕内封降级兜底
    const plain = ytdlp.srtToPlainText([
        '1',
        '00:00:01,000 --> 00:00:03,000',
        '<i>Hello world</i>',
        '',
        '2',
        '00:00:03,000 --> 00:00:05,000',
        'Hello world',
        'Second line here',
    ].join('\n'));
    assert.strictEqual(plain, 'Hello world\nSecond line here\n', '应去掉序号、时间轴、标签及连续重复滚动行');

    const subDir = path.join(tmpDir, 'sub-only-out');
    fs.mkdirSync(subDir, { recursive: true });
    const fakeSrt = path.join(subDir, 'Demo [abc].en.srt');
    fs.writeFileSync(fakeSrt, '1\n00:00:00,000 --> 00:00:02,000\nGrace and peace.\n', 'utf8');
    script = [{
        code: 0,
        stdout: `[info] Writing video subtitles to: ${fakeSrt}\n`,
    }];
    const subOnlyRes = await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: subDir,
        subtitleOnly: true,
        subOnlyFormat: 'srt_txt',
        subLang: 'zh-Hans,en',
        jobId: 'job-sub-only',
    });
    assert.strictEqual(subOnlyRes.subtitle_only, true);
    assert(calls.at(-1).args.includes('--skip-download'), '纯字幕模式应带 --skip-download');
    const genTxt = fakeSrt.replace(/\.srt$/, '.txt');
    assert(fs.existsSync(genTxt), '应自动在旁生成纯文本 TXT 文稿');
    assert.strictEqual(fs.readFileSync(genTxt, 'utf8').trim(), 'Grace and peace.');

    // 内封软字幕遇容器不兼容自动降级外挂 SRT
    script = [
        { code: 1, stderr: 'ERROR: EmbedSubtitle: could not embed subtitle codec mov_text' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const embedFallback = await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        subtitles: true,
        embedSubs: true,
        subLang: 'zh-Hans,en',
        jobId: 'job-embed-fallback',
    });
    assert(calls.at(-2).args.includes('--embed-subs') && !calls.at(-1).args.includes('--embed-subs'));
    assert(/外挂 SRT/.test(embedFallback.subtitle_warning));

    // 15) v2.7 YouTube 多客户端抗 403 兜底 + 直播 --live-from-start + 频道追更持久化
    script = [
        { code: 1, stderr: 'ERROR: unable to download video data: HTTP Error 403: Forbidden' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const yt403 = await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ', {
        outputDir: tmpDir,
        liveFromStart: true,
        isLive: true,
        jobId: 'job-yt-403-live',
    });
    assert.strictEqual(yt403.client_fallback_used, true);
    assert(calls.at(-1).args.includes('--extractor-args') && calls.at(-1).args.includes('--live-from-start'));

    const settingsSvc = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'settings.js'));
    process.env.VIDEOKIT_RECOVERY_DATA = path.join(tmpDir, 'data-subs');
    const savedSubs = settingsSvc.saveDownloadSubscriptions([
        { url: 'https://www.youtube.com/@testchannel', title: '测试频道', platform: 'youtube', seen_ids: ['a1', 'a2'] },
        { url: 'not-a-url', title: '非法项' },
    ]);
    assert.strictEqual(savedSubs.items.length, 1);
    assert.strictEqual(settingsSvc.loadDownloadSubscriptions().items[0].title, '测试频道');
    delete process.env.VIDEOKIT_RECOVERY_DATA;

    // 16) v2.8 链接拆壳清洗 + 极速下载 --no-playlist 防 Mix 失控 + 片段防覆盖命名
    assert.strictEqual(ytdlp.unwrapAndCleanUrl('youtu.be/dQw4w9WgXcQ?si=track123'), 'https://youtu.be/dQw4w9WgXcQ');
    assert.strictEqual(
        ytdlp.unwrapAndCleanUrl('https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ%26fbclid%3Dabc'),
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    );
    assert.strictEqual(
        ytdlp.unwrapAndCleanUrl('https://www.youtube.com/attribution_link?u=%2Fwatch%3Fv%3DdQw4w9WgXcQ%26feature%3Dshare'),
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
    );
    assert.strictEqual(
        ytdlp.unwrapAndCleanUrl('https://www.google.com/url?q=https://fxtwitter.com/user/status/12345?s=20'),
        'https://x.com/user/status/12345'
    );
    assert.strictEqual(ytdlp.detectPlatform('https://xhslink.com/a/xyz'), 'xiaohongshu');
    assert.strictEqual(ytdlp.detectPlatform('https://www.threads.net/@u/post/1'), 'threads');
    assert.strictEqual(ytdlp.detectPlatform('https://redd.it/abc'), 'reddit');
    assert.strictEqual(ytdlp.detectPlatform('https://vimeo.com/123'), 'vimeo');
    assert.strictEqual(ytdlp.detectPlatform('https://www.twitch.tv/videos/123'), 'twitch');
    assert.strictEqual(ytdlp.detectPlatform('https://pin.it/abc'), 'pinterest');
    assert.strictEqual(ytdlp.sanitizeSubfolderName('CON'), 'CON_dir');

    // fb.com & instagr.am 也能自动带上已导入的 IG/FB Cookie
    ytdlp._siteCookiesOverride = baseCk;
    fs.writeFileSync(baseCk, '# Netscape HTTP Cookie File\n');
    const fbComNet = await ytdlp.networkArgs({ proxy: 'none', cookies_browser: '', cookies_file: '' }, ['https://fb.com/share/r/abc']);
    const igShortNet = await ytdlp.networkArgs({ proxy: 'none', cookies_browser: '', cookies_file: '' }, ['https://instagr.am/reel/abc']);
    assert.strictEqual(argOf(fbComNet.args, '--cookies'), baseCk);
    assert.strictEqual(argOf(igShortNet.args, '--cookies'), baseCk);
    ytdlp._siteCookiesOverride = undefined;

    // downloadTask 自动清洗 Mix 并带 --no-playlist + MP4 faststart + strict_h264 + forceIpv4 + referer + 片段防覆盖文件名
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ&start_radio=1', {
        outputDir: tmpDir,
        quality: '1080p',
        ext: 'mp4',
        codecPref: 'strict_h264',
        sectionStart: '00:01:20',
        sectionEnd: '00:03:00',
        customTitle: '01 - Main Chapter',
        forceIpv4: true,
        referer: 'https://example.org/course',
        jobId: 'job-v28-compat',
    });
    const v28Args = calls.at(-1).args;
    assert(v28Args.includes('--no-playlist'), 'downloadTask 必须携带 --no-playlist 防止误下整张列表');
    assert.strictEqual(v28Args.at(-1), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'Mix 链接应在下载前清洗为单视频链接');
    assert(argOf(v28Args, '-o').includes('(00_01_20-00_03_00)'), '片段截取文件名必须含时间段防多段互相覆盖');
    assert(argOf(v28Args, '-o').includes('01 - Main Chapter'), '章节自定义标题应写入文件名');
    assert.strictEqual(argOf(v28Args, '--postprocessor-args'), 'Merger+ffmpeg:-movflags +faststart');
    assert(argOf(v28Args, '-S').startsWith('res:1080,vcodec:h264,acodec:aac'), '兼容模式须分辨率优先，防误选 360p 合流格式');
    assert(argOf(v28Args, '-f').startsWith('bv*[vcodec^=avc]+ba[acodec^=mp4a]'), '兼容模式须限定 H.264 视频 + AAC 音频');
    assert(v28Args.includes('--force-ipv4'));
    assert.strictEqual(argOf(v28Args, '--referer'), 'https://example.org/course');

    // 17) v2.8 国内 VPN 自动代理 + 过期 YouTube Cookie：代理+Cookie 失败 → 直连超时 → 自动补试「保留代理+匿名」成功
    const origDetect = ytdlp.detectLocalProxy;
    ytdlp.detectLocalProxy = async () => 'socks5://127.0.0.1:1080';
    ytdlp._settingsOverride = { proxy: 'auto', cookies_browser: 'firefox', cookies_file: '' };
    ytdlp.clearAnalyzedVideos();
    script = [
        { code: 1, stderr: "ERROR: [youtube] v9: Sign in to confirm you're not a bot" },
        { code: 1, stderr: 'ERROR: Failed to connect to www.youtube.com port 443' },
        { code: 0, stdout: JSON.stringify({ id: 'v9', title: 'Proxy Anon OK', webpage_url: 'https://www.youtube.com/watch?v=v9' }) + '\n' },
    ];
    const proxyAnonRes = await ytdlp.analyzeVideo('https://www.youtube.com/watch?v=v9');
    assert.strictEqual(proxyAnonRes.title, 'Proxy Anon OK');
    assert.strictEqual(argOf(calls.at(-1).args, '--proxy'), 'socks5://127.0.0.1:1080', '第 3 步应保留代理');
    assert(!calls.at(-1).args.includes('--cookies-from-browser'), '第 3 步应去掉失效 Cookie 匿名重试');
    ytdlp.detectLocalProxy = origDetect;
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };

    // 18) v2.8 新大白话报错翻译 + 安全清理残留 .part / .ytdl 碎片（保护活跃文件与正式视频）
    assert(/只包含图片/.test(ytdlp.explainYtDlpError('ERROR: [Instagram] x: There is no video in this post')));
    assert(/SSL|证书/.test(ytdlp.explainYtDlpError('SSL: CERTIFICATE_VERIFY_FAILED')));
    assert(/暂不支持/.test(ytdlp.explainYtDlpError('ERROR: Unsupported URL: https://example.com')));
    assert(/404/.test(ytdlp.explainYtDlpError('HTTP Error 404: Not Found')));
    assert(/风控|安全验证/.test(ytdlp.explainYtDlpError('Instagram sent an empty media response')));

    const tempCleanDir = path.join(tmpDir, 'clean-temps');
    fs.mkdirSync(tempCleanDir, { recursive: true });
    const oldPart = path.join(tempCleanDir, 'broken.mp4.part');
    const oldYtdl = path.join(tempCleanDir, 'broken.ytdl');
    const freshPart = path.join(tempCleanDir, 'active.mp4.part');
    const keepMp4 = path.join(tempCleanDir, 'good.mp4');
    fs.writeFileSync(oldPart, '12345');
    fs.writeFileSync(oldYtdl, '123');
    fs.writeFileSync(freshPart, 'active');
    fs.writeFileSync(keepMp4, 'realvideo');
    const past = new Date(Date.now() - 20000);
    fs.utimesSync(oldPart, past, past);
    fs.utimesSync(oldYtdl, past, past);
    const cleaned = ytdlp.cleanDownloadTempFiles(tempCleanDir);
    assert.strictEqual(cleaned.removed_count, 2);
    assert(!fs.existsSync(oldPart) && !fs.existsSync(oldYtdl), '陈旧碎片应被清理');
    assert(fs.existsSync(freshPart) && fs.existsSync(keepMp4), '5 秒内活跃文件与正式 MP4 必须保留');

    // 19) v2.9 独立专版默认直连（不使用 VPN）、aria2c 进度解析、YouTube 解析复用、SOCKS5→HTTP 真实环回隧道
    process.env.VIDEOKIT_EDITION = 'downloader';
    edition.getEdition({ refresh: true });
    process.env.VIDEOKIT_RECOVERY_DATA = path.join(tmpDir, 'fresh-dl-data');
    assert.strictEqual(settingsSvc.loadDownloadSettings().proxy, 'none', '下载专版默认必须为直连（不使用 VPN）');
    delete process.env.VIDEOKIT_EDITION;
    edition.getEdition({ refresh: true });
    assert.strictEqual(settingsSvc.loadDownloadSettings().proxy, 'auto', '原版完整软件默认配置不受影响');
    delete process.env.VIDEOKIT_RECOVERY_DATA;

    const ariaEv = ytdlp.parseProgressLine('[#1a2b3c 18.4MiB/100.0MiB(18%) CN:16 DL:42.5MiB ETA:2s]');
    assert.strictEqual(ariaEv.stage, 'downloading');
    assert.strictEqual(ariaEv.percent, 18);
    assert.strictEqual(ariaEv.speed, '42.5MB/s');
    assert.strictEqual(ariaEv.downloaded, '18.4MB');
    assert.strictEqual(ariaEv.total, '100.0MB');
    assert.strictEqual(ariaEv.eta, '2s');
    assert.strictEqual(ariaEv.connections, 16);

    // YouTube 解析结果 3 分钟复用（--load-info-json -，跳过二次拉网页与 JS 签名）
    ytdlp.clearAnalyzedVideos();
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    const ytReuseUrl = 'https://www.youtube.com/watch?v=reuse123456';
    script = [
        {
            code: 0,
            stdout: JSON.stringify({
                id: 'reuse123456',
                title: 'Fast Reuse Video',
                webpage_url: ytReuseUrl,
                duration: 90,
                formats: [{ format_id: '137', vcodec: 'avc1', acodec: 'mp4a', height: 1080, url: 'https://example.com/v.mp4' }],
            }) + '\n',
        },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    await ytdlp.analyzeVideo(ytReuseUrl);
    await ytdlp.downloadTask(ytReuseUrl, { outputDir: tmpDir, jobId: 'job-yt-reuse' });
    assert.strictEqual(argOf(calls.at(-1).args, '--load-info-json'), '-', 'YouTube 已解析视频下载应复用 info.json 秒开');
    assert.strictEqual(JSON.parse(calls.at(-1).input).id, 'reuse123456');

    // 真实环回测试：本地假目标服务 ← 本地假 SOCKS5 代理 ← socksHttpBridge ← HTTP CONNECT 客户端
    const net = require('net');
    const bridgeMod = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'socksHttpBridge.js'));
    const targetSrv = net.createServer(sock => { sock.end('HELLO_ARIA2_16X'); });
    await new Promise(r => targetSrv.listen(0, '127.0.0.1', r));
    const targetPort = targetSrv.address().port;

    const fakeSocks = net.createServer(client => {
        let state = 0;
        let buf = Buffer.alloc(0);
        let upstream = null;
        client.on('data', chunk => {
            if (upstream) { upstream.write(chunk); return; }
            buf = Buffer.concat([buf, chunk]);
            if (state === 0 && buf.length >= 3) {
                buf = buf.subarray(3);
                state = 1;
                client.write(Buffer.from([0x05, 0x00]));
            }
            if (state === 1 && buf.length >= 5) {
                const atyp = buf[3];
                const dlen = atyp === 0x03 ? buf[4] : 4;
                const need = atyp === 0x03 ? 5 + dlen + 2 : 10;
                if (buf.length < need) return;
                const port = buf.readUInt16BE(need - 2);
                const rest = buf.subarray(need);
                upstream = net.connect({ host: '127.0.0.1', port }, () => {
                    client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
                    if (rest.length) upstream.write(rest);
                });
                upstream.pipe(client);
                upstream.on('error', () => client.destroy());
            }
        });
    });
    await new Promise(r => fakeSocks.listen(0, '127.0.0.1', r));
    const socksPort = fakeSocks.address().port;

    const bridge = await bridgeMod.createSocksHttpBridge(`socks5://127.0.0.1:${socksPort}`);
    assert(bridge.authToken && bridge.proxyAuthHeader && bridge.proxyAuthHeader.startsWith('Basic '), 'SOCKS5→HTTP 桥默认必须开启随机令牌鉴权');
    const unauthResp = await new Promise((resolve, reject) => {
        const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
            c.write(`CONNECT example.test:${targetPort} HTTP/1.1\r\nHost: example.test:${targetPort}\r\n\r\n`);
        });
        let raw = '';
        c.on('data', d => { raw += d.toString('utf8'); });
        c.on('end', () => resolve(raw));
        c.on('error', reject);
    });
    assert(unauthResp.includes('407 Proxy Authentication Required'), '无 Proxy-Authorization 时应默认返回 407 拒绝访问');
    const tunneled = await new Promise((resolve, reject) => {
        const c = net.connect({ host: '127.0.0.1', port: bridge.port }, () => {
            c.write(`CONNECT example.test:${targetPort} HTTP/1.1\r\nHost: example.test:${targetPort}\r\nProxy-Authorization: ${bridge.proxyAuthHeader}\r\n\r\n`);
        });
        let raw = '';
        c.on('data', d => { raw += d.toString('utf8'); });
        c.on('end', () => resolve(raw));
        c.on('error', reject);
    });
    assert(tunneled.includes('200 Connection Established') && tunneled.includes('HELLO_ARIA2_16X'), 'SOCKS5→HTTP 隧道携带鉴权应完整贯通数据');
    await bridge.close();

    // 验证 aria2c 在 SOCKS5 代理下也能自动桥接并启用 16 线程 + 64M 缓存 + geom 防拖尾 + dash,m3u8:native，且通过受限临时 --conf-path 传鉴权（命令行不泄露密码）
    const fakeAria2 = path.join(tmpDir, 'aria2c.exe');
    fs.writeFileSync(fakeAria2, 'stub');
    process.env.ARIA2C_PATH = fakeAria2;
    ytdlp._settingsOverride = { proxy: `socks5://127.0.0.1:${socksPort}`, cookies_browser: '', cookies_file: '' };
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://vimeo.com/123456789', {
        outputDir: tmpDir,
        useAria2: true,
        jobId: 'job-aria-socks',
    });
    const aArgs = calls.at(-1).args;
    const dlArgsStr = argOf(aArgs, '--downloader-args') || '';
    assert(aArgs.includes('dash,m3u8:native'), '应仅对 HTTP 直链走 aria2c、分片流走原生多线程');
    assert(dlArgsStr.includes('--disk-cache=64M') && dlArgsStr.includes('--stream-piece-selector=geom'), 'aria2c 应带 64M 写缓冲与 geom 防拖尾');
    const confMatch = dlArgsStr.match(/--conf-path="([^"]+)"/);
    assert(confMatch && /vk-aria-[a-f0-9]+\.conf$/i.test(confMatch[1]), 'SOCKS5 代理下应通过本地受限 --conf-path 桥接给 aria2c');
    assert(!dlArgsStr.includes('all-proxy-passwd') && !/@127\.0\.0\.1/.test(dlArgsStr), 'aria2c 命令行参数不得暴露代理认证凭据');
    assert.strictEqual(fs.existsSync(confMatch[1]), false, '任务结束后临时 aria2c 代理配置文件应自动清理');

    // YouTube 即使开启 aria2c 也必须走原生高速直连（googlevideo 对 aria2c 每条连接限速约 0.15MB/s）
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.youtube.com/watch?v=ytNative001', {
        outputDir: tmpDir,
        useAria2: true,
        jobId: 'job-yt-native',
    });
    const ytArgs = calls.at(-1).args;
    assert(!ytArgs.includes('--downloader') && !ytArgs.includes('--downloader-args'), 'YouTube 不应使用 aria2c 外部下载器');
    assert.strictEqual(argOf(ytArgs, '--http-chunk-size'), '10M', 'YouTube 原生下载应使用 10M 分块');

    // 原生分块下载的平滑速度：按实际下载量计算，不受分块切换导致的瞬时速度乱跳影响
    assert.strictEqual(ytdlp.parseByteLabel('10.00MB'), 10 * 1024 * 1024);
    assert.strictEqual(ytdlp.parseByteLabel('512KiB'), 512 * 1024);
    assert(Number.isNaN(ytdlp.parseByteLabel('Unknown')));
    const sm = ytdlp.createSpeedSmoother(3000);
    assert.strictEqual(sm(0, 1000), null, '样本不足 0.8 秒时不出数');
    sm(20 * 1024 * 1024, 2000);
    const bpsSm = sm(40 * 1024 * 1024, 3000);
    assert(Math.abs(bpsSm / (1024 * 1024) - 20) < 0.01, `平滑速度应为 20MB/s，实际 ${bpsSm}`);
    assert.strictEqual(ytdlp.formatSpeedLabel(bpsSm), '20.00MB/s');
    assert.strictEqual(sm(1024, 3500), null, '切换到下一路流（字节数回落）时应重置窗口');
    assert.strictEqual(ytdlp.formatEtaLabel(160), '02:40');
    assert.strictEqual(ytdlp.formatEtaLabel(3725), '1:02:05');
    delete process.env.ARIA2C_PATH;
    ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };
    fakeSocks.close();
    targetSrv.close();

    // 20) v3.0 三站公开视频免登录直下 + Win11 兼容加固回归测试
    const igEmbedMod = require('../app/electron/services/instagramEmbed');
    assert.deepStrictEqual(
        igEmbedMod.extractInstagramShortcode('https://www.instagram.com/reels/C8xYz123Ab_/'),
        { kind: 'reel', shortcode: 'C8xYz123Ab_' },
        '应提取 Instagram reels shortcode'
    );
    assert.strictEqual(igEmbedMod.isFacebookShareUrl('https://www.facebook.com/share/r/1AbCdEfGh/'), true);
    assert.strictEqual(igEmbedMod.isFacebookShareUrl('https://fb.watch/abc123XYZ/'), true);
    assert.strictEqual(igEmbedMod.isFacebookShareUrl('https://www.facebook.com/reel/987654321'), false);

    const sampleEmbedHtml = `<html><head><title>IG</title></head><body><script>
      var d = {"username":"demo_creator","video_duration":18.6,"display_url":"https:\\/\\/scontent.cdninstagram.com\\/t.jpg?a=1\\u0026b=2","video_url":"https:\\/\\/scontent.cdninstagram.com\\/v.mp4?oh=abc\\u0026oe=999","edge_media_to_caption":{"edges":[{"node":{"text":"Sunny Beach Reel \\u2728"}}]}};
    </script></body></html>`;
    const parsedEmbed = igEmbedMod.parseInstagramEmbedHtml(sampleEmbedHtml, 'C8xYz123Ab_', 'https://www.instagram.com/reel/C8xYz123Ab_/');
    assert(parsedEmbed && parsedEmbed.video_url === 'https://scontent.cdninstagram.com/v.mp4?oh=abc&oe=999', '应正确反转义 IG embed video_url');
    assert.strictEqual(parsedEmbed.uploader, 'demo_creator');
    assert.strictEqual(parsedEmbed.duration, 19);
    assert(parsedEmbed.title.includes('Sunny Beach Reel'));

    // aria2c 启动期 0B/0B 无百分比进度行也应能正确解析
    const pAriaInit = ytdlp.parseProgressLine('[#6d71dc 0B/0B CN:1 DL:0B]');
    assert(pAriaInit && pAriaInit.stage === 'downloading' && pAriaInit.percent === 0 && pAriaInit.connections === 1, 'aria2c 启动期 0B/0B 行应解析为 0%');

    // Instagram 未登录 analyzeVideo + downloadTask 应无缝走公开 Embed 免登录兜底并复用直链
    ytdlp.clearAnalyzedVideos();
    let igEmbedFetchCount = 0;
    ytdlp._fetchInstagramEmbed = async (u) => {
        igEmbedFetchCount++;
        return {
            id: 'C8xYz123Ab_',
            title: 'Public IG Reel Demo',
            uploader: 'demo_creator',
            thumbnail: 'https://scontent.cdninstagram.com/t.jpg',
            duration: 18,
            video_url: 'https://scontent.cdninstagram.com/direct_video.mp4?tok=1',
            webpage_url: u,
            platform: 'instagram',
            is_video: true,
        };
    };
    script = [{ code: 1, stderr: 'ERROR: [Instagram] C8xYz123Ab_: Requested content is not available, rate-limit reached or login required.' }];
    const igInfo = await ytdlp.analyzeVideo('https://www.instagram.com/reel/C8xYz123Ab_/', { clientFallback: true });
    assert.strictEqual(igInfo.anonymous_embed, true, 'IG 公开视频应触发免登录 embed 解析');
    assert.strictEqual(igInfo.title, 'Public IG Reel Demo');
    assert.strictEqual(igEmbedFetchCount, 1);

    // 紧接着下载同一条 IG 链接，应直接复用刚才的免登录直链，不再重复撞 IG 登录墙
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    const igRes = await ytdlp.downloadTask('https://www.instagram.com/reel/C8xYz123Ab_/', { outputDir: tmpDir, jobId: 'job-ig-embed-reuse' });
    assert.strictEqual(igRes.ig_embed_used, true, '应标记使用了 IG 免登录直解');
    assert.strictEqual(igEmbedFetchCount, 1, '分析后立即下载应复用直链，不重复抓取 embed');
    assert.strictEqual(calls.at(-1).args.at(-1), 'https://scontent.cdninstagram.com/direct_video.mp4?tok=1');

    // 未经过分析直接下载 IG 链接，遇 login required 时也应自动触发免登录兜底
    ytdlp.clearAnalyzedVideos();
    script = [
        { code: 1, stderr: 'ERROR: [Instagram] login required to view this video' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const igDirectRes = await ytdlp.downloadTask('https://www.instagram.com/reel/DirectNoAnalyze/', { outputDir: tmpDir, jobId: 'job-ig-direct-embed' });
    assert.strictEqual(igDirectRes.ig_embed_used, true, '直接下载 IG 遇登录墙应自动走免登录兜底');
    assert.strictEqual(calls.at(-1).args.at(-1), 'https://scontent.cdninstagram.com/direct_video.mp4?tok=1');

    // YouTube 双阶免登录客户端兜底：默认失败 → Tier 1 失败 → Tier 2 (ios,mweb,web_embedded) 成功
    ytdlp.clearAnalyzedVideos();
    script = [
        { code: 1, stderr: 'ERROR: Sign in to confirm you’re not a bot' },
        { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const ytTier2 = await ytdlp.downloadTask('https://www.youtube.com/watch?v=tier2test99', { outputDir: tmpDir, jobId: 'job-yt-tier2' });
    assert.strictEqual(ytTier2.client_fallback_used, true);
    assert.strictEqual(ytTier2.client_fallback_tier, 2, 'YouTube 应支持自动升档到第 2 阶免登录客户端');
    assert(calls.at(-2).args.includes('youtube:player_client=visionos,tv_embedded'), '第 1 阶应优先使用直出 1080p/4K 的高清免登录客户端组');
    assert(calls.at(-1).args.includes('youtube:player_client=ios,mweb,web_embedded'), '第 2 阶应使用 ios,mweb,web_embedded');
    assert(calls.at(-1).args.includes('--force-ipv4'), '免登录回退应附加 --force-ipv4');

    // 验证 The page needs to be reloaded 偶发报错也能 100% 自动触发高清备用客户端兜底
    ytdlp.clearAnalyzedVideos();
    script = [
        { code: 1, stderr: 'ERROR: [youtube] IJoq8LI2el4: The page needs to be reloaded.' },
        { code: 0, stdout: JSON.stringify({ id: 'IJoq8LI2el4', title: 'Reload Fallback OK', webpage_url: 'https://www.youtube.com/watch?v=IJoq8LI2el4', duration: 600, formats: [{ format_id: '136', ext: 'mp4', protocol: 'https', width: 1280, height: 720, vcodec: 'avc1', acodec: 'none', url: 'https://rr1.googlevideo.com/v136' }, { format_id: '140', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a', url: 'https://rr1.googlevideo.com/a140' }] }) + '\n' },
    ];
    const reloadFallback = await ytdlp.resolvePlayableInfo('https://www.youtube.com/watch?v=IJoq8LI2el4', { singleOnly: true });
    assert.strictEqual(reloadFallback.summary.title, 'Reload Fallback OK', 'page needs to be reloaded 应自动无感切入备用高清通道');
    assert(reloadFallback.summary.available_heights.includes(720));

    // 21) v3.3 YouTube Cookie SABR 锁 360p (exit code 0) 自动剥离 Cookie 提档至 1080p/4K；私密视频提档失败时安全保留原认证流
    ytdlp.clearAnalyzedVideos();
    ytdlp._youtubeCookiesOverride = ytCk;
    const sabr360Json = JSON.stringify({
        id: 'sabr360demo',
        title: 'SABR 360p Degraded Video',
        webpage_url: 'https://www.youtube.com/watch?v=sabr360demo',
        duration: 2854,
        formats: [
            { format_id: '18', ext: 'mp4', protocol: 'https', width: 640, height: 360, vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/v18' },
        ],
    });
    const upgraded1080Json = JSON.stringify({
        id: 'sabr360demo',
        title: 'SABR 360p Degraded Video',
        webpage_url: 'https://www.youtube.com/watch?v=sabr360demo',
        duration: 2854,
        formats: [
            { format_id: '18', ext: 'mp4', protocol: 'https', width: 640, height: 360, vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/v18' },
            { format_id: '137', ext: 'mp4', protocol: 'https', width: 1920, height: 1080, vcodec: 'avc1.640028', acodec: 'none', url: 'https://rr1.googlevideo.com/v137' },
            { format_id: '140', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, url: 'https://rr1.googlevideo.com/a140' },
        ],
    });
    assert.strictEqual(ytdlp.needsYoutubeHdUpgrade(JSON.parse(sabr360Json)), true, '仅含 360p itag=18 应触发高清提档');
    assert.strictEqual(ytdlp.needsYoutubeHdUpgrade(JSON.parse(upgraded1080Json)), false, '已含 1080p 分离流不应重复触发提档');

    script = [
        { code: 0, stdout: sabr360Json + '\n' },
        { code: 0, stdout: upgraded1080Json + '\n' },
    ];
    const upgradedPlay = await ytdlp.resolvePlayableInfo('https://www.youtube.com/watch?v=sabr360demo', { singleOnly: true });
    assert(upgradedPlay.summary.available_heights.includes(1080), '应从 360p 自动提档至 1080p');
    assert.strictEqual(upgradedPlay.route.isPublic, true, '提档后应标记为公开无 Cookie 线路防止 googlevideo 403');
    assert(!calls.at(-1).args.includes('--cookies'), '高清提档探测必须剥离触发 SABR 的 Cookie');
    assert(calls.at(-1).args.includes('youtube:player_client=visionos,tv_embedded'));

    // 私密/会员专属视频：免登录提档报错时，必须完整保留原登录态解析出的可播 360p 流而不报错崩溃
    ytdlp.clearAnalyzedVideos();
    script = [
        { code: 0, stdout: sabr360Json + '\n' },
        { code: 1, stderr: 'ERROR: Private video. Sign in if you have been granted access' },
        { code: 1, stderr: 'ERROR: Private video. Sign in if you have been granted access' },
    ];
    const privPlay = await ytdlp.resolvePlayableInfo('https://www.youtube.com/watch?v=priv360only', { singleOnly: true });
    assert.deepStrictEqual(privPlay.summary.available_heights, [360], '私密视频免登录提档失败应安全保留原登录态结果');
    assert.strictEqual(privPlay.route.isPublic, false);

    // 22) v3.3.1 已登录 YouTube 遇 post_live 刚下播回放 ("This live event has ended") 自动剥离 Cookie 走免登录 TV/visionos 通道成功（播放解析 + 下载双通路）
    ytdlp.clearAnalyzedVideos();
    const postLiveDashJson = JSON.stringify({
        id: 'Y7Z8-m6OZaA',
        title: '2026年12月23日-AI组学习-第3期',
        webpage_url: 'https://www.youtube.com/watch?v=Y7Z8-m6OZaA',
        duration: 3098,
        is_live: false,
        live_status: 'post_live',
        formats: [
            { format_id: '299', ext: 'mp4', protocol: 'http_dash_segments', width: 1728, height: 1080, vcodec: 'avc1.64002A', acodec: 'none', fragments: [{ url: 'https://rr1.googlevideo.com/v299?sq=0' }] },
            { format_id: '140', ext: 'm4a', protocol: 'http_dash_segments', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, fragments: [{ url: 'https://rr1.googlevideo.com/a140?sq=0' }] },
        ],
    });
    assert.strictEqual(ytdlp.needsYoutubeHdUpgrade(JSON.parse(postLiveDashJson)), false, '已含 1080p DASH 分片回放不应误判为无流');
    script = [
        { code: 1, stderr: 'ERROR: [youtube] Y7Z8-m6OZaA: This live event has ended.' },
        { code: 0, stdout: postLiveDashJson + '\n' },
    ];
    const postLivePlay = await ytdlp.resolvePlayableInfo('https://www.youtube.com/live/Y7Z8-m6OZaA', { singleOnly: true });
    assert.strictEqual(postLivePlay.summary.live_status, 'post_live');
    assert(postLivePlay.summary.available_heights.includes(1080), 'post_live 应在已登录态下自动剥离 Cookie 解出 1080p');
    assert(calls.at(-2).args.includes('--cookies') && !calls.at(-1).args.includes('--cookies'), '遇 This live event has ended 应自动去 Cookie 重试');

    // 已登录态下直接下载 post_live 或触发 visionos 备用客户端时，必须剥离 --cookies 防止 yt-dlp 跳过 visionos/ios
    ytdlp.clearAnalyzedVideos();
    script = [
        { code: 1, stderr: 'ERROR: [youtube] Y7Z8-m6OZaA: This live event has ended.' },
        { code: 1, stderr: 'ERROR: HTTP Error 403: Forbidden' },
        { code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' },
    ];
    const postLiveDl = await ytdlp.downloadTask('https://www.youtube.com/live/Y7Z8-m6OZaA', {
        outputDir: tmpDir,
        quality: '480p',
        sectionStart: '00:00:05',
        sectionEnd: '00:00:15',
        jobId: 'job-postlive-cookie-dl',
    });
    assert.strictEqual(postLiveDl.filepath, fakeFile);
    assert(calls.at(-1).args.includes('youtube:player_client=visionos,tv_embedded'), '应切入 visionos 高清免登录客户端');
    assert(!calls.at(-1).args.includes('--cookies'), '显式指定 visionos 客户端时必须自动剥离 --cookies');
    assert(!calls.at(-1).args.includes('--http-chunk-size'), '/live/ 直播回放分片流不得携带 --http-chunk-size 10M 以防 hang=1 卡死');
    assert(!calls.at(-1).args.includes('--force-keyframes-at-cuts'), '/live/ 直播回放分片流片段截取不得携带 --force-keyframes-at-cuts 以防 FFmpeg 直连无序号母链崩溃');

    ytdlp._youtubeCookiesOverride = undefined;

    // Facebook 手机分享短链自动展开为规范链接后再交给 yt-dlp
    ytdlp._resolveFacebookShareUrl = async () => 'https://www.facebook.com/reel/9988776655';
    script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
    await ytdlp.downloadTask('https://www.facebook.com/share/r/1ShortDemo/', { outputDir: tmpDir, jobId: 'job-fb-share' });
    assert.strictEqual(calls.at(-1).args.at(-1), 'https://www.facebook.com/reel/9988776655', 'FB /share/r/ 短链应先展开再下载');

    // 纯 Node HTTPS/HTTP 连通性探针（精简 Win11 缺 curl.exe 兜底）
    const httpMod = require('http');
    const probeSrv = httpMod.createServer((req, res) => { res.writeHead(204); res.end(); });
    await new Promise(r => probeSrv.listen(0, '127.0.0.1', r));
    const probePort = probeSrv.address().port;
    const probeRes = await igEmbedMod.probeUrlNode(`http://127.0.0.1:${probePort}/generate_204`, { timeoutMs: 3000 });
    assert.strictEqual(probeRes.ok, true, '纯 Node 连通性探针应对 204 返回 ok: true');
    assert.strictEqual(probeRes.status, 204);
    probeSrv.close();

    ytdlp._fetchInstagramEmbed = undefined;
    ytdlp._resolveFacebookShareUrl = undefined;
    ytdlp.clearAnalyzedVideos();

    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log('test-downloader-pro: ok');
})().catch(err => {
    console.error(err);
    process.exit(1);
});
