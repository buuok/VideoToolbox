'use strict';
/**
 * 开源最强一体化视频压缩引擎（纯内置 FFmpeg + libvmaf，零额外外部依赖）
 * - 支持 4 种核心模式：
 *   1) compat      : H.264 (libx264 + aq-mode=3 暗部保护 + faststart)，微信/手机/剪辑 100% 兼容
 *   2) balanced    : H.265 10-bit (libx265 + hvc1 标签)，苹果/安卓/现代播放器通吃，比 H.264 省 30%-45%
 *   3) extreme     : SVT-AV1 10-bit (libsvtav1 + tune=0)，开源压缩率天花板，比 H.264 省 40%-55%
 *   4) target_size : 2-Pass 精准目标体积（如 15/25/50/100MB），自动反算视频码率卡在限额内
 * - 内置 ab-av1 同款 libvmaf 抽样二分寻优，自动找到满足目标人眼画质的极限最小 CRF
 * - 支持自动探测 NVIDIA NVENC / Intel QSV / AMD AMF 硬件加速，不可用无缝回退 CPU
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpegService = require('./ffmpeg');

const activeJobs = new Map();
let _gpuCache = null;

function resolveBin(name) {
    const resolved = ffmpegService.resolveCommand(name);
    if (resolved && resolved !== name) return resolved;
    return process.platform === 'win32' ? `${name}.exe` : name;
}

function killProcTree(proc) {
    if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode) return;
    if (process.platform === 'win32') {
        const killer = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
            ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('error', () => { try { proc.kill(); } catch { } });
    } else {
        try { proc.kill('SIGTERM'); } catch { }
    }
}

function runBin(bin, args, { signal, timeout = 3600000, onStdout, onStderr } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('已停止压缩'));
    return new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const proc = spawn(bin, args, { windowsHide: true, timeout });
        const onAbort = () => killProcTree(proc);
        signal?.addEventListener('abort', onAbort, { once: true });
        proc.stdout?.on('data', d => {
            const s = d.toString();
            stdout = (stdout + s).slice(-256 * 1024);
            if (onStdout) onStdout(s);
        });
        proc.stderr?.on('data', d => {
            const s = d.toString();
            stderr = (stderr + s).slice(-256 * 1024);
            if (onStderr) onStderr(s);
        });
        proc.on('error', err => {
            signal?.removeEventListener('abort', onAbort);
            reject(new Error(`无法启动 ${path.basename(bin)}: ${err.message}`));
        });
        proc.on('close', code => {
            signal?.removeEventListener('abort', onAbort);
            if (signal?.aborted) return reject(new Error('已停止压缩'));
            if (code === 0) resolve({ stdout, stderr });
            else {
                const err = new Error(require('./media-error').formatMediaError(stderr, `压缩引擎退出异常 (code ${code})`));
                err.stderr = stderr;
                reject(err);
            }
        });
    });
}

/** 探测视频基础信息 */
async function probeVideo(filePath) {
    const mp = require('./mediaPaths');
    const safePath = mp.assertSafeLocalPath(filePath, '视频文件');
    if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) throw new Error('找不到视频文件');
    const ffprobe = resolveBin('ffprobe');
    const { stdout } = await runBin(ffprobe, [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        '-i', safePath,
    ], { timeout: 30000 });
    const info = JSON.parse(stdout || '{}');
    const streams = Array.isArray(info.streams) ? info.streams : [];
    const vStream = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1) || streams.find(s => s.codec_type === 'video');
    const aStream = streams.find(s => s.codec_type === 'audio');
    if (!vStream) throw new Error('该文件不包含视频画面流');
    const duration = parseFloat(info.format?.duration || vStream.duration || 0) || 0;
    const width = Number(vStream.width) || 0;
    const height = Number(vStream.height) || 0;
    const filesize = fs.statSync(safePath).size;
    let fps = 30;
    if (vStream.avg_frame_rate && vStream.avg_frame_rate.includes('/')) {
        const [n, d] = vStream.avg_frame_rate.split('/').map(Number);
        if (n > 0 && d > 0) fps = Math.round((n / d) * 100) / 100;
    }
    const colorTransfer = String(vStream.color_transfer || '').toLowerCase();
    const colorPrimaries = String(vStream.color_primaries || '').toLowerCase();
    const colorSpace = String(vStream.color_space || '').toLowerCase();
    const isHdr = ['smpte2084', 'arib-std-b67'].includes(colorTransfer) || colorPrimaries === 'bt2020';
    const audioBitrate = Number(aStream?.bit_rate) || 0;
    const formatBitrate = Number(info.format?.bit_rate) || 0;
    let videoBitrate = Number(vStream.bit_rate) || 0;
    if (!videoBitrate && formatBitrate) videoBitrate = Math.max(0, formatBitrate - audioBitrate);
    if (!videoBitrate && duration > 0) videoBitrate = Math.max(0, Math.round((filesize * 8) / duration) - audioBitrate);
    return {
        filepath: safePath,
        filename: path.basename(safePath),
        duration,
        width,
        height,
        fps,
        videoCodec: String(vStream.codec_name || ''),
        videoBitrate,
        audioCodec: String(aStream?.codec_name || ''),
        audioBitrate,
        hasAudio: !!aStream,
        colorTransfer,
        colorPrimaries,
        colorSpace,
        isHdr,
        filesize,
    };
}

