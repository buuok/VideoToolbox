'use strict';
/**
 * 联网实测（可选，不在离线测试集中）：用真实 yt-dlp + FFmpeg 下载一个公开短视频，
 * 覆盖 解析 → 默认下载（原声优先）→ 强制手机/微信兼容 → 仅音频 MP3 全流程，
 * 并用 ffprobe 核对实际输出的编码 / 音轨 / 时长。
 * 用法：node tools/test-live-download.cjs [视频链接]
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(repoRoot, '..', '..', '..');
const ytdlpExe = [process.env.YTDLP_PATH, path.join(workspaceRoot, 'yt-dlp', 'yt-dlp.exe')].find(p => p && fs.existsSync(p));
const ffmpegDir = [path.join(repoRoot, 'runtime', 'ffmpeg-shared', 'bin')].find(p => fs.existsSync(path.join(p, 'ffmpeg.exe')));
if (!ytdlpExe || !ffmpegDir) {
  console.log('test-live-download: SKIP（缺少 yt-dlp.exe 或 FFmpeg）');
  process.exit(0);
}
process.env.YTDLP_PATH = ytdlpExe;
process.env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH || ''}`;
process.env.FFMPEG_PATH = path.join(ffmpegDir, 'ffmpeg.exe');
process.env.FFPROBE_PATH = path.join(ffmpegDir, 'ffprobe.exe');

const ytdlp = require(path.join(repoRoot, 'app', 'electron', 'services', 'ytdlp.js'));
ytdlp._settingsOverride = { proxy: process.env.LIVE_PROXY || 'none', cookies_browser: '', cookies_file: '' };

const url = process.argv[2] || 'https://www.youtube.com/watch?v=jNQXAC9IVRw';

function probe(file) {
  const r = spawnSync(process.env.FFPROBE_PATH, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,height:format=duration', '-of', 'json', file], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, `ffprobe 失败: ${r.stderr}`);
  const j = JSON.parse(r.stdout);
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  const a = (j.streams || []).find(s => s.codec_type === 'audio');
  return { v: v?.codec_name || '', h: v?.height || 0, a: a?.codec_name || '', dur: Number(j.format?.duration) || 0 };
}

(async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-live-'));
  const results = [];
  try {
    const t0 = Date.now();
    const info = await ytdlp.analyzeVideo(url, { maxEntries: 5 });
    assert(info && (info.title || info.entries), '解析结果为空');
    results.push(`解析 OK（${((Date.now() - t0) / 1000).toFixed(1)}s）：${info.title || '(列表)'}`);

    const cases = [
      { name: '默认（原声优先 + H.264 + 最佳）', opts: {}, check: p => p.v && p.a },
      { name: '720p 强制手机/微信兼容', opts: { quality: '720p', codecPref: 'strict_h264' }, check: p => p.v === 'h264' && p.a === 'aac' },
      { name: '仅音频 MP3', opts: { audioOnly: true, ext: 'mp3' }, check: p => p.a === 'mp3' && (!p.v || ['mjpeg', 'png'].includes(p.v)) },
    ];
    for (const [i, c] of cases.entries()) {
      const dir = path.join(outDir, `case${i}`);
      const t = Date.now();
      const res = await ytdlp.downloadTask(url, { outputDir: dir, jobId: `live-${i}`, skipSpaceCheck: true, ...c.opts });
      assert(res && res.filepath && fs.existsSync(res.filepath), `${c.name}：未得到输出文件`);
      const p = probe(res.filepath);
      const ok = c.check(p);
      results.push(`${ok ? 'OK ' : 'BAD'} ${c.name}：${path.basename(res.filepath)} | 视频 ${p.v || '-'} ${p.h ? p.h + 'p' : ''} | 音频 ${p.a || '-'} | ${p.dur.toFixed(1)}s | ${((Date.now() - t) / 1000).toFixed(1)}s`);
      assert(ok, `${c.name}：输出编码不符合预期 ${JSON.stringify(p)}`);
    }

    // 真实 YouTube 格式列表上的选流校验（只解析不下载）：高清片源 + 多语种 AI 配音片源
    const nodeExe = [path.join(path.dirname(ytdlpExe), 'node.exe')].find(p => fs.existsSync(p));
    const jsArgs = nodeExe ? ['--js-runtimes', `node:${nodeExe}`] : [];
    const pick = (videoUrl, fmtArgs) => {
      const r = spawnSync(ytdlpExe, [
        '--no-warnings', '--no-playlist', ...jsArgs, ...fmtArgs, '--simulate',
        '-O', '%(height)s|%(vcodec)s|%(requested_formats.1.acodec|acodec)s|%(requested_formats.1.language|language)s|%(requested_formats.1.format_note|format_note)s',
        '--', videoUrl,
      ], { encoding: 'utf8', timeout: 180000, windowsHide: true });
      if (r.status !== 0) throw new Error(`yt-dlp 选流失败: ${String(r.stderr).slice(-600)}`);
      const [height, vcodec, acodec, lang, note] = String(r.stdout).trim().split('\n').pop().split('|');
      return { height: Number(height) || 0, vcodec, acodec, lang, note };
    };
    const HD = process.env.LIVE_HD_URL || 'https://www.youtube.com/watch?v=aqz-KE-bpKQ';
    const DUB = process.env.LIVE_DUB_URL || 'https://www.youtube.com/watch?v=0e3GPea1Tyg';
    const selCases = [
      { name: '1080p 通用 H.264 优先', url: HD, args: ytdlp.videoFormatArgs('1080p', 'h264', ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original' })), check: s => s.height === 1080 },
      { name: '720p 强制手机/微信兼容', url: HD, args: ytdlp.videoFormatArgs('720p', 'strict_h264', ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original' })), check: s => s.height === 720 && /^avc1/.test(s.vcodec) && /^mp4a/.test(s.acodec) },
      { name: '4K 原码流', url: HD, args: ytdlp.videoFormatArgs('2160p', 'best_codec', ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original' })), check: s => s.height === 2160 },
      { name: '原声优先（防 AI 配音）', url: DUB, args: ytdlp.videoFormatArgs('720p', 'h264', ytdlp.buildFormatSelector({ isYt: true, audioLang: 'original' })), check: s => !/dubbed/i.test(s.note) },
      { name: '指定葡萄牙语音轨', url: DUB, args: ytdlp.videoFormatArgs('720p', 'h264', ytdlp.buildFormatSelector({ isYt: true, audioLang: 'pt' })), check: s => /^pt/i.test(s.lang) },
    ];
    for (const c of selCases) {
      try {
        const s = pick(c.url, c.args);
        const ok = c.check(s);
        results.push(`${ok ? 'OK ' : 'BAD'} 选流·${c.name}：${s.height}p ${s.vcodec} + ${s.acodec} [${s.lang || '-'}] ${s.note || ''}`);
        assert(ok, `选流·${c.name} 不符合预期 ${JSON.stringify(s)}`);
      } catch (err) {
        if (/Video unavailable|Private video|Sign in/i.test(String(err.message))) {
          results.push(`SKIP 选流·${c.name}：示例视频不可用`);
          continue;
        }
        throw err;
      }
    }
    console.log(results.join('\n'));
    console.log('test-live-download: ok');
  } catch (err) {
    console.log(results.join('\n'));
    console.error('test-live-download: FAIL\n', err && (err.stack || err.message));
    process.exitCode = 1;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
})();
