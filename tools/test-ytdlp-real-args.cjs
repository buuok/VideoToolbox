'use strict';
/**
 * 真实引擎参数校验（离线）：
 * 用 mock spawn 截获 downloadTask 在各种设置组合下生成的 yt-dlp 参数，
 * 再交给本机真实 yt-dlp.exe 以 --load-info-json + --simulate 模式逐条解析执行，
 * 确保格式筛选 / 排序 / 后处理等参数全部能被真实引擎接受（不联网、不下载）。
 * 找不到 yt-dlp.exe 时输出 SKIP 并以 0 退出。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');

const repoRoot = path.resolve(__dirname, '..');
const ytdlpExe = [
    process.env.VIDEOKIT_YTDLP_PATH,
    path.resolve(repoRoot, '..', '..', '..', 'yt-dlp', 'yt-dlp.exe'),
    path.join(repoRoot, 'vendor', 'yt-dlp', 'yt-dlp.exe'),
].find(p => p && fs.existsSync(p));

if (!ytdlpExe) {
    console.log('test-ytdlp-real-args: SKIP (未找到 yt-dlp.exe)');
    process.exit(0);
}

const realSpawnSync = cp.spawnSync;
const calls = [];
let script = [];
cp.spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const step = script.shift() || { code: 0, stdout: '', stderr: '' };
    const p = new EventEmitter();
    p.pid = 99999;
    p.exitCode = null;
    p.stdin = new EventEmitter();
    p.stdin.end = () => { };
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => { p.exitCode = 1; p.emit('close', 1, 'SIGTERM'); };
    setImmediate(() => {
        if (step.stdout) p.stdout.emit('data', Buffer.from(step.stdout));
        if (step.stderr) p.stderr.emit('data', Buffer.from(step.stderr));
        p.exitCode = step.code ?? 0;
        p.emit('close', p.exitCode, null);
    });
    return p;
};

const ytdlp = require(path.join(repoRoot, 'app', 'electron', 'services', 'ytdlp.js'));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-real-args-'));
const infoJson = path.join(tmpDir, 'probe.info.json');
fs.writeFileSync(infoJson, JSON.stringify({
    id: 'dQw4w9WgXcQ',
    title: 'Real Engine Probe 测试视频',
    uploader: 'Probe Channel',
    duration: 180,
    extractor: 'youtube',
    extractor_key: 'Youtube',
    webpage_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    original_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    chapters: [
        { start_time: 0, end_time: 60, title: 'Intro' },
        { start_time: 60, end_time: 180, title: 'Main' },
    ],
    formats: [
        { format_id: '313', ext: 'webm', vcodec: 'vp9', acodec: 'none', width: 3840, height: 2160, fps: 30, tbr: 12000, url: 'https://example.invalid/v2160.webm' },
        { format_id: '137', ext: 'mp4', vcodec: 'avc1.640028', acodec: 'none', width: 1920, height: 1080, fps: 30, tbr: 4000, url: 'https://example.invalid/v1080.mp4' },
        { format_id: '136', ext: 'mp4', vcodec: 'avc1.4d401f', acodec: 'none', width: 1280, height: 720, fps: 30, tbr: 2000, url: 'https://example.invalid/v720.mp4' },
        { format_id: '135', ext: 'mp4', vcodec: 'avc1.4d401e', acodec: 'none', width: 854, height: 480, fps: 30, tbr: 1000, url: 'https://example.invalid/v480.mp4' },
        { format_id: '140-orig', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, language: 'en', language_preference: 10, format_note: 'English (original), medium', url: 'https://example.invalid/a_orig.m4a' },
        { format_id: '140-zh', ext: 'm4a', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, language: 'zh-Hans', language_preference: -1, format_note: 'Chinese (auto-dubbed), medium', url: 'https://example.invalid/a_zh.m4a' },
        { format_id: '251-pt', ext: 'webm', vcodec: 'none', acodec: 'opus', abr: 130, language: 'pt', language_preference: -1, format_note: 'Portuguese (dubbed), medium', url: 'https://example.invalid/a_pt.webm' },
        { format_id: '18', ext: 'mp4', vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', width: 640, height: 360, tbr: 600, url: 'https://example.invalid/muxed360.mp4' },
    ],
}), 'utf8');

const fakeFile = path.join(tmpDir, 'Probe [dQw4w9WgXcQ].mp4');
fs.writeFileSync(fakeFile, Buffer.alloc(2048));
ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' };

const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const FB = 'https://www.facebook.com/reel/123456';
const ariaCandidate = path.join(repoRoot, 'runtime', 'aria2', 'aria2c.exe');

const combos = [
    { name: '默认（原声优先 + H.264 + 最佳）', url: YT, opts: {}, expect: ids => ids.includes('140-orig') && !ids.includes('140-zh') && !ids.includes('251-pt') },
    { name: '1080p MP4 + 中文字幕内封', url: YT, opts: { quality: '1080p', ext: 'mp4', subtitles: true, embedSubs: true, subLang: 'zh-Hans' } },
    { name: '720p 强制手机/微信兼容', url: YT, opts: { quality: '720p', codecPref: 'strict_h264' }, expect: ids => ids.startsWith('136+') && ids.includes('140-orig') },
    { name: '4K MKV 原码流', url: YT, opts: { quality: '2160p', ext: 'mkv', codecPref: 'best_codec' }, expect: ids => ids.startsWith('313+') },
    { name: '仅音频 MP3 320K 原声', url: YT, opts: { audioOnly: true, ext: 'mp3', audioBitrate: '320K' }, expect: ids => ids === '140-orig' },
    { name: '仅音频 M4A 英语音轨', url: YT, opts: { audioOnly: true, ext: 'm4a', audioLang: 'en' } },
    { name: '优先简体中文音轨', url: YT, opts: { audioLang: 'zh-Hans' }, expect: ids => ids.includes('140-zh') },
    { name: '指定音轨 ID', url: YT, opts: { audioFormatId: '140-orig' } },
    { name: '跟随平台默认音轨', url: YT, opts: { audioLang: 'default' } },
    { name: '区间截取 + 去重 + 限速', url: YT, opts: { sectionStart: '00:00:10', sectionEnd: '00:00:30', useArchive: true, limitRate: '5M' } },
    { name: '按章节拆分', url: YT, opts: { splitChapters: true } },
    { name: '仅标记赞助章节', url: YT, opts: { sponsorBlock: 'mark' } },
    { name: '仅字幕 SRT', url: YT, opts: { subtitleOnly: true, subLang: 'zh-Hans,en' } },
    { name: '作者-标题命名 + 频道子文件夹', url: YT, opts: { naming: 'uploader_title_id', autoUploaderDir: true } },
    { name: 'Facebook 非 YouTube 链接', url: FB, opts: { quality: '720p' } },
    { name: 'Referer + 强制 IPv4', url: YT, opts: { referer: 'https://example.com/', forceIpv4: true } },
    { name: 'aria2c 16 线程', url: FB, opts: { useAria2: true }, aria: true },
];

(async () => {
    const checked = [];
    for (const combo of combos) {
        if (combo.aria) {
            if (!fs.existsSync(ariaCandidate)) continue;
            process.env.ARIA2C_PATH = ariaCandidate;
        }
        const before = calls.length;
        script = [{ code: 0, stdout: 'VK_FILE:' + fakeFile + '\n' }];
        try {
            await ytdlp.downloadTask(combo.url, {
                outputDir: tmpDir,
                skipSpaceCheck: true,
                jobId: `real-${checked.length}`,
                ...combo.opts,
            });
        } catch { /* 仅需截获参数 */ }
        if (combo.aria) delete process.env.ARIA2C_PATH;
        const taskCalls = calls.slice(before).filter(c => Array.isArray(c.args) && c.args.includes('--no-simulate'));
        assert(taskCalls.length > 0, `未截获到下载参数：${combo.name}`);

        for (const call of taskCalls) {
            const sep = call.args.indexOf('--');
            const base = (sep >= 0 ? call.args.slice(0, sep) : call.args.slice())
                .filter(a => a !== '--no-simulate');
            const realArgs = [...base, '--simulate', '--no-cache-dir', '--load-info-json', infoJson];
            let res = realSpawnSync(ytdlpExe, realArgs, { encoding: 'utf8', timeout: 180000, windowsHide: true });
            if (res.status === null) {
                // 进程被系统休眠/杀毒扫描拖慢导致超时，重试一次
                res = realSpawnSync(ytdlpExe, realArgs, { encoding: 'utf8', timeout: 180000, windowsHide: true });
            }
            const stderr = String(res.stderr || '');
            const fatal = res.status !== 0 || /SyntaxError|Invalid filter|Invalid format|error: /i.test(stderr);
            if (fatal) {
                console.error(`\n[FAIL] ${combo.name}\n  exit=${res.status}\n  args=${JSON.stringify(base)}\n  stderr=${stderr.slice(-1500)}`);
                process.exitCode = 1;
            }
            let semanticOk = true;
            if (!fatal && typeof combo.expect === 'function') {
                const f = base[base.indexOf('-f') + 1];
                const sIdx = base.indexOf('-S');
                const selArgs = ['-f', f, ...(sIdx >= 0 ? ['-S', base[sIdx + 1]] : []), '--simulate', '--no-cache-dir', '-O', 'format_id', '--load-info-json', infoJson];
                const sel = realSpawnSync(ytdlpExe, selArgs, { encoding: 'utf8', timeout: 60000, windowsHide: true });
                const ids = String(sel.stdout || '').trim();
                semanticOk = sel.status === 0 && combo.expect(ids);
                if (!semanticOk) {
                    console.error(`\n[FAIL-SELECT] ${combo.name}: 实际选中 ${ids || '(空)'} exit=${sel.status} ${String(sel.stderr || '').slice(-400)}`);
                    process.exitCode = 1;
                }
            }
            checked.push({ name: combo.name, ok: !fatal && semanticOk });
        }
    }
    // 其余会拼 yt-dlp 参数的入口：解析链接 / 保存封面 / 旧版单条与批量下载
    const infoLine = fs.readFileSync(infoJson, 'utf8');
    const extraRuns = [
        ['解析链接', () => ytdlp.analyzeVideo(YT, { maxEntries: 50, forceIpv4: true, referer: 'https://example.com/' }), infoLine],
        ['保存封面', () => ytdlp.saveThumbnail(YT, { outputDir: tmpDir })],
        ['旧版单条下载', () => ytdlp.downloadVideo(YT, { outputDir: tmpDir, quality: '720p', downloadSubtitle: true })],
        ['批量下载·音频', () => ytdlp.downloadBatch([{ url: YT }], { outputDir: tmpDir, audioOnly: true, ext: 'mp3' })],
        ['批量下载·视频字幕', () => ytdlp.downloadBatch([{ url: YT }], { outputDir: tmpDir, quality: '1080p', subtitles: true })],
        ['批量链接顺序下载', () => ytdlp.downloadBatchSequential([YT], { outputDir: tmpDir, quality: '720p', outputTemplate: '%(title)s.%(ext)s' })],
    ];
    for (const [name, run, stdout] of extraRuns) {
        const before = calls.length;
        script = [{ code: 0, stdout: stdout ? stdout + '\n' : '' }];
        try { await run(); } catch { /* 仅需截获参数 */ }
        const got = calls.slice(before).filter(c => Array.isArray(c.args) && c.args.includes('--'));
        assert(got.length > 0, `未截获到参数：${name}`);
        for (const call of got) {
            const sep = call.args.indexOf('--');
            const base = call.args.slice(0, sep).filter(a => a !== '--no-simulate');
            const realArgs = [...base, '--simulate', '--no-cache-dir', '--load-info-json', infoJson];
            let res = realSpawnSync(ytdlpExe, realArgs, { encoding: 'utf8', timeout: 180000, windowsHide: true });
            if (res.status === null) res = realSpawnSync(ytdlpExe, realArgs, { encoding: 'utf8', timeout: 180000, windowsHide: true });
            const stderr = String(res.stderr || '');
            const fatal = res.status !== 0 || /SyntaxError|Invalid filter|Invalid format|error: /i.test(stderr);
            if (fatal) {
                console.error(`\n[FAIL] ${name}\n  exit=${res.status}\n  args=${JSON.stringify(base)}\n  stderr=${stderr.slice(-1200)}`);
                process.exitCode = 1;
            }
            checked.push({ name, ok: !fatal });
        }
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
    const failed = checked.filter(c => !c.ok);
    console.log(`test-ytdlp-real-args: ${failed.length ? 'FAIL' : 'ok'} (${checked.length - failed.length}/${checked.length} 组参数经真实 yt-dlp 解析通过)`);
    if (failed.length) process.exit(1);
})().catch(err => {
    console.error(err);
    process.exit(1);
});