/** 真实探测本机可用的硬件视频编码器（按 NVIDIA -> Intel -> AMD 顺序） */
async function detectGpuEncoders() {
    if (_gpuCache) return _gpuCache;
    const ffmpeg = resolveBin('ffmpeg');
    const tryEnc = async (enc) => {
        try {
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error',
                '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.2:r=10',
                '-frames:v', '2',
                '-c:v', enc,
                '-f', 'null', '-',
            ], { timeout: 5000 });
            return true;
        } catch {
            return false;
        }
    };
    const result = { h264: '', hevc: '', av1: '', vendor: '' };
    const candidates = [
        { vendor: 'NVIDIA NVENC', h264: 'h264_nvenc', hevc: 'hevc_nvenc', av1: 'av1_nvenc' },
        { vendor: 'Intel QSV', h264: 'h264_qsv', hevc: 'hevc_qsv', av1: 'av1_qsv' },
        { vendor: 'AMD AMF', h264: 'h264_amf', hevc: 'hevc_amf', av1: 'av1_amf' },
    ];
    for (const c of candidates) {
        if (await tryEnc(c.h264)) {
            result.vendor = c.vendor;
            result.h264 = c.h264;
            if (await tryEnc(c.hevc)) result.hevc = c.hevc;
            if (await tryEnc(c.av1)) result.av1 = c.av1;
            break;
        }
    }
    _gpuCache = result;
    return result;
}

/** 构建安全缩放滤镜：仅缩小不放大，兼容横竖屏，宽高强制偶数对齐 */
function buildScaleFilter(width, height, maxHeight) {
    const cap = Number(maxHeight) || 0;
    if (!cap || !width || !height) return '';
    const shortSide = Math.min(width, height);
    if (shortSide <= cap) {
        // 仅在奇像素时补齐偶数
        if (width % 2 !== 0 || height % 2 !== 0) return 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
        return '';
    }
    // 横屏限制高，竖屏限制宽，保持原比例且输出偶数
    return width >= height
        ? `scale=-2:${cap}:flags=lanczos`
        : `scale=${cap}:-2:flags=lanczos`;
}

const HDR_TO_SDR_FILTER = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';

/** 组装缩放 + HDR→SDR 色调映射滤镜链（防 iPhone/4K HDR 视频压成 H.264 画面泛白发灰，自动补齐缺失色彩标签防 zscale 报错） */
function buildVideoFilterChain(meta, maxHeight, { output8BitSdr = false } = {}) {
    const parts = [];
    const scale = buildScaleFilter(meta?.width, meta?.height, maxHeight);
    if (scale) parts.push(scale);
    const appliedHdrTonemap = !!(output8BitSdr && meta?.isHdr);
    if (appliedHdrTonemap) {
        const trc = ['smpte2084', 'arib-std-b67'].includes(meta?.colorTransfer) ? meta.colorTransfer : 'smpte2084';
        const prim = 'bt2020';
        const VALID_CS = new Set(['bt2020nc', 'bt2020c', 'bt709', 'smpte170m']);
        const cs = VALID_CS.has(String(meta?.colorSpace || '').toLowerCase()) ? String(meta.colorSpace).toLowerCase() : 'bt2020nc';
        parts.push(`setparams=color_primaries=${prim}:color_trc=${trc}:colorspace=${cs}`, HDR_TO_SDR_FILTER);
    }
    return { filter: parts.join(','), appliedHdrTonemap };
}

const MODE_CRF_DEFAULTS = {
    compat: { high: 20, balanced: 23, small: 27, min: 17, max: 31 },
    balanced: { high: 22, balanced: 25, small: 29, min: 19, max: 35 },
    extreme: { high: 26, balanced: 31, small: 37, min: 22, max: 46 },
    editing: { high: 17, balanced: 19, small: 22, min: 15, max: 26 },
};

const QUALITY_VMAF_TARGET = {
    high: 95,
    balanced: 93,
    small: 88,
};

// 体积优先：视频码率封顶 = 原片视频码率 × 系数（[原片为 H.264/旧编码, 原片为 HEVC/VP9/AV1 高效编码]）。
// 实测：VP9 片源不封顶转 H.264 体积会变成原片 1.8~2.3 倍；封顶后保证成品比原片小，简单画面仍由 CRF 决定更小的码率。
const SIZE_CAP_FACTOR = {
    compat: [0.7, 0.85],
    balanced: [0.55, 0.75],
    extreme: [0.45, 0.65],
    editing: [0.95, 1.0],
};
const EFFICIENT_CODECS = new Set(['hevc', 'h265', 'vp9', 'av1']);

function computeSizeCapKbps(meta, mode, maxHeight = 0) {
    const factors = SIZE_CAP_FACTOR[mode];
    const srcBps = Number(meta?.videoBitrate) || 0;
    if (!factors || srcBps < 50000) return 0;
    const factor = EFFICIENT_CODECS.has(String(meta.videoCodec || '').toLowerCase()) ? factors[1] : factors[0];
    let pixelRatio = 1;
    const shortSide = Math.min(Number(meta.width) || 0, Number(meta.height) || 0);
    const cap = Number(maxHeight) || 0;
    if (cap > 0 && shortSide > cap) pixelRatio = Math.max(0.2, (cap / shortSide) ** 2);
    return Math.max(150, Math.round((srcBps / 1000) * factor * pixelRatio));
}

function capArgsFor(encoder, capKbps) {
    if (!(capKbps > 0)) return [];
    if (/_qsv$|_amf$/.test(encoder)) return [];
    return ['-maxrate', `${capKbps}k`, '-bufsize', `${capKbps * 2}k`];
}

