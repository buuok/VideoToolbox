'use strict';
/**
 * 真实 FFmpeg 智能视频压缩回归测试（离线，使用内置 ffmpeg/ffprobe 合成 5 秒测试样片并实际压制验收）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const repoRoot = path.resolve(__dirname, '..');
const sharedBinDir = path.join(repoRoot, 'runtime', 'ffmpeg-shared', 'bin');
const baseline = JSON.parse(fs.readFileSync(path.join(repoRoot, 'baseline/manifest.json'), 'utf8'));
const ffmpegBinDir = fs.existsSync(path.join(sharedBinDir, 'ffmpeg.exe'))
    ? sharedBinDir
    : path.join(baseline.original, 'resources', 'vendor', 'ffmpeg', 'bin');
process.env.FFMPEG_PATH = path.join(ffmpegBinDir, 'ffmpeg.exe');
process.env.FFPROBE_PATH = path.join(ffmpegBinDir, 'ffprobe.exe');

const compressor = require(path.join(repoRoot, 'app', 'electron', 'services', 'videoCompressor.js'));

(async () => {
    // 1) buildScaleFilter 单元测试（不放大、横竖屏、偶数对齐）
    assert.strictEqual(compressor.buildScaleFilter(1920, 1080, 1080), '');
    assert.strictEqual(compressor.buildScaleFilter(3840, 2160, 1080), 'scale=-2:1080:flags=lanczos');
    assert.strictEqual(compressor.buildScaleFilter(1080, 1920, 720), 'scale=720:-2:flags=lanczos');
    assert.strictEqual(compressor.buildScaleFilter(720, 1280, 1080), '');
    assert.strictEqual(compressor.buildScaleFilter(721, 1280, 1080), 'scale=trunc(iw/2)*2:trunc(ih/2)*2');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-cmp-test-'));
    try {
        // 生成一段 5 秒高码率 640x360 带音频测试视频（模拟待压缩素材）
        const samplePath = path.join(tmpDir, 'source.mp4');
        const gen = cp.spawnSync(process.env.FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:duration=5:rate=24',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '8', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '192k',
            samplePath,
        ], { windowsHide: true, encoding: 'utf8' });
        assert.strictEqual(gen.status, 0, gen.stderr);

        // 2) probeVideo 校验
        const meta = await compressor.probeVideo(samplePath);
        assert.strictEqual(meta.width, 640);
        assert.strictEqual(meta.height, 360);
        assert(meta.duration >= 4.8 && meta.duration <= 5.2, `unexpected duration: ${meta.duration}`);
        assert.strictEqual(meta.hasAudio, true);
        assert(meta.filesize > 100000);

        // 3) H.264 万能兼容 + 真实 libvmaf 智能寻优
        const vmafEvents = [];
        const r1 = await compressor.compressVideo(samplePath, {
            mode: 'compat',
            qualityTier: 'balanced',
            smartVmaf: true,
            outputDir: tmpDir,
            jobId: 'cmp-h264-vmaf',
            onProgress: e => vmafEvents.push(e),
        });
        assert(fs.existsSync(r1.output_path));
        assert(r1.vmaf_score >= 80, `应输出真实 VMAF 分数，实际: ${r1.vmaf_score}`);
        assert(r1.output_size < r1.input_size, `应显著减小体积: ${r1.input_size} -> ${r1.output_size}`);
        assert(vmafEvents.some(e => e.stage === 'analyzing'));
        assert(vmafEvents.some(e => e.stage === 'done'));
        const out1Meta = await compressor.probeVideo(r1.output_path);
        assert.strictEqual(out1Meta.videoCodec, 'h264');

        // 4) SVT-AV1 10-bit 极限模式（不跑 VMAF 以控制测试耗时）
        const r2 = await compressor.compressVideo(samplePath, {
            mode: 'extreme',
            qualityTier: 'balanced',
            smartVmaf: false,
            outputDir: tmpDir,
            jobId: 'cmp-av1',
        });
        assert(fs.existsSync(r2.output_path));
        const out2Meta = await compressor.probeVideo(r2.output_path);
        assert.strictEqual(out2Meta.videoCodec, 'av1');
        assert(r2.output_size < r2.input_size);

        // 5) 2-Pass 指定目标体积模式（目标 2 MB）
        const r3 = await compressor.compressVideo(samplePath, {
            mode: 'target_size',
            targetSizeMb: 2,
            outputDir: tmpDir,
            jobId: 'cmp-2pass',
        });
        assert(fs.existsSync(r3.output_path));
        assert(r3.output_size <= 2.1 * 1024 * 1024, `2-Pass 输出体积超标: ${r3.output_size}`);

        // 5.5) 目标体积已小于阈值时智能免白压（不重编码损画质）
        const r3Skip = await compressor.compressVideo(samplePath, {
            mode: 'target_size',
            targetSizeMb: 50,
            outputDir: tmpDir,
            jobId: 'cmp-2pass-skip',
        });
        assert.strictEqual(r3Skip.skipped_already_small, true);
        assert.strictEqual(r3Skip.output_path, samplePath);

        // 6) 🎬 剪辑友好（H.264 恒定帧率 CFR + AAC 48kHz）
        const r4 = await compressor.compressVideo(samplePath, {
            mode: 'editing',
            qualityTier: 'balanced',
            smartVmaf: true,
            outputDir: tmpDir,
            jobId: 'cmp-editing-cfr',
        });
        assert(fs.existsSync(r4.output_path));
        assert(r4.output_path.endsWith('_edit_cfr.mp4'), `剪辑友好档应使用 _edit_cfr 后缀: ${r4.output_path}`);
        assert.strictEqual(r4.vmaf_score, null, '剪辑友好档应跳过 VMAF 保证恒定帧率与纯净画质');
        const out4Meta = await compressor.probeVideo(r4.output_path);
        assert.strictEqual(out4Meta.videoCodec, 'h264');
        assert.strictEqual(out4Meta.hasAudio, true);

        // 7) HDR 10-bit PQ 源片自动检测 + Hable HDR→SDR 色调映射（真实 FFmpeg 9.1 实跑）
        const hdrChain = compressor.buildVideoFilterChain({ width: 1920, height: 1080, isHdr: true }, 0, { output8BitSdr: true });
        assert(hdrChain.appliedHdrTonemap && /tonemap=tonemap=hable/.test(hdrChain.filter));
        const hdr10Chain = compressor.buildVideoFilterChain({ width: 1920, height: 1080, isHdr: true }, 0, { output8BitSdr: false });
        assert.strictEqual(hdr10Chain.appliedHdrTonemap, false);

        const hdrSample = path.join(tmpDir, 'hdr_pq.mp4');
        const genHdr = cp.spawnSync(process.env.FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=320x180:duration=2:rate=24',
            '-vf', 'setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
            '-c:v', 'libx265', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p10le',
            '-x265-params', 'log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
            '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc',
            hdrSample,
        ], { windowsHide: true, encoding: 'utf8' });
        assert.strictEqual(genHdr.status, 0, genHdr.stderr);
        const hdrMeta = await compressor.probeVideo(hdrSample);
        assert.strictEqual(hdrMeta.isHdr, true, 'probeVideo 应识别 10-bit PQ HDR 源片');
        const r5 = await compressor.compressVideo(hdrSample, {
            mode: 'compat',
            qualityTier: 'balanced',
            smartVmaf: false,
            outputDir: tmpDir,
            jobId: 'cmp-hdr-sdr',
        });
        assert(fs.existsSync(r5.output_path));
        assert.strictEqual(r5.hdr_tonemapped, true, 'HDR 源片压为 H.264 SDR 应自动启用 HDR→SDR 色调映射');

        // 8) 8 秒试压预览与整片体积预估（真实 FFmpeg 9.1 实跑）
        const preview = await compressor.previewCompressSample(samplePath, {
            mode: 'compat',
            qualityTier: 'balanced',
            sampleSec: 2,
        });
        assert(fs.existsSync(preview.sample_path) && preview.sample_size > 1000);
        assert(preview.est_full_size > 0 && preview.est_full_size < meta.filesize, '预估整片体积应合理小于高码率原片');
        try { fs.unlinkSync(preview.sample_path); } catch { }

        // 9) 体积优先：高效编码（AV1）低码率片源转 H.264 万能兼容，成品也必须比原片小（码率封顶）
        const av1Src = path.join(tmpDir, 'av1_src.mp4');
        const genAv1 = cp.spawnSync(process.env.FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:duration=5:rate=24',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
            '-c:v', 'libsvtav1', '-preset', '10', '-b:v', '250k', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '96k',
            av1Src,
        ], { windowsHide: true, encoding: 'utf8' });
        assert.strictEqual(genAv1.status, 0, genAv1.stderr);
        const r6 = await compressor.compressVideo(av1Src, {
            mode: 'compat',
            qualityTier: 'high',
            smartVmaf: false,
            outputDir: tmpDir,
            jobId: 'cmp-av1-to-h264-size-first',
        });
        assert(r6.size_cap_kbps > 0, '应根据原片码率设置封顶');
        assert(r6.output_size < r6.input_size, `高效编码片源转 H.264 不能变大: ${r6.input_size} -> ${r6.output_size}`);
        assert.strictEqual((await compressor.probeVideo(r6.output_path)).videoCodec, 'h264');

        // 10) 已高度压缩的 H.264 片源用「剪辑友好」高画质档，也不能比原片大
        const lowSrc = path.join(tmpDir, 'low_h264.mp4');
        const genLow = cp.spawnSync(process.env.FFMPEG_PATH, [
            '-hide_banner', '-loglevel', 'error', '-y',
            '-f', 'lavfi', '-i', 'testsrc2=size=640x360:duration=5:rate=24',
            '-c:v', 'libx264', '-preset', 'veryslow', '-crf', '34', '-pix_fmt', 'yuv420p',
            lowSrc,
        ], { windowsHide: true, encoding: 'utf8' });
        assert.strictEqual(genLow.status, 0, genLow.stderr);
        const r7 = await compressor.compressVideo(lowSrc, {
            mode: 'editing',
            qualityTier: 'high',
            smartVmaf: false,
            outputDir: tmpDir,
            jobId: 'cmp-low-h264-editing',
        });
        assert(r7.output_size < r7.input_size, `已压缩片源不能越压越大: ${r7.input_size} -> ${r7.output_size}`);
        assert.strictEqual(compressor.computeSizeCapKbps({ videoBitrate: 3000000, videoCodec: 'vp9', width: 1080, height: 1920 }, 'compat'), 2550);
        assert.strictEqual(compressor.computeSizeCapKbps({ videoBitrate: 3000000, videoCodec: 'h264', width: 1080, height: 1920 }, 'compat', 720), Math.round(3000 * 0.7 * (720 / 1080) ** 2));

        console.log(`test-video-compressor: ok (H264+VMAF ${r1.vmaf_score} 省 ${r1.saved_percent}%, AV1 省 ${r2.saved_percent}%, 2-Pass ${(r3.output_size / 1024).toFixed(0)}KB, Editing CFR ${(r4.output_size / 1024).toFixed(0)}KB, HDR->SDR ok, 8s-preview est ${(preview.est_full_size / 1024).toFixed(0)}KB, AV1->H.264 ${(r6.input_size / 1024).toFixed(0)}->${(r6.output_size / 1024).toFixed(0)}KB, 低码率剪辑档 ${(r7.input_size / 1024).toFixed(0)}->${(r7.output_size / 1024).toFixed(0)}KB${r7.size_retried ? ' (自动降码率重压)' : ''})`);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch(err => {
    console.error(err);
    process.exit(1);
});
