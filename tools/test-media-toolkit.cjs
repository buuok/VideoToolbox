'use strict';
/**
 * 「小丸风格实用工具箱」真实 FFmpeg 9.1 共享版端到端回归测试：
 * - MKV -> 无损秒转 MP4
 * - 无损提取 M4A / 提取 MP3 / 无损去除原声
 * - 中文+方括号路径 SRT 硬字幕烧录
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const sharedBinDir = path.join(repoRoot, 'runtime', 'ffmpeg-shared', 'bin');
const baseline = JSON.parse(fs.readFileSync(path.join(repoRoot, 'baseline/manifest.json'), 'utf8'));
const binDir = fs.existsSync(path.join(sharedBinDir, 'ffmpeg.exe'))
    ? sharedBinDir
    : path.join(baseline.original, 'resources', 'vendor', 'ffmpeg', 'bin');

process.env.FFMPEG_PATH = path.join(binDir, 'ffmpeg.exe');
process.env.FFPROBE_PATH = path.join(binDir, 'ffprobe.exe');

const toolkit = require(path.join(repoRoot, 'app', 'electron', 'services', 'mediaToolkit.js'));
const { probeVideo } = require(path.join(repoRoot, 'app', 'electron', 'services', 'videoCompressor.js'));

(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-kit-test-'));
    try {
        // 1) 生成 3 秒测试 MKV（含 H.264 视频 + AAC 音频）
        const mkvPath = path.join(tmpDir, '测试素材 [demo].mkv');
        const gen = cp.spawnSync(process.env.FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=480x270:duration=3:rate=24',
            '-f', 'lavfi', '-i', 'sine=frequency=520:duration=3',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '22', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k',
            mkvPath,
        ], { windowsHide: true, encoding: 'utf8' });
        assert.strictEqual(gen.status, 0, gen.stderr);

        // 2) 无损秒转 MP4
        const remux = await toolkit.remuxToMp4(mkvPath, { outputDir: tmpDir });
        assert(fs.existsSync(remux.output_path));
        assert.strictEqual(remux.lossless_video, true);
        assert.strictEqual(remux.lossless_audio, true);
        const remuxMeta = await probeVideo(remux.output_path);
        assert.strictEqual(remuxMeta.videoCodec, 'h264');
        assert.strictEqual(remuxMeta.hasAudio, true);

        // 3) 无损抽 M4A + 抽 MP3 + 去除原声
        const m4a = await toolkit.extractOrMuteAudio(remux.output_path, { action: 'extract', audioFormat: 'm4a', outputDir: tmpDir });
        assert(fs.existsSync(m4a.output_path) && m4a.output_size > 1000);
        const mp3 = await toolkit.extractOrMuteAudio(remux.output_path, { action: 'extract', audioFormat: 'mp3', bitrate: '192k', outputDir: tmpDir });
        assert(fs.existsSync(mp3.output_path) && mp3.output_size > 1000);
        const muted = await toolkit.extractOrMuteAudio(remux.output_path, { action: 'mute', outputDir: tmpDir });
        assert(fs.existsSync(muted.output_path));
        const mutedMeta = await probeVideo(muted.output_path);
        assert.strictEqual(mutedMeta.hasAudio, false);

        // 4) 中文 + 方括号路径 SRT 硬字幕烧录
        const srtPath = path.join(tmpDir, '中文 [测试] 字幕.srt');
        fs.writeFileSync(srtPath, '1\n00:00:00,200 --> 00:00:02,500\n你好 视频工具箱 硬字幕测试\n', 'utf8');
        const burned = await toolkit.burnSubtitles(remux.output_path, srtPath, { fontSize: 22, marginV: 24, outputDir: tmpDir });
        assert(fs.existsSync(burned.output_path) && burned.output_size > 10000);
        const burnedMeta = await probeVideo(burned.output_path);
        assert.strictEqual(burnedMeta.videoCodec, 'h264');

        // 5) 可视化拖动秒切（1 秒无损秒切 + 精准帧切）
        const fastClip = await toolkit.trimVideo(remux.output_path, { startSec: 0.5, endSec: 2.5, precise: false, outputDir: tmpDir });
        assert(fs.existsSync(fastClip.output_path) && fastClip.output_size > 5000);
        const fastMeta = await probeVideo(fastClip.output_path);
        assert.strictEqual(fastMeta.videoCodec, 'h264');

        const preciseClip = await toolkit.trimVideo(remux.output_path, { startSec: 0.5, endSec: 2.0, precise: true, outputDir: tmpDir });
        assert(fs.existsSync(preciseClip.output_path) && preciseClip.output_size > 5000);
        const preciseMeta = await probeVideo(preciseClip.output_path);
        assert.strictEqual(preciseMeta.videoCodec, 'h264');
        assert(preciseMeta.duration >= 1.2 && preciseMeta.duration <= 1.9, `精准帧切时长异常: ${preciseMeta.duration}`);

        // 6) 无损合并多个视频（同规格 1 秒无损拼接 + 异构不同分辨率/无音轨智能转码拼接）
        const copy2 = path.join(tmpDir, 'part2.mp4');
        fs.copyFileSync(remux.output_path, copy2);
        const losslessMerge = await toolkit.concatVideos([remux.output_path, copy2], { outputDir: tmpDir });
        assert(fs.existsSync(losslessMerge.output_path));
        assert.strictEqual(losslessMerge.lossless, true, '同规格视频应走 1 秒无损拼接');
        const lmMeta = await probeVideo(losslessMerge.output_path);
        assert(lmMeta.duration >= 5.5 && lmMeta.duration <= 6.5, `无损合片时长异常: ${lmMeta.duration}`);

        const diffClip = path.join(tmpDir, 'diff_silent.mp4');
        const genDiff = cp.spawnSync(process.env.FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=320x240:duration=2:rate=24',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
            '-an', diffClip,
        ], { windowsHide: true, encoding: 'utf8' });
        assert.strictEqual(genDiff.status, 0, genDiff.stderr);
        const mixedMerge = await toolkit.concatVideos([remux.output_path, diffClip], { outputDir: tmpDir });
        assert(fs.existsSync(mixedMerge.output_path));
        assert.strictEqual(mixedMerge.lossless, false, '异构分辨率/音轨片段应自动统一转码合并');
        const mmMeta = await probeVideo(mixedMerge.output_path);
        assert.strictEqual(mmMeta.hasAudio, true);
        assert(mmMeta.duration >= 4.5 && mmMeta.duration <= 5.6, `异构合片时长异常: ${mmMeta.duration}`);

        // 7) v2.5 广播级音量响度增强 + 原画质 PNG 截帧 + 半透黑底条硬字幕样式
        const loud = await toolkit.extractOrMuteAudio(remux.output_path, { action: 'normalize', outputDir: tmpDir });
        assert(fs.existsSync(loud.output_path) && loud.output_size > 10000);
        const loudMeta = await probeVideo(loud.output_path);
        assert.strictEqual(loudMeta.videoCodec, 'h264');
        assert.strictEqual(loudMeta.hasAudio, true);

        const snap = await toolkit.captureFrame(remux.output_path, { timeSec: 1.2, outputDir: tmpDir });
        assert(fs.existsSync(snap.output_path) && snap.output_path.endsWith('.png') && snap.output_size > 2000);

        const boxSub = await toolkit.burnSubtitles(remux.output_path, srtPath, { style: 'box', fontSize: 22, marginV: 24, outputDir: tmpDir });
        assert(fs.existsSync(boxSub.output_path) && boxSub.output_size > 10000);

        // 8) v2.6 多段打点连续批量无损切片
        const batchTrim = await toolkit.trimBatch(remux.output_path, [
            { startSec: 0.2, endSec: 1.2 },
            { startSec: 1.5, endSec: 2.6 },
        ], { precise: false, outputDir: tmpDir });
        assert.strictEqual(batchTrim.count, 2);
        assert.strictEqual(batchTrim.outputs.length, 2);
        assert(batchTrim.outputs.every(p => fs.existsSync(p) && fs.statSync(p).size > 2000));

        console.log('test-media-toolkit: ok (remux + m4a + mp3 + mute + loudnorm + Chinese SRT/box burn + fast/precise/batch trim + lossless/mixed concat + PNG frame snap)');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