/** 按目标平均码率压制（用于“压完仍未变小”时的自动降码率重压） */
function buildAbrVideoArgs(mode, videoKbps, { gpuEncoder = '' } = {}) {
    const rate = ['-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.3)}k`, '-bufsize', `${videoKbps * 2}k`];
    if (gpuEncoder) {
        const extra = gpuEncoder.startsWith('hevc_') ? ['-tag:v', 'hvc1'] : [];
        const rc = gpuEncoder.endsWith('_nvenc') ? ['-preset', 'p5', '-rc', 'vbr'] : gpuEncoder.endsWith('_amf') ? ['-rc', 'vbr_peak'] : [];
        return ['-c:v', gpuEncoder, ...rc, ...rate, '-pix_fmt', 'yuv420p', ...extra];
    }
    if (mode === 'extreme') {
        return ['-c:v', 'libsvtav1', '-preset', '6', '-b:v', `${videoKbps}k`, '-pix_fmt', 'yuv420p10le', '-svtav1-params', 'tune=0:enable-overlays=1'];
    }
    if (mode === 'balanced') {
        return ['-c:v', 'libx265', '-preset', 'medium', ...rate, '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-x265-params', 'log-level=error:aq-mode=3'];
    }
    if (mode === 'editing') {
        return ['-c:v', 'libx264', '-preset', 'medium', ...rate, '-pix_fmt', 'yuv420p', '-fps_mode', 'cfr', '-g', '60', '-bf', '2', '-x264-params', 'aq-mode=3'];
    }
    return ['-c:v', 'libx264', '-preset', 'medium', ...rate, '-pix_fmt', 'yuv420p', '-x264-params', 'aq-mode=3'];
}

function buildVideoCodecArgs(mode, crf, { gpuEncoder = '', fastSample = false, capKbps = 0 } = {}) {
    if (gpuEncoder) {
        if (gpuEncoder.endsWith('_nvenc')) {
            const extra = gpuEncoder.startsWith('hevc_') ? ['-tag:v', 'hvc1'] : [];
            return ['-c:v', gpuEncoder, '-preset', 'p5', '-rc', 'vbr', '-cq', String(crf), '-b:v', '0', ...capArgsFor(gpuEncoder, capKbps), '-spatial-aq', '1', '-pix_fmt', 'yuv420p', ...extra];
        }
        if (gpuEncoder.endsWith('_qsv')) {
            const extra = gpuEncoder.startsWith('hevc_') ? ['-tag:v', 'hvc1'] : [];
            return ['-c:v', gpuEncoder, '-global_quality', String(crf), '-pix_fmt', 'yuv420p', ...extra];
        }
        const extra = gpuEncoder.startsWith('hevc_') ? ['-tag:v', 'hvc1'] : [];
        return ['-c:v', gpuEncoder, '-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf), '-pix_fmt', 'yuv420p', ...extra];
    }

    if (mode === 'extreme') {
        return [
            '-c:v', 'libsvtav1',
            '-preset', fastSample ? '7' : '6',
            '-crf', String(crf),
            ...capArgsFor('libsvtav1', capKbps),
            '-pix_fmt', 'yuv420p10le',
            '-svtav1-params', 'tune=0:enable-overlays=1',
        ];
    }
    if (mode === 'balanced') {
        return [
            '-c:v', 'libx265',
            '-preset', fastSample ? 'fast' : 'medium',
            '-crf', String(crf),
            ...capArgsFor('libx265', capKbps),
            '-pix_fmt', 'yuv420p10le',
            '-tag:v', 'hvc1',
            '-x265-params', 'log-level=error:aq-mode=3',
        ];
    }
    if (mode === 'editing') {
        return [
            '-c:v', 'libx264',
            '-preset', fastSample ? 'fast' : 'medium',
            '-crf', String(crf),
            ...capArgsFor('libx264', capKbps),
            '-pix_fmt', 'yuv420p',
            '-fps_mode', 'cfr',
            '-g', '60',
            '-bf', '2',
            '-x264-params', 'aq-mode=3',
        ];
    }
    return [
        '-c:v', 'libx264',
        '-preset', fastSample ? 'fast' : 'medium',
        '-crf', String(crf),
        ...capArgsFor('libx264', capKbps),
        '-pix_fmt', 'yuv420p',
        '-x264-params', 'aq-mode=3',
    ];
}

function buildAudioArgs(meta, mode, forceBitrateK = 0) {
    if (!meta.hasAudio) return ['-an'];
    if (forceBitrateK > 0) return ['-c:a', 'aac', '-b:a', `${forceBitrateK}k`, '-ac', '2'];
    if (mode === 'editing') return ['-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
    // 低码率 AAC 直接无损直通，不二次劣化
    if (meta.audioCodec === 'aac' && meta.audioBitrate > 0 && meta.audioBitrate <= 144000) {
        return ['-c:a', 'copy'];
    }
    const kbps = mode === 'extreme' ? 96 : 128;
    return ['-c:a', 'aac', '-b:a', `${kbps}k`, '-ac', '2'];
}

/** 从原视频抽取短代表样片并用 libvmaf 二分搜索最省体积的 CRF（ab-av1 同款思路） */
async function findOptimalCrfWithVmaf(meta, mode, qualityTier, scaleFilter, { signal, onProgress, capKbps = 0 } = {}) {
    const ffmpeg = resolveBin('ffmpeg');
    const bounds = MODE_CRF_DEFAULTS[mode] || MODE_CRF_DEFAULTS.compat;
    const targetVmaf = QUALITY_VMAF_TARGET[qualityTier] || 93;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-vmaf-'));

    try {
        onProgress?.({ stage: 'analyzing', percent: 3, message: `正在抽取样片进行 VMAF 智能画质分析（目标 ${targetVmaf} 分）…` });
        const segDur = meta.duration >= 18 ? 3 : Math.max(2, Math.min(4, Math.floor(meta.duration)));
        const starts = meta.duration >= 20
            ? [meta.duration * 0.18, meta.duration * 0.5, meta.duration * 0.8]
            : [Math.max(0, meta.duration * 0.2)];

        const segFiles = [];
        let totalSampleSec = 0;
        for (let i = 0; i < starts.length; i++) {
            const segPath = path.join(tmpDir, `seg_${i}.mp4`);
            const vf = scaleFilter ? ['-vf', scaleFilter] : [];
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-ss', starts[i].toFixed(2),
                '-t', String(segDur),
                '-i', meta.filepath,
                '-an', ...vf,
                '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-pix_fmt', 'yuv420p',
                segPath,
            ], { signal, timeout: 60000 });
            if (fs.existsSync(segPath)) {
                segFiles.push(segPath);
                totalSampleSec += segDur;
            }
        }
        if (!segFiles.length) return { crf: bounds[qualityTier] || bounds.balanced, vmaf: null, estKbps: 0 };

        let refSample = segFiles[0];
        if (segFiles.length > 1) {
            const listTxt = path.join(tmpDir, 'list.txt');
            fs.writeFileSync(listTxt, segFiles.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'), 'utf8');
            refSample = path.join(tmpDir, 'ref.mp4');
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-f', 'concat', '-safe', '0', '-i', listTxt,
                '-c', 'copy', refSample,
            ], { signal, timeout: 30000 });
        }

        let lo = bounds.min;
        let hi = bounds.max;
        let bestCrf = bounds[qualityTier] || bounds.balanced;
        let bestVmaf = null;
        const testedKbps = new Map();
        const maxSteps = 4;

        for (let step = 1; step <= maxSteps && lo <= hi; step++) {
            const mid = Math.round((lo + hi) / 2);
            onProgress?.({
                stage: 'analyzing',
                percent: Math.round(5 + (step / (maxSteps + 1)) * 12),
                message: `VMAF 智能寻优 (${step}/${maxSteps}) · 测算 CRF ${mid}…`,
            });
            const candPath = path.join(tmpDir, `cand_${mid}.mp4`);
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-i', refSample,
                '-an',
                ...buildVideoCodecArgs(mode, mid, { fastSample: true, capKbps }),
                candPath,
            ], { signal, timeout: 120000 });

            const candBytes = fs.existsSync(candPath) ? fs.statSync(candPath).size : 0;
            const candKbps = totalSampleSec > 0 && candBytes > 0
                ? Math.round((candBytes * 8) / totalSampleSec / 1000)
                : 0;
            if (candKbps > 0) testedKbps.set(mid, candKbps);

            const vmafRes = await runBin(ffmpeg, [
                '-hide_banner',
                '-i', candPath,
                '-i', refSample,
                '-lavfi', 'libvmaf=n_threads=4',
                '-f', 'null', '-',
            ], { signal, timeout: 120000 });

            const match = `${vmafRes.stderr}\n${vmafRes.stdout}`.match(/VMAF score:\s*([\d.]+)/i);
            const score = match ? parseFloat(match[1]) : null;
            if (score === null || !Number.isFinite(score)) break;

            if (score >= targetVmaf) {
                // 达标了，继续尝试更高 CRF（更小体积）
                bestCrf = mid;
                bestVmaf = Math.round(score * 10) / 10;
                lo = mid + 1;
            } else {
                // SVT-AV1 体积封顶早停：当前 CRF 码率已触及封顶且 VMAF 仍低于目标，继续降 CRF 只会更大，直接交由封顶 ABR 单轮压制
                if (mode === 'extreme' && capKbps > 0 && candKbps >= capKbps * 1.05) {
                    const est = Math.max(candKbps, testedKbps.get(bestCrf) || 0, Math.round(capKbps * 1.2));
                    return { crf: bestCrf, vmaf: bestVmaf, estKbps: est };
                }
                // 未达标，降低 CRF 提高画质
                hi = mid - 1;
            }
        }
        return { crf: bestCrf, vmaf: bestVmaf, estKbps: testedKbps.get(bestCrf) || 0 };
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
}

/** 从原片抽 3 段样片按给定编码参数快速试压，估算整片视频码率（kbps） */
async function estimateSampleVideoKbps(meta, videoArgs, scaleFilter, { signal } = {}) {
    const ffmpeg = resolveBin('ffmpeg');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-est-'));
    try {
        const segDur = meta.duration >= 18 ? 3 : Math.max(1, Math.min(4, Math.floor(meta.duration)));
        const starts = meta.duration >= 20 ? [meta.duration * 0.18, meta.duration * 0.5, meta.duration * 0.8] : [0];
        let bytes = 0;
        let secs = 0;
        for (let i = 0; i < starts.length; i++) {
            const out = path.join(tmpDir, `est_${i}.mp4`);
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-ss', starts[i].toFixed(2), '-t', String(segDur),
                '-i', meta.filepath, '-an',
                ...(scaleFilter ? ['-vf', scaleFilter] : []),
                ...videoArgs,
                out,
            ], { signal, timeout: 120000 });
            if (fs.existsSync(out)) { bytes += fs.statSync(out).size; secs += segDur; }
        }
        return secs > 0 ? Math.round((bytes * 8) / secs / 1000) : 0;
    } catch {
        return 0;
    } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
}

const VALID_COMPRESS_MODES = new Set(['compat', 'balanced', 'extreme', 'editing', 'target_size']);
const VALID_QUALITY_TIERS = new Set(['high', 'balanced', 'small']);
function normalizeCompressMode(raw) {
    const s = String(raw || 'compat').trim().toLowerCase();
    return VALID_COMPRESS_MODES.has(s) ? s : 'compat';
}
function normalizeQualityTier(raw) {
    const s = String(raw || 'balanced').trim().toLowerCase();
    return VALID_QUALITY_TIERS.has(s) ? s : 'balanced';
}

function buildSafeOutputPath(inputPath, outputDir, suffix) {
    const mp = require('./mediaPaths');
    const safeIn = mp.assertSafeLocalPath(inputPath, '源视频');
    const dir = outputDir && outputDir.trim() ? mp.assertSafeLocalPath(outputDir, '输出目录') : path.dirname(safeIn);
    fs.mkdirSync(dir, { recursive: true });
    const parsed = path.parse(safeIn);
    const safeSuffix = String(suffix || 'compressed').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'compressed';
    let candidate = path.join(dir, `${parsed.name}_${safeSuffix}.mp4`);
    let idx = 2;
    while (fs.existsSync(candidate)) {
        candidate = path.join(dir, `${parsed.name}_${safeSuffix}_${idx}.mp4`);
        idx++;
    }
    return candidate;
}

function parseFfmpegProgress(chunk, totalDurationSec, { basePct = 0, spanPct = 100, phaseLabel = '正在压缩' } = {}) {
    const text = String(chunk || '');
    const timeMatch = text.match(/out_time_us=(\d+)/);
    const speedMatch = text.match(/speed=\s*([\d.]+)x/);
    if (!timeMatch || !totalDurationSec || totalDurationSec <= 0) return null;
    const outSec = Number(timeMatch[1]) / 1e6;
    const ratio = Math.max(0, Math.min(1, outSec / totalDurationSec));
    const percent = Math.min(99.5, basePct + ratio * spanPct);
    const speedVal = speedMatch ? parseFloat(speedMatch[1]) : 0;
    const etaSec = speedVal > 0.05 ? Math.max(0, Math.round((totalDurationSec - outSec) / speedVal)) : 0;
    const eta = etaSec > 0
        ? `${String(Math.floor(etaSec / 60)).padStart(2, '0')}:${String(etaSec % 60).padStart(2, '0')}`
        : '';
    return {
        stage: 'compressing',
        percent: Math.round(percent * 10) / 10,
        speed: speedVal > 0 ? `${speedVal.toFixed(1)}x` : '',
        eta,
        message: phaseLabel,
    };
}

/** 取消压缩任务 */
function cancelCompression(jobId) {
    const ctrl = activeJobs.get(jobId);
    if (!ctrl) return { stopped: false };
    ctrl.abort();
    return { stopped: true };
}

/** 执行单个视频智能压缩任务 */
async function compressVideo(filePath, options = {}) {
    const mp = require('./mediaPaths');
    const safeInputPath = mp.assertSafeLocalPath(filePath, '待压缩视频');
    const mode = normalizeCompressMode(options.mode);
    const qualityTier = normalizeQualityTier(options.qualityTier);
    const {
        smartVmaf = true,
        targetSizeMb = 25,
        maxHeight = 0,
        useGpu = false,
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    filePath = safeInputPath;

    if (activeJobs.has(jobId)) throw new Error('该压缩任务正在运行');
    const controller = new AbortController();
    activeJobs.set(jobId, controller);

    const emit = payload => {
        if (typeof onProgress === 'function') {
            try { onProgress({ jobId, filepath: filePath, ...payload }); } catch { }
        }
    };

    const ffmpeg = resolveBin('ffmpeg');
    let tmpOutput = '';
    let passLogPrefix = '';

    try {
        emit({ stage: 'starting', percent: 1, message: '正在分析视频参数…' });
        const meta = await probeVideo(filePath);
        let gpuEncoder = '';
        if (useGpu && mode !== 'editing' && mode !== 'target_size') {
            const gpus = await detectGpuEncoders();
            if (mode === 'compat') gpuEncoder = gpus.h264;
            else if (mode === 'balanced') gpuEncoder = gpus.hevc;
            else if (mode === 'extreme') gpuEncoder = gpus.av1;
        }
        const output8BitSdr = mode === 'compat' || mode === 'editing' || mode === 'target_size' || !!gpuEncoder;
        const { filter: videoFilter, appliedHdrTonemap } = buildVideoFilterChain(meta, maxHeight, { output8BitSdr });
        const vfArgs = videoFilter ? ['-vf', videoFilter] : [];

        const suffixMap = { compat: 'h264', balanced: 'h265', extreme: 'av1', editing: 'edit_cfr', target_size: `${Math.round(Number(targetSizeMb) || 25)}MB` };
        const finalOutput = buildSafeOutputPath(filePath, outputDir, suffixMap[mode] || 'compressed');
        tmpOutput = `${finalOutput}.vkd_tmp.mp4`;

        let chosenCrf = null;
        let vmafScore = null;
        let usedEncoderLabel = '';
        let capKbps = 0;
        let abrPrimary = false;

        if (mode === 'target_size') {
            const targetMb = Math.max(2, Number(targetSizeMb) || 25);
            const targetBytes = targetMb * 1024 * 1024;
            if (!videoFilter && meta.filesize > 0 && meta.filesize <= targetBytes && meta.videoCodec === 'h264' && path.extname(filePath).toLowerCase() === '.mp4') {
                const origMb = (meta.filesize / (1024 * 1024)).toFixed(1);
                const skipWarn = `原视频仅 ${origMb} MB，已小于目标 ${targetMb} MB，已保留原文件免损画质`;
                emit({
                    stage: 'done',
                    percent: 100,
                    outputPath: filePath,
                    inputSize: meta.filesize,
                    outputSize: meta.filesize,
                    savedPercent: 0,
                    vmafScore: null,
                    encoder: '原文件已达标',
                    warning: skipWarn,
                    message: '原视频已小于目标体积，无需重复压缩',
                });
                return {
                    output_path: filePath,
                    input_size: meta.filesize,
                    output_size: meta.filesize,
                    saved_percent: 0,
                    crf: null,
                    vmaf_score: null,
                    encoder: '原文件已达标',
                    skipped_already_small: true,
                    warning: skipWarn,
                };
            }
            if (meta.duration <= 0.5) throw new Error('无法读取视频时长，无法按目标大小计算码率');
            const audioKbps = meta.hasAudio ? (targetMb <= 15 ? 64 : targetMb <= 40 ? 96 : 128) : 0;
            // 预留 4% 封装开销，保证成品稳稳不超过目标 MB
            const totalKbps = (targetMb * 8192 * 0.96) / meta.duration;
            const videoKbps = Math.max(120, Math.floor(totalKbps - audioKbps));
            passLogPrefix = path.join(os.tmpdir(), `vkd-2pass-${crypto.randomUUID()}`);
            const nullTarget = process.platform === 'win32' ? 'NUL' : '/dev/null';
            usedEncoderLabel = `H.264 2-Pass (${videoKbps}k)`;

            emit({ stage: 'compressing', percent: 5, message: `第 1/2 轮画面码率分析（目标 ${targetMb} MB）…` });
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-i', filePath,
                ...vfArgs,
                '-c:v', 'libx264', '-preset', 'medium', '-b:v', `${videoKbps}k`, '-pix_fmt', 'yuv420p',
                '-pass', '1', '-passlogfile', passLogPrefix,
                '-an', '-f', 'mp4', nullTarget,
            ], {
                signal: controller.signal,
                onStdout: chunk => {
                    const p = parseFfmpegProgress(chunk, meta.duration, { basePct: 5, spanPct: 35, phaseLabel: `第 1/2 轮分析（目标 ${targetMb} MB）` });
                    if (p) emit(p);
                },
            });

            emit({ stage: 'compressing', percent: 42, message: `第 2/2 轮精准压制（目标 ${targetMb} MB）…` });
            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-i', filePath,
                ...vfArgs,
                '-c:v', 'libx264', '-preset', 'medium', '-b:v', `${videoKbps}k`, '-pix_fmt', 'yuv420p',
                '-pass', '2', '-passlogfile', passLogPrefix,
                ...buildAudioArgs(meta, 'compat', audioKbps),
                '-movflags', '+faststart',
                tmpOutput,
            ], {
                signal: controller.signal,
                onStdout: chunk => {
                    const p = parseFfmpegProgress(chunk, meta.duration, { basePct: 42, spanPct: 57, phaseLabel: `第 2/2 轮压制（目标 ${targetMb} MB）` });
                    if (p) emit(p);
                },
            });
        } else {
            const bounds = MODE_CRF_DEFAULTS[mode] || MODE_CRF_DEFAULTS.compat;
            chosenCrf = bounds[qualityTier] || bounds.balanced;
            capKbps = computeSizeCapKbps(meta, mode, maxHeight);

            // VMAF 智能寻优（CPU 模式下且视频时长 >= 4 秒启用；剪辑母版档保持恒定高画质 CRF）
            let encodeStartPct = 5;
            let sampleEstKbps = 0;
            if (smartVmaf && !gpuEncoder && mode !== 'editing' && meta.duration >= 4) {
                const best = await findOptimalCrfWithVmaf(meta, mode, qualityTier, videoFilter, {
                    signal: controller.signal,
                    onProgress: emit,
                    capKbps,
                });
                chosenCrf = best.crf;
                vmafScore = best.vmaf;
                sampleEstKbps = best.estKbps || 0;
                encodeStartPct = 20;
            }

            const encName = gpuEncoder || (mode === 'extreme' ? 'SVT-AV1 10-bit' : mode === 'balanced' ? 'H.265 10-bit' : mode === 'editing' ? '剪辑友好 H.264 CFR' : 'H.264');
            // SVT-AV1 的 capped CRF 实测守不住上限：优先复用 VMAF 样片码率（未开 VMAF 时再快速试压样片），预计超限直接按封顶码率单轮压制
            let videoArgs = buildVideoCodecArgs(mode, chosenCrf, { gpuEncoder, capKbps });
            if (mode === 'extreme' && !gpuEncoder && capKbps > 0 && meta.duration >= 4) {
                if (!sampleEstKbps) {
                    emit({ stage: 'analyzing', percent: Math.max(encodeStartPct - 2, 3), message: '正在试压样片预估整片体积…' });
                    sampleEstKbps = await estimateSampleVideoKbps(meta, buildVideoCodecArgs(mode, chosenCrf, { fastSample: true, capKbps }), videoFilter, { signal: controller.signal });
                }
                if (sampleEstKbps > capKbps * 1.15) {
                    videoArgs = buildAbrVideoArgs(mode, capKbps, { gpuEncoder });
                    abrPrimary = true;
                }
            }
            usedEncoderLabel = abrPrimary
                ? `${encName} 体积优先 ${capKbps}k${appliedHdrTonemap ? ' · HDR→SDR' : ''}`
                : `${encName} CRF ${chosenCrf}${capKbps ? ` · 封顶 ${capKbps}k` : ''}${appliedHdrTonemap ? ' · HDR→SDR' : ''}${vmafScore ? ` · VMAF ${vmafScore}` : ''}`;
            if (abrPrimary) vmafScore = null;
            emit({ stage: 'compressing', percent: encodeStartPct, message: `开始压制（${usedEncoderLabel}）…` });

            await runBin(ffmpeg, [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-i', filePath,
                ...vfArgs,
                ...videoArgs,
                ...buildAudioArgs(meta, mode),
                '-movflags', '+faststart',
                tmpOutput,
            ], {
                signal: controller.signal,
                onStdout: chunk => {
                    const p = parseFfmpegProgress(chunk, meta.duration, {
                        basePct: encodeStartPct,
                        spanPct: 99 - encodeStartPct,
                        phaseLabel: `正在压制 (${usedEncoderLabel})`,
                    });
                    if (p) emit(p);
                },
            });
        }

        if (!fs.existsSync(tmpOutput)) throw new Error('未生成输出视频文件');

        // 体积优先兜底：压完仍未明显变小（≥ 原片 97%），或编码器没守住码率封顶（实测 SVT-AV1 capped CRF 会超出约 40%），
        // 自动按「封顶码率 / 原片平均码率 80%」中更小者降码率重压一次
        let sizeRetried = false;
        let outVideoKbps = 0;
        if (capKbps > 0 && mode !== 'target_size') {
            try { outVideoKbps = Math.round(((await probeVideo(tmpOutput)).videoBitrate || 0) / 1000); } catch { }
        }
        const capBroken = capKbps > 0 && !abrPrimary && outVideoKbps > capKbps * 1.1;
        if (mode !== 'target_size' && meta.duration > 0.5 && meta.filesize > 0
            && (capBroken || fs.statSync(tmpOutput).size >= meta.filesize * 0.97)) {
            const audioArgs = buildAudioArgs(meta, mode);
            const audioK = !meta.hasAudio ? 0
                : (audioArgs.includes('copy') ? Math.round((meta.audioBitrate || 128000) / 1000)
                    : parseInt(String(audioArgs[audioArgs.indexOf('-b:a') + 1] || '128'), 10) || 128);
            const totalK = (meta.filesize * 8) / meta.duration / 1000;
            const videoK = Math.max(120, Math.min(capKbps > 0 ? capKbps : Infinity, Math.floor(totalK * 0.8 - audioK)));
            const retryOutput = `${finalOutput}.vkd_retry.mp4`;
            emit({ stage: 'compressing', percent: 60, message: `${capBroken ? '码率超出体积上限' : '首次压制未变小'}，正在自动降码率重压（${videoK}k）保证体积更小…` });
            try {
                await runBin(ffmpeg, [
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-progress', 'pipe:1', '-nostats',
                    '-i', filePath,
                    ...vfArgs,
                    ...buildAbrVideoArgs(mode, videoK, { gpuEncoder }),
                    ...audioArgs,
                    '-movflags', '+faststart',
                    retryOutput,
                ], {
                    signal: controller.signal,
                    onStdout: chunk => {
                        const p = parseFfmpegProgress(chunk, meta.duration, { basePct: 60, spanPct: 39, phaseLabel: `降码率重压 (${videoK}k)` });
                        if (p) emit(p);
                    },
                });
                if (fs.existsSync(retryOutput) && fs.statSync(retryOutput).size < fs.statSync(tmpOutput).size) {
                    fs.unlinkSync(tmpOutput);
                    fs.renameSync(retryOutput, tmpOutput);
                    sizeRetried = true;
                    vmafScore = null;
                    usedEncoderLabel = `${usedEncoderLabel.replace(/ · VMAF [\d.]+/, '')} → 降码率重压 ${videoK}k`;
                }
            } finally {
                try { if (fs.existsSync(retryOutput)) fs.unlinkSync(retryOutput); } catch { }
            }
        }

        fs.renameSync(tmpOutput, finalOutput);
        tmpOutput = '';

        const outSize = fs.statSync(finalOutput).size;
        const savedBytes = meta.filesize - outSize;
        const savedPercent = meta.filesize > 0 ? Math.round((savedBytes / meta.filesize) * 1000) / 10 : 0;
        const largerWarning = savedBytes < 0 ? '原视频已极度压缩，本次重编码体积略增，建议保留原文件' : '';

        emit({
            stage: 'done',
            percent: 100,
            outputPath: finalOutput,
            inputSize: meta.filesize,
            outputSize: outSize,
            savedPercent,
            vmafScore,
            encoder: usedEncoderLabel,
            warning: largerWarning,
            message: '压缩完成',
        });

        return {
            output_path: finalOutput,
            input_size: meta.filesize,
            output_size: outSize,
            saved_percent: savedPercent,
            crf: chosenCrf,
            vmaf_score: vmafScore,
            encoder: usedEncoderLabel,
            hdr_tonemapped: appliedHdrTonemap,
            size_cap_kbps: capKbps,
            size_retried: sizeRetried,
            warning: largerWarning,
        };
    } finally {
        activeJobs.delete(jobId);
        if (tmpOutput && fs.existsSync(tmpOutput)) {
            try { fs.unlinkSync(tmpOutput); } catch { }
        }
        if (passLogPrefix) {
            for (const ext of ['-0.log', '-0.log.mbtree', '.log']) {
                try { if (fs.existsSync(passLogPrefix + ext)) fs.unlinkSync(passLogPrefix + ext); } catch { }
            }
        }
    }
}

/** 8 秒极速试压预览：从片中抽样压出短片并估算整片体积与画质，满意再全片压制 */
async function previewCompressSample(filePath, options = {}) {
    const mp = require('./mediaPaths');
    const safeInputPath = mp.assertSafeLocalPath(filePath, '待试压视频');
    const mode = normalizeCompressMode(options.mode);
    const qualityTier = normalizeQualityTier(options.qualityTier);
    const {
        targetSizeMb = 25,
        maxHeight = 0,
        useGpu = false,
        sampleSec = 8,
    } = options;
    const ffmpeg = resolveBin('ffmpeg');
    const meta = await probeVideo(safeInputPath);
    const dur = Math.max(1, Math.min(Number(sampleSec) || 8, meta.duration > 0 ? meta.duration : 8));
    const startSec = meta.duration > dur + 2 ? Math.round(meta.duration * 0.35 * 10) / 10 : 0;

    let gpuEncoder = '';
    if (useGpu && mode !== 'editing' && mode !== 'target_size') {
        const gpus = await detectGpuEncoders();
        if (mode === 'compat') gpuEncoder = gpus.h264;
        else if (mode === 'balanced') gpuEncoder = gpus.hevc;
        else if (mode === 'extreme') gpuEncoder = gpus.av1;
    }
    const output8BitSdr = mode === 'compat' || mode === 'editing' || mode === 'target_size' || !!gpuEncoder;
    const { filter: videoFilter, appliedHdrTonemap } = buildVideoFilterChain(meta, maxHeight, { output8BitSdr });
    const vfArgs = videoFilter ? ['-vf', videoFilter] : [];

    let previewDir;
    try { previewDir = require('./settings').getSecureTmpDir('videotoolbox-preview'); } catch {
        previewDir = path.join(os.tmpdir(), 'videotoolbox-preview');
    }
    fs.mkdirSync(previewDir, { recursive: true });
    const safeStem = path.parse(safeInputPath).name.replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 32) || 'clip';
    const samplePath = path.join(previewDir, `${safeStem}_${mode}_${crypto.randomBytes(6).toString('hex')}.mp4`);
    if (!mp.isPathInsideDir(samplePath, previewDir)) {
        throw new Error('安全策略：预览样片路径非法');
    }

    let vArgs;
    let aArgs;
    let encLabel;
    if (mode === 'target_size') {
        const targetMb = Math.max(2, Number(targetSizeMb) || 25);
        const audioKbps = meta.hasAudio ? (targetMb <= 15 ? 64 : targetMb <= 40 ? 96 : 128) : 0;
        const totalKbps = meta.duration > 0.5 ? (targetMb * 8192 * 0.96) / meta.duration : 1500;
        const videoKbps = Math.max(120, Math.floor(totalKbps - audioKbps));
        vArgs = ['-c:v', 'libx264', '-preset', 'fast', '-b:v', `${videoKbps}k`, '-pix_fmt', 'yuv420p'];
        aArgs = buildAudioArgs(meta, 'compat', audioKbps);
        encLabel = `目标 ${targetMb}MB (${videoKbps}k)`;
    } else {
        const bounds = MODE_CRF_DEFAULTS[mode] || MODE_CRF_DEFAULTS.compat;
        const crf = bounds[qualityTier] || bounds.balanced;
        const capKbps = computeSizeCapKbps(meta, mode, maxHeight);
        vArgs = buildVideoCodecArgs(mode, crf, { gpuEncoder, fastSample: true, capKbps });
        aArgs = buildAudioArgs(meta, mode);
        const baseName = gpuEncoder || (mode === 'extreme' ? 'SVT-AV1 10-bit' : mode === 'balanced' ? 'H.265 10-bit' : mode === 'editing' ? '剪辑友好 H.264 CFR' : 'H.264');
        encLabel = `${baseName} CRF ${crf}${capKbps ? ` · 封顶 ${capKbps}k` : ''}${appliedHdrTonemap ? ' · HDR→SDR' : ''}`;
    }

    await runBin(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', startSec.toFixed(2),
        '-t', dur.toFixed(2),
        '-i', safeInputPath,
        ...vfArgs,
        ...vArgs,
        ...aArgs,
        '-movflags', '+faststart',
        samplePath,
    ], { timeout: 120000 });

    if (!fs.existsSync(samplePath)) throw new Error('样片生成失败');
    const sampleSize = fs.statSync(samplePath).size;
    const estFullSize = meta.duration > 0
        ? Math.round((sampleSize / dur) * meta.duration)
        : sampleSize;
    const estSavedPercent = meta.filesize > 0
        ? Math.round(((meta.filesize - estFullSize) / meta.filesize) * 1000) / 10
        : 0;

    return {
        sample_path: samplePath,
        sample_duration: Math.round(dur * 10) / 10,
        start_sec: startSec,
        sample_size: sampleSize,
        input_size: meta.filesize,
        est_full_size: estFullSize,
        est_saved_percent: estSavedPercent,
        encoder: encLabel,
        hdr_tonemapped: appliedHdrTonemap,
    };
}

module.exports = {
    probeVideo,
    detectGpuEncoders,
    buildScaleFilter,
    buildVideoFilterChain,
    computeSizeCapKbps,
    compressVideo,
    previewCompressSample,
    cancelCompression,
};
