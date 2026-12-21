'use strict';
/**
 * 视频工具箱 · 录后快编引擎（纯内置 FFmpeg 9.1，零外部依赖）
 * 支持：
 * 1) 首尾拖拽裁剪 + 多段中间废片剪除（trim/atrim + concat，所有特效时间戳自动对齐）
 * 2) 隐私局部模糊 / 像素马赛克打码（gblur / pixelize + 分段 enable）
 * 3) 所见即所得画面标注图层叠加（文字/箭头/矩形/椭圆/高亮/自动步骤圆标/水印 → 高分透明 PNG overlay，彻底防注入与乱码）
 * 4) 后期局部平滑缩放（Zoom Effects，平滑缓入/停留/缓出）
 * 5) 片头 / 片尾标题页（高分 PNG + 淡入淡出无缝拼接）
 * 6) 一键导出：高清 MP4（GPU 自动优选）、省流极小体积 MP4、两遍调色板高清动图 GIF、纯音频 MP3/M4A
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpegService = require('./ffmpeg');
const settingsService = require('./settings');
const mediaPaths = require('./mediaPaths');
const { probeVideo, detectGpuEncoders } = require('./videoCompressor');

const activeEditorJobs = new Map();
const MAX_PNG_BYTES = 16 * 1024 * 1024;
const MAX_LAYERS = 24;
const MAX_BLURS = 24;
const MAX_ZOOMS = 12;
const MAX_CLIPS = 200;

function resolveFfmpeg() {
    const resolved = ffmpegService.resolveCommand('ffmpeg');
    if (resolved && resolved !== 'ffmpeg') return resolved;
    return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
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

function runFfmpeg(args, { cwd, signal, duration = 0, jobId = '', phase = '正在导出…', onProgress, pctBase = 0, pctSpan = 100 } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('已停止导出'));
    return new Promise((resolve, reject) => {
        const proc = spawn(resolveFfmpeg(), args, { cwd, windowsHide: true, timeout: 3600000 });
        let stderr = '';
        const onAbort = () => killProcTree(proc);
        signal?.addEventListener('abort', onAbort, { once: true });

        proc.stdout?.on('data', d => {
            const s = d.toString();
            if (onProgress && duration > 0) {
                const m = s.match(/out_time_us=(\d+)/);
                const sp = s.match(/speed=\s*([\d.]+)x/);
                if (m) {
                    const ratio = Math.min(1, Math.max(0, Number(m[1]) / 1e6 / duration));
                    const pct = Math.min(99, Math.round((pctBase + ratio * pctSpan) * 10) / 10);
                    onProgress({ jobId, stage: 'processing', percent: pct, speed: sp ? `${parseFloat(sp[1]).toFixed(1)}x` : '', message: phase });
                }
            }
        });
        proc.stderr?.on('data', d => { stderr = (stderr + d.toString()).slice(-128 * 1024); });
        proc.on('error', err => {
            signal?.removeEventListener('abort', onAbort);
            reject(new Error(`启动 FFmpeg 失败: ${err.message}`));
        });
        proc.on('close', code => {
            signal?.removeEventListener('abort', onAbort);
            if (signal?.aborted) return reject(new Error('已停止导出'));
            if (code === 0) resolve({ stderr });
            else {
                console.error('[quickVideoEditor] FFmpeg error:', stderr.slice(-1500));
                reject(new Error(require('./media-error').formatMediaError(stderr, `FFmpeg 导出失败 (code ${code})`)));
            }
        });
    });
}

function clamp(v, lo, hi) {
    const n = Number(v);
    if (!Number.isFinite(n)) return lo;
    return Math.max(lo, Math.min(hi, n));
}

function roundEven(n, min = 2) {
    const v = Math.max(min, Math.round(Number(n) || min));
    return v % 2 === 0 ? v : v + 1;
}

function fmtSec(n) {
    return (Math.round(Number(n || 0) * 1000) / 1000).toFixed(3);
}

/**
 * 依据首尾裁剪与多段中间删除区，计算最终保留区间列表（按时间升序）
 */
function computeKeepSegments(duration, trimStart = 0, trimEnd = 0, cutSegments = []) {
    const total = Math.max(0, Number(duration) || 0);
    if (total <= 0.05) return [];
    const s0 = clamp(trimStart, 0, Math.max(0, total - 0.05));
    const e0 = trimEnd > 0 ? clamp(trimEnd, s0 + 0.05, total) : total;

    const cuts = (Array.isArray(cutSegments) ? cutSegments.slice(0, MAX_CLIPS) : [])
        .map(c => ({
            start: clamp(c?.start, s0, e0),
            end: clamp(c?.end, s0, e0),
        }))
        .filter(c => c.end - c.start >= 0.05)
        .sort((a, b) => a.start - b.start);

    // 合并重叠删除区
    const merged = [];
    for (const c of cuts) {
        const last = merged[merged.length - 1];
        if (last && c.start <= last.end + 0.02) {
            last.end = Math.max(last.end, c.end);
        } else {
            merged.push({ start: c.start, end: c.end });
        }
    }

    const keeps = [];
    let cursor = s0;
    for (const cut of merged) {
        if (cut.start - cursor >= 0.05) {
            keeps.push({ start: cursor, end: cut.start });
        }
        cursor = Math.max(cursor, cut.end);
    }
    if (e0 - cursor >= 0.05) {
        keeps.push({ start: cursor, end: e0 });
    }
    return keeps;
}

/**
 * 将原视频时间轴区间 [origStart, origEnd] 映射到删减拼接（及分段独立变速）后的时间轴
 * keepSegments 每项支持可选 speed (>0)，未指定时默认 1（保持纯函数完全向后兼容）
 */
function mapIntervalToKeptTimeline(origStart, origEnd, keepSegments, timeOffset = 0) {
    const out = [];
    let acc = Number(timeOffset) || 0;
    for (const seg of keepSegments) {
        const spd = Number(seg.speed) > 0 ? Number(seg.speed) : 1;
        const segDur = (seg.end - seg.start) / spd;
        const ovStart = Math.max(origStart, seg.start);
        const ovEnd = Math.min(origEnd, seg.end);
        if (ovEnd - ovStart >= 0.03) {
            const mappedStart = acc + (ovStart - seg.start) / spd;
            const mappedEnd = acc + (ovEnd - seg.start) / spd;
            const prev = out[out.length - 1];
            if (prev && Math.abs(mappedStart - prev.end) < 0.02) {
                prev.end = mappedEnd;
            } else {
                out.push({ start: mappedStart, end: mappedEnd });
            }
        }
        acc += segDur;
    }
    return out;
}

/**
 * 解析剪映式分段切片（clips）或传统 trim+cutSegments，输出带分段独立倍速与静音标记的保留段列表
 */
function resolveKeptClipTimeline(duration, {
    trimStart = 0,
    trimEnd = 0,
    cutSegments = [],
    clips = [],
    globalSpeed = 1,
    globalMute = false,
} = {}) {
    const baseKeeps = computeKeepSegments(duration, trimStart, trimEnd, cutSegments);
    if (!baseKeeps.length) return [];
    const gSpd = clamp(globalSpeed ?? 1, 0.25, 8.0);

    if (!Array.isArray(clips) || !clips.length) {
        return baseKeeps.map(s => ({
            start: s.start,
            end: s.end,
            speed: gSpd,
            muted: !!globalMute,
        }));
    }

    const normClips = clips.slice(0, MAX_CLIPS)
        .map(c => ({
            start: clamp(c?.start, 0, duration),
            end: clamp(c?.end, 0, duration),
            deleted: !!c?.deleted,
            speed: clamp(Number(c?.speed) || 1, 0.25, 8.0),
            muted: !!c?.muted,
        }))
        .filter(c => !c.deleted && c.end - c.start >= 0.04)
        .sort((a, b) => a.start - b.start);

    if (!normClips.length) return [];

    // 与首尾裁剪及附加删减区求交集
    const out = [];
    for (const c of normClips) {
        for (const bk of baseKeeps) {
            const s = Math.max(c.start, bk.start);
            const e = Math.min(c.end, bk.end);
            if (e - s >= 0.04) {
                out.push({
                    start: s,
                    end: e,
                    speed: clamp(c.speed * gSpd, 0.25, 8.0),
                    muted: !!(globalMute || c.muted),
                });
            }
        }
    }
    return out;
}

function decodePngDataUrl(dataUrl) {
    const raw = String(dataUrl || '').trim();
    const m = raw.match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/);
    if (!m) throw new Error('无效的 PNG 图层数据');
    const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    if (!buf.length || buf.length > MAX_PNG_BYTES) {
        throw new Error('PNG 图层大小超出允许范围');
    }
    // 校验 PNG 文件头魔数 89 50 4E 47 0D 0A 1A 0A
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (buf.length < 24 || !buf.subarray(0, 8).equals(sig)) {
        throw new Error('PNG 图层格式校验失败');
    }
    return buf;
}

function safeOutputFile(inputPath, outputDir, suffix, ext) {
    const safeIn = mediaPaths.assertSafeLocalPath(inputPath, '源视频');
    const dir = outputDir && String(outputDir).trim()
        ? mediaPaths.assertSafeLocalPath(String(outputDir).trim(), '输出目录')
        : path.dirname(safeIn);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.parse(safeIn).name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'recording';
    const safeSuffix = String(suffix || 'edited').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'edited';
    const safeExt = String(ext || 'mp4').replace(/[^a-zA-Z0-9]+/g, '').toLowerCase().slice(0, 8) || 'mp4';
    let candidate = path.join(dir, `${base}_${safeSuffix}.${safeExt}`);
    let idx = 2;
    while (fs.existsSync(candidate)) {
        candidate = path.join(dir, `${base}_${safeSuffix}_${idx}.${safeExt}`);
        idx++;
    }
    return candidate;
}

/**
 * 构建平滑局部缩放的 zoompan 表达式（针对已删减拼接后的时间轴）
 * 多个缩放段互斥取当前生效段，无缩放段时返回空字符串
 */
function buildZoompanFilter(mappedZooms, outW, outH, outFps) {
    if (!mappedZooms.length) return '';
    // 按起始时间排序并消除重叠
    const sorted = mappedZooms
        .filter(z => z.end - z.start >= 0.2 && z.scale > 1.05)
        .sort((a, b) => a.start - b.start);
    const clean = [];
    for (const z of sorted) {
        const last = clean[clean.length - 1];
        if (last && z.start < last.end) continue;
        clean.push(z);
    }
    if (!clean.length) return '';

    const fps = Math.max(10, Math.min(60, Math.round(outFps || 30)));
    // 使用帧序号 in 换算时间 t = in / fps，兼容性覆盖全部 FFmpeg 版本
    const tExpr = `(in/${fps})`;
    let zExpr = '1';
    let cxExpr = '0.5';
    let cyExpr = '0.5';

    for (let i = clean.length - 1; i >= 0; i--) {
        const z = clean[i];
        const s = fmtSec(z.start);
        const e = fmtSec(z.end);
        const dur = z.end - z.start;
        const ease = clamp(z.ease ?? 0.35, 0.08, dur / 2.2);
        const es = fmtSec(z.start + ease);
        const ee = fmtSec(z.end - ease);
        const ea = fmtSec(ease);
        const scaleDelta = (clamp(z.scale, 1.1, 3.2) - 1).toFixed(3);
        const cx = clamp(z.cx, 0.05, 0.95).toFixed(4);
        const cy = clamp(z.cy, 0.05, 0.95).toFixed(4);

        const ramp = `if(lt(${tExpr},${es}),sin(PI/2*(${tExpr}-${s})/${ea}),if(gt(${tExpr},${ee}),sin(PI/2*(${e}-${tExpr})/${ea}),1))`;
        const cond = `between(${tExpr},${s},${e})`;
        zExpr = `if(${cond},1+${scaleDelta}*${ramp},${zExpr})`;
        cxExpr = `if(${cond},${cx},${cxExpr})`;
        cyExpr = `if(${cond},${cy},${cyExpr})`;
    }

    const xExpr = `max(0,min(iw-iw/zoom,iw*(${cxExpr})-iw/(2*zoom)))`;
    const yExpr = `max(0,min(ih-ih/zoom,ih*(${cyExpr})-ih/(2*zoom)))`;
    return `zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${outW}x${outH}:fps=${fps}`;
}

function buildEnableExpr(intervals) {
    if (!intervals.length) return '';
    return intervals.map(iv => `between(t,${fmtSec(iv.start)},${fmtSec(iv.end)})`).join('+');
}

function cancelEditorJob(jobId) {
    const ctrl = activeEditorJobs.get(jobId);
    if (!ctrl) return { stopped: false };
    ctrl.abort();
    return { stopped: true };
}

async function probeEditorVideo(inputPath) {
    const safeIn = mediaPaths.assertSafeLocalPath(inputPath, '视频文件');
    if (!fs.existsSync(safeIn)) throw new Error('找不到视频文件');
    return await probeVideo(safeIn);
}

/**
 * 导出快编视频（支持 MP4 / 省流压缩 MP4 / 高清动图 GIF / 纯音频 MP3 & M4A）
 */
function buildAtempoChain(speed) {
    let s = clamp(speed, 0.25, 8.0);
    const parts = [];
    while (s > 2.0 + 1e-4) {
        parts.push('atempo=2.000');
        s /= 2.0;
    }
    while (s < 0.5 - 1e-4) {
        parts.push('atempo=0.500');
        s /= 0.5;
    }
    if (Math.abs(s - 1.0) > 0.005) {
        parts.push(`atempo=${s.toFixed(3)}`);
    }
    return parts;
}

/**
 * 专业后期人声变声（FFmpeg Rubber Band 共振峰保持引擎，时长不变）
 * 音高 α 与共振峰 β 独立控制：asetrate ×β 先整体偏移嗓腔，再由 Rubber Band 以共振峰保持模式
 * 把音高校正到 α、时长恢复原样，避免传统 asetrate+atempo 的“花栗鼠 / 慢放磁带”失真
 */
const VOICE_EXPORT_TABLE = {
    mature_male: { male: [-2.0, 0.92], female: [-7.0, 0.82], eq: 'male' },
    young_male: { male: [1.5, 1.04], female: [-5.0, 0.87], eq: 'male' },
    gentle_female: { male: [5.0, 1.15], female: [-1.0, 0.96], eq: 'female' },
    sweet_girl: { male: [7.0, 1.19], female: [2.0, 1.07], eq: 'female' },
};
const VOICE_LEGACY_ALIAS = { male: 'mature_male', deep: 'mature_male', female: 'gentle_female', bright: 'sweet_girl' };

function buildVoiceChangeFilters(preset, origin = 'male', sampleRate = 48000) {
    const pStr = String(preset || '');
    const key = Object.hasOwn(VOICE_EXPORT_TABLE, pStr) ? pStr : (Object.hasOwn(VOICE_LEGACY_ALIAS, pStr) ? VOICE_LEGACY_ALIAS[pStr] : '');
    const cfg = key ? VOICE_EXPORT_TABLE[key] : null;
    if (!cfg) return [];
    const [semi, beta] = cfg[origin === 'female' ? 'female' : 'male'];
    const alpha = Math.pow(2, semi / 12);
    const sr = Math.round(sampleRate);
    const rb = (tempo, pitch) =>
        `rubberband=tempo=${tempo.toFixed(5)}:pitch=${pitch.toFixed(5)}:formant=preserved:pitchq=quality:transients=smooth:detector=soft:channels=together`;
    const chain = [`aresample=${sr}`];
    if (Math.abs(beta - 1) < 0.005) {
        chain.push(rb(1, alpha));
    } else {
        chain.push(`asetrate=${Math.round(sr * beta)}`, `aresample=${sr}`, rb(1 / beta, alpha / beta));
    }
    chain.push(cfg.eq === 'female'
        ? 'equalizer=f=180:t=q:w=0.8:g=-2,equalizer=f=3000:t=q:w=1:g=1.5'
        : 'equalizer=f=150:t=q:w=0.8:g=1.5,equalizer=f=7000:t=q:w=1:g=-1.5');
    return chain;
}

/**
 * 提取时间轴缩略图胶片条（单次 FFmpeg 高速抽帧返回 JPEG DataURL 数组）
 */
async function extractFilmstrip(inputPath, { count = 16, thumbHeight = 56 } = {}) {
    const safeIn = mediaPaths.assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(safeIn)) throw new Error('找不到源视频文件');
    const meta = await probeVideo(safeIn);
    const dur = Math.max(0.2, Number(meta.duration) || 0.2);
    const safeCount = Math.max(4, Math.min(24, parseInt(count, 10) || 16));
    const safeH = Math.max(36, Math.min(96, parseInt(thumbHeight, 10) || 56));
    const workDir = path.join(settingsService.getSecureTmpDir('quick-editor-strip'), `st_${crypto.randomBytes(5).toString('hex')}`);
    fs.mkdirSync(workDir, { recursive: true });
    try {
        const fpsVal = (safeCount / dur).toFixed(4);
        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-i', safeIn,
            '-vf', `fps=${fpsVal},scale=-2:${safeH}`,
            '-frames:v', String(safeCount),
            '-q:v', '6',
            path.join(workDir, 't_%03d.jpg'),
        ], { cwd: workDir });

        const files = fs.readdirSync(workDir)
            .filter(f => f.endsWith('.jpg'))
            .sort();
        const frames = files.map((f, idx) => {
            const buf = fs.readFileSync(path.join(workDir, f));
            return {
                time: (idx / Math.max(1, files.length)) * dur,
                dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
            };
        });
        return { duration: dur, frames };
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { }
    }
}

/**
 * 毫秒级内存流式提取真实音频波形峰值数组（零临时文件、零外部依赖，支持数小时长视频）
 * 返回 0..1000 归一化包络峰值数组，供可缩放多轨时间轴绘制高对比声音波形
 */
async function extractAudioWaveform(inputPath, { buckets = 720 } = {}) {
    const safeIn = mediaPaths.assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(safeIn)) throw new Error('找不到源视频文件');
    const meta = await probeVideo(safeIn);
    const dur = Math.max(0.1, Number(meta.duration) || 0.1);
    const safeBuckets = Math.max(64, Math.min(2400, parseInt(buckets, 10) || 720));
    if (!meta.hasAudio) {
        return { hasAudio: false, duration: dur, peaks: new Array(safeBuckets).fill(0) };
    }

    // 自适应低采样率单声道 PCM：无论 5 秒还是 2 小时视频，总采样量恒定在 ~2.4 万点（约 48KB 内存）
    const targetSamples = safeBuckets * 32;
    const sampleRate = Math.max(120, Math.min(4000, Math.round(targetSamples / dur)));
    const MAX_PCM_BYTES = 4 * 1024 * 1024;

    const pcmBuf = await new Promise((resolve) => {
        const proc = spawn(resolveFfmpeg(), [
            '-hide_banner', '-loglevel', 'error',
            '-i', safeIn,
            '-vn', '-ac', '1', '-ar', String(sampleRate),
            '-f', 's16le', 'pipe:1',
        ], { windowsHide: true, timeout: 30000 });

        const chunks = [];
        let totalBytes = 0;
        proc.stderr?.resume();
        proc.stdout?.on('data', (chunk) => {
            if (totalBytes >= MAX_PCM_BYTES) {
                killProcTree(proc);
                return;
            }
            const take = totalBytes + chunk.length > MAX_PCM_BYTES
                ? chunk.subarray(0, MAX_PCM_BYTES - totalBytes)
                : chunk;
            chunks.push(take);
            totalBytes += take.length;
            if (totalBytes >= MAX_PCM_BYTES) killProcTree(proc);
        });
        proc.on('error', () => resolve(Buffer.alloc(0)));
        proc.on('close', () => resolve(Buffer.concat(chunks, totalBytes)));
    });

    const sampleCount = Math.floor(pcmBuf.length / 2);
    if (sampleCount < 4) {
        return { hasAudio: true, duration: dur, peaks: new Array(safeBuckets).fill(0) };
    }

    const rawPeaks = new Float32Array(safeBuckets);
    let globalMax = 0.01;
    for (let b = 0; b < safeBuckets; b++) {
        const i0 = Math.floor((b * sampleCount) / safeBuckets);
        const i1 = Math.max(i0 + 1, Math.min(sampleCount, Math.floor(((b + 1) * sampleCount) / safeBuckets)));
        let maxAbs = 0;
        for (let i = i0; i < i1; i++) {
            const v = Math.abs(pcmBuf.readInt16LE(i * 2)) / 32768;
            if (v > maxAbs) maxAbs = v;
        }
        rawPeaks[b] = maxAbs;
        if (maxAbs > globalMax) globalMax = maxAbs;
    }

    // 温和感知曲线归一化（既保留轻声说话波形细节，又突出高潮与静音段对比）
    const normCeiling = Math.max(0.18, Math.min(1, globalMax * 1.04));
    const peaks = new Array(safeBuckets);
    for (let b = 0; b < safeBuckets; b++) {
        const ratio = Math.min(1, rawPeaks[b] / normCeiling);
        peaks[b] = Math.round(Math.pow(ratio, 0.78) * 1000);
    }
    return { hasAudio: true, duration: dur, peaks };
}

/**
 * 将当前预览帧 PNG DataURL 安全保存至磁盘
 */
function saveSnapshotPng({ pngDataUrl, inputPath = '', outputDir = '' } = {}) {
    const buf = decodePngDataUrl(pngDataUrl);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let outPath;
    if (inputPath && String(inputPath).trim()) {
        outPath = safeOutputFile(inputPath, outputDir, `frame_${stamp}`, 'png');
    } else {
        const dir = outputDir && String(outputDir).trim()
            ? mediaPaths.assertSafeLocalPath(String(outputDir).trim(), '输出目录')
            : require('./outputRoot').defaultOutputRoot();
        fs.mkdirSync(dir, { recursive: true });
        outPath = path.join(dir, `截图_${stamp}.png`);
    }
    fs.writeFileSync(outPath, buf);
    return { filepath: outPath, filesize: buf.length };
}

async function exportEditedVideo(options = {}, onProgress = null) {
    const {
        inputPath: rawInput,
        outputDir = '',
        exportMode = 'mp4', // 'mp4' | 'mp4_compact' | 'gif' | 'mp3' | 'm4a'
        trimStart = 0,
        trimEnd = 0,
        cutSegments = [],
        clips = [],
        allowLosslessCopy = false,
        blurs = [],
        spotlights = [],
        zooms = [],
        crop = null, // { x, y, w, h } normalized 0..1
        playbackSpeed = 1,
        audioVolume = 1,
        muteAudio = false,
        audioFadeIn = 0,
        audioFadeOut = 0,
        voicePreset = 'none',
        voiceOrigin = 'male',
        bgmPath = '',
        bgmVolume = 0.25,
        outputPreset = 'source', // 'source' | '1080p' | '720p' | '480p' | 'vertical_9_16'
        annotationLayers = [],
        titlePage = null, // { enabled, pngDataUrl, duration, position: 'start' | 'end' }
        gifFps = 12,
        gifWidth = 640,
        compactMaxWidth = 1280,
        useGpu = true,
        jobId = crypto.randomUUID(),
    } = options;

    const safeMode = ['mp4', 'mp4_compact', 'gif', 'mp3', 'm4a'].includes(String(exportMode)) ? String(exportMode) : 'mp4';
    const inputPath = mediaPaths.assertSafeLocalPath(rawInput, '源视频');
    if (!fs.existsSync(inputPath)) throw new Error('找不到源视频文件');

    const safeSpeed = clamp(playbackSpeed ?? 1, 0.25, 8.0);
    const safeVol = clamp(audioVolume ?? 1, 0, 2.0);
    const safeFadeIn = clamp(audioFadeIn ?? 0, 0, 10);
    const safeFadeOut = clamp(audioFadeOut ?? 0, 0, 10);
    const safeBgmVol = clamp(bgmVolume ?? 0.25, 0, 1.5);
    let safeBgmPath = '';
    if (bgmPath && String(bgmPath).trim() && safeMode !== 'gif') {
        const candidateBgm = mediaPaths.assertSafeLocalPath(String(bgmPath).trim(), '背景音乐');
        if (fs.existsSync(candidateBgm)) safeBgmPath = candidateBgm;
    }

    const controller = new AbortController();
    activeEditorJobs.set(jobId, controller);
    const workDir = path.join(settingsService.getSecureTmpDir('quick-editor'), `job_${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(workDir, { recursive: true });
    let tmpOut = '';

    try {
        onProgress?.({ jobId, stage: 'processing', percent: 3, message: '正在分析视频轨道与编辑时间轴…' });
        const meta = await probeVideo(inputPath);
        const srcDuration = Math.max(0.1, Number(meta.duration) || 0);
        const keepSegments = resolveKeptClipTimeline(srcDuration, {
            trimStart,
            trimEnd,
            cutSegments,
            clips,
            globalSpeed: safeSpeed,
            globalMute: muteAudio,
        });
        if (!keepSegments.length) {
            throw new Error('裁剪后没有保留任何有效画面，请调整起止点或删减区间');
        }
        const keptDuration = keepSegments.reduce((sum, s) => sum + ((s.end - s.start) / (s.speed || 1)), 0);

        // 纯音频导出分支（MP3 / M4A）
        if (safeMode === 'mp3' || safeMode === 'm4a') {
            if (!meta.hasAudio && !safeBgmPath) throw new Error('当前视频不包含音轨，无法导出纯音频');
            const finalOut = safeOutputFile(inputPath, outputDir, 'audio', safeMode);
            tmpOut = `${finalOut}.vkd_tmp.${safeMode}`;
            const filters = [];
            const concatIns = [];
            const allSegsMuted = keepSegments.every(s => s.muted);
            if (meta.hasAudio && !muteAudio && !allSegsMuted) {
                keepSegments.forEach((seg, idx) => {
                    const segSpd = clamp(seg.speed || 1, 0.25, 8.0);
                    const segChain = ['asetpts=PTS-STARTPTS'];
                    if (Math.abs(segSpd - 1) > 0.005) segChain.push(...buildAtempoChain(segSpd));
                    if (seg.muted) segChain.push('volume=0');
                    segChain.push('aresample=48000', 'aformat=channel_layouts=stereo');
                    filters.push(`[0:a]atrim=start=${fmtSec(seg.start)}:end=${fmtSec(seg.end)},${segChain.join(',')}[a${idx}]`);
                    concatIns.push(`[a${idx}]`);
                });
                let aLabel = keepSegments.length === 1 ? '[a0]' : '[aout_raw]';
                if (keepSegments.length > 1) {
                    filters.push(`${concatIns.join('')}concat=n=${keepSegments.length}:v=0:a=1[aout_raw]`);
                }
                const aChain = [];
                aChain.push(...buildVoiceChangeFilters(voicePreset, voiceOrigin, 48000));
                if (Math.abs(safeVol - 1) > 0.01) aChain.push(`volume=${safeVol.toFixed(2)}`);
                if (safeFadeIn > 0.05) aChain.push(`afade=t=in:st=0:d=${fmtSec(Math.min(safeFadeIn, keptDuration / 2))}`);
                if (safeFadeOut > 0.05) aChain.push(`afade=t=out:st=${fmtSec(Math.max(0, keptDuration - safeFadeOut))}:d=${fmtSec(Math.min(safeFadeOut, keptDuration / 2))}`);
                if (aChain.length) {
                    filters.push(`${aLabel}${aChain.join(',')}[aout]`);
                    aLabel = '[aout]';
                }
                const codecArgs = safeMode === 'mp3'
                    ? ['-c:a', 'libmp3lame', '-b:a', '192k']
                    : ['-c:a', 'aac', '-b:a', '192k'];
                await runFfmpeg([
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-progress', 'pipe:1', '-nostats',
                    '-i', inputPath,
                    '-filter_complex', filters.join(';'),
                    '-map', aLabel,
                    '-vn',
                    ...codecArgs,
                    tmpOut,
                ], { signal: controller.signal, duration: keptDuration, jobId, phase: `正在导出 ${safeMode.toUpperCase()} 音频…`, onProgress });
            } else {
                const codecArgs = safeMode === 'mp3'
                    ? ['-c:a', 'libmp3lame', '-b:a', '192k']
                    : ['-c:a', 'aac', '-b:a', '192k'];
                await runFfmpeg([
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-progress', 'pipe:1', '-nostats',
                    '-i', safeBgmPath, '-t', fmtSec(keptDuration),
                    '-af', `volume=${safeBgmVol.toFixed(2)}`,
                    '-vn', ...codecArgs, tmpOut,
                ], { signal: controller.signal, duration: keptDuration, jobId, phase: `正在导出 ${safeMode.toUpperCase()} 音频…`, onProgress });
            }

            fs.renameSync(tmpOut, finalOut);
            tmpOut = '';
            const stat = fs.statSync(finalOut);
            onProgress?.({ jobId, stage: 'done', percent: 100, filepath: finalOut, filesize: stat.size, message: '导出完成' });
            return { filepath: finalOut, filesize: stat.size, duration: keptDuration, format: safeMode };
        }

        // 计算源画幅与裁剪区域（先裁切再缩放/标注）
        const rawSrcW = roundEven(meta.width || 1280, 16);
        const rawSrcH = roundEven(meta.height || 720, 16);
        let cropRect = null;
        let effSrcW = rawSrcW;
        let effSrcH = rawSrcH;
        if (crop && Number(crop.w) > 0.05 && Number(crop.h) > 0.05 && (Number(crop.w) < 0.995 || Number(crop.h) < 0.995)) {
            const cx = Math.max(0, Math.min(rawSrcW - 32, Math.round(clamp(crop.x, 0, 0.95) * rawSrcW / 2) * 2));
            const cy = Math.max(0, Math.min(rawSrcH - 32, Math.round(clamp(crop.y, 0, 0.95) * rawSrcH / 2) * 2));
            const cw = Math.max(32, Math.min(rawSrcW - cx, Math.round(clamp(crop.w, 0.05, 1) * rawSrcW / 2) * 2));
            const ch = Math.max(32, Math.min(rawSrcH - cy, Math.round(clamp(crop.h, 0.05, 1) * rawSrcH / 2) * 2));
            cropRect = { x: cx, y: cy, w: cw, h: ch };
            effSrcW = cw;
            effSrcH = ch;
        }

        // 计算目标分辨率与帧率（9:16 竖屏适配在所有打码/标注完成后执行，确保坐标 100% 精准）
        const srcFps = clamp(meta.fps || 30, 10, 60);
        let outW = effSrcW;
        let outH = effSrcH;
        let outFps = srcFps;
        const isVerticalPad = outputPreset === 'vertical_9_16' && safeMode !== 'gif';

        if (!isVerticalPad) {
            if (outputPreset === '1080p' && Math.max(effSrcW, effSrcH) > 1920) {
                const r = 1920 / Math.max(effSrcW, effSrcH);
                outW = roundEven(effSrcW * r, 16);
                outH = roundEven(effSrcH * r, 16);
            } else if (outputPreset === '720p' && Math.max(effSrcW, effSrcH) > 1280) {
                const r = 1280 / Math.max(effSrcW, effSrcH);
                outW = roundEven(effSrcW * r, 16);
                outH = roundEven(effSrcH * r, 16);
            } else if (outputPreset === '480p' && Math.max(effSrcW, effSrcH) > 854) {
                const r = 854 / Math.max(effSrcW, effSrcH);
                outW = roundEven(effSrcW * r, 16);
                outH = roundEven(effSrcH * r, 16);
            }
        } else if (Math.max(effSrcW, effSrcH) > 1920) {
            const r = 1920 / Math.max(effSrcW, effSrcH);
            outW = roundEven(effSrcW * r, 16);
            outH = roundEven(effSrcH * r, 16);
        }

        if (safeMode === 'gif') {
            const targetW = roundEven(clamp(gifWidth, 240, 1280), 16);
            if (outW > targetW) {
                outH = roundEven((outH * targetW) / outW, 16);
                outW = targetW;
            }
            outFps = clamp(gifFps, 8, 24);
        } else if (safeMode === 'mp4_compact') {
            const capW = roundEven(clamp(compactMaxWidth, 480, 1920), 16);
            if (outW > capW && !isVerticalPad) {
                outH = roundEven((outH * capW) / outW, 16);
                outW = capW;
            }
            outFps = Math.min(srcFps, 30);
        }

        // 准备片头/片尾标题页 PNG
        const hasTitle = !!(titlePage && titlePage.enabled && titlePage.pngDataUrl);
        const titleDur = hasTitle ? clamp(titlePage.duration ?? 2.5, 1, 10) : 0;
        const titlePos = titlePage?.position === 'end' ? 'end' : 'start';
        let titlePngPath = '';
        if (hasTitle) {
            titlePngPath = path.join(workDir, 'title_page.png');
            fs.writeFileSync(titlePngPath, decodePngDataUrl(titlePage.pngDataUrl));
        }

        // 准备所见即所得标注 PNG 图层（时间戳自动按分段倍速精确映射）
        const validLayers = [];
        for (const layer of (Array.isArray(annotationLayers) ? annotationLayers : []).slice(0, MAX_LAYERS)) {
            if (!layer || !layer.pngDataUrl) continue;
            const origS = clamp(layer.start ?? 0, 0, srcDuration);
            const origE = clamp(layer.end ?? srcDuration, origS, srcDuration);
            const mapped = mapIntervalToKeptTimeline(origS, origE, keepSegments, 0);
            if (!mapped.length) continue;
            const pngPath = path.join(workDir, `ann_${validLayers.length}.png`);
            fs.writeFileSync(pngPath, decodePngDataUrl(layer.pngDataUrl));
            validLayers.push({ pngPath, intervals: mapped });
        }

        // 映射局部模糊/马赛克区间
        const validBlurs = [];
        for (const b of (Array.isArray(blurs) ? blurs : []).slice(0, MAX_BLURS)) {
            if (!b) continue;
            const x = Math.max(0, Math.min(outW - 4, Math.round(clamp(b.x, 0, 0.99) * outW)));
            const y = Math.max(0, Math.min(outH - 4, Math.round(clamp(b.y, 0, 0.99) * outH)));
            const w = Math.max(8, Math.min(outW - x, Math.round(clamp(b.w, 0.01, 1) * outW)));
            const h = Math.max(8, Math.min(outH - y, Math.round(clamp(b.h, 0.01, 1) * outH)));
            const origS = clamp(b.start ?? 0, 0, srcDuration);
            const origE = clamp(b.end ?? srcDuration, origS, srcDuration);
            const mapped = mapIntervalToKeptTimeline(origS, origE, keepSegments, 0);
            if (!mapped.length) continue;
            const style = b.style === 'mosaic' ? 'mosaic' : 'blur';
            const strength = clamp(b.strength ?? 55, 10, 100);
            validBlurs.push({ x, y, w, h, style, strength, intervals: mapped });
        }

        // 映射聚光灯高亮聚焦区间
        const validSpots = [];
        for (const sp of (Array.isArray(spotlights) ? spotlights : []).slice(0, 12)) {
            if (!sp) continue;
            const x = Math.max(0, Math.min(outW - 8, Math.round(clamp(sp.x, 0, 0.98) * outW)));
            const y = Math.max(0, Math.min(outH - 8, Math.round(clamp(sp.y, 0, 0.98) * outH)));
            const w = Math.max(16, Math.min(outW - x, Math.round(clamp(sp.w, 0.02, 1) * outW)));
            const h = Math.max(16, Math.min(outH - y, Math.round(clamp(sp.h, 0.02, 1) * outH)));
            const origS = clamp(sp.start ?? 0, 0, srcDuration);
            const origE = clamp(sp.end ?? srcDuration, origS, srcDuration);
            const mapped = mapIntervalToKeptTimeline(origS, origE, keepSegments, 0);
            if (!mapped.length) continue;
            validSpots.push({ x, y, w, h, dim: clamp(sp.dim ?? 0.62, 0.2, 0.9), intervals: mapped });
        }

        // 映射后期局部动态缩放区间
        const mappedZooms = [];
        for (const z of (Array.isArray(zooms) ? zooms : []).slice(0, MAX_ZOOMS)) {
            if (!z) continue;
            const origS = clamp(z.start ?? 0, 0, srcDuration);
            const origE = clamp(z.end ?? srcDuration, origS, srcDuration);
            const mapped = mapIntervalToKeptTimeline(origS, origE, keepSegments, 0);
            for (const iv of mapped) {
                if (iv.end - iv.start >= 0.25) {
                    mappedZooms.push({
                        cx: clamp(z.cx ?? 0.5, 0.05, 0.95),
                        cy: clamp(z.cy ?? 0.5, 0.05, 0.95),
                        scale: clamp(z.scale ?? 1.8, 1.15, 3.0),
                        ease: clamp(z.ease ?? 0.35, 0.08, 1.2),
                        start: iv.start,
                        end: iv.end,
                    });
                }
            }
        }

        // LosslessCut 同款：纯剪辑无损流拷贝快速通道（仅做裁剪/分段删减，无任何滤镜/变速/变声/配乐/画幅缩放时 1 秒出片）
        const hasPerSegSpeedOrMute = keepSegments.some(s => Math.abs((s.speed || 1) - 1) > 0.005 || s.muted);
        const isPureCutEligible = safeMode === 'mp4'
            && !!allowLosslessCopy
            && !cropRect
            && outputPreset === 'source'
            && !validLayers.length
            && !validBlurs.length
            && !validSpots.length
            && !mappedZooms.length
            && !hasTitle
            && !safeBgmPath
            && !muteAudio
            && !hasPerSegSpeedOrMute
            && Math.abs(safeVol - 1) <= 0.01
            && safeFadeIn <= 0.05
            && safeFadeOut <= 0.05
            && (voicePreset === 'none' || !voicePreset);

        if (isPureCutEligible) {
            const finalOut = safeOutputFile(inputPath, outputDir, 'lossless', 'mp4');
            tmpOut = `${finalOut}.vkd_tmp.mp4`;
            try {
                onProgress?.({ jobId, stage: 'processing', percent: 25, message: '⚡ 正在执行无损流拷贝极速秒切…' });
                if (keepSegments.length === 1) {
                    const seg = keepSegments[0];
                    await runFfmpeg([
                        '-hide_banner', '-loglevel', 'error', '-y',
                        '-ss', fmtSec(seg.start),
                        '-to', fmtSec(seg.end),
                        '-i', inputPath,
                        '-map', '0:v:0',
                        '-map', '0:a?',
                        '-c', 'copy',
                        '-avoid_negative_ts', 'make_zero',
                        '-movflags', '+faststart',
                        tmpOut,
                    ], { signal: controller.signal, duration: keptDuration, jobId, phase: '⚡ 无损流拷贝导出中…', onProgress, pctBase: 25, pctSpan: 70 });
                } else {
                    const partPaths = [];
                    for (let i = 0; i < keepSegments.length; i++) {
                        const seg = keepSegments[i];
                        const partMp4 = path.join(workDir, `part_${String(i).padStart(3, '0')}.ts`);
                        await runFfmpeg([
                            '-hide_banner', '-loglevel', 'error', '-y',
                            '-ss', fmtSec(seg.start),
                            '-to', fmtSec(seg.end),
                            '-i', inputPath,
                            '-map', '0:v:0',
                            '-map', '0:a?',
                            '-c', 'copy',
                            '-bsf:v', 'h264_mp4toannexb',
                            '-f', 'mpegts',
                            partMp4,
                        ], { signal: controller.signal });
                        partPaths.push(partMp4);
                    }
                    const listFile = path.join(workDir, 'concat_list.txt');
                    fs.writeFileSync(listFile, partPaths.map(p => `file '${path.basename(p).replace(/[^A-Za-z0-9._-]/g, '_')}'`).join('\n'), 'utf8');
                    await runFfmpeg([
                        '-hide_banner', '-loglevel', 'error', '-y',
                        '-f', 'concat', '-safe', '1',
                        '-protocol_whitelist', 'file,pipe',
                        '-i', 'concat_list.txt',
                        '-c', 'copy',
                        '-bsf:a', 'aac_adtstoasc',
                        '-movflags', '+faststart',
                        tmpOut,
                    ], { cwd: workDir, signal: controller.signal, duration: keptDuration, jobId, phase: '⚡ 无损无缝拼接中…', onProgress, pctBase: 60, pctSpan: 35 });
                }
                fs.renameSync(tmpOut, finalOut);
                tmpOut = '';
                const stat = fs.statSync(finalOut);
                if (stat.size > 512) {
                    onProgress?.({ jobId, stage: 'done', percent: 100, filepath: finalOut, filesize: stat.size, message: '⚡ 无损极速导出完成' });
                    return { filepath: finalOut, filesize: stat.size, duration: keptDuration, width: rawSrcW, height: rawSrcH, format: 'mp4', lossless: true };
                }
            } catch (losslessErr) {
                if (controller.signal.aborted) throw losslessErr;
                // 若源视频并非 H.264/AAC（如 VP8/VP9 WebM）无法直接无损写入 MP4，自动回退帧级精准重编码
                try { if (tmpOut && fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch { }
            }
        }

        const totalOutDuration = keptDuration + titleDur;
        const keepOrigAudio = safeMode !== 'gif' && meta.hasAudio && !muteAudio;
        const includeAudio = safeMode !== 'gif' && (keepOrigAudio || !!safeBgmPath);

        // 构造 FFmpeg 输入参数与 filter_complex（使用精确 inputCount 计数）
        const inputs = ['-i', inputPath];
        let inputCount = 1;
        const layerInputIndices = [];
        for (const layer of validLayers) {
            layerInputIndices.push(inputCount++);
            inputs.push('-i', layer.pngPath);
        }
        let titleInputIdx = -1;
        if (hasTitle) {
            titleInputIdx = inputCount++;
            inputs.push('-loop', '1', '-t', fmtSec(titleDur), '-framerate', String(Math.round(outFps)), '-i', titlePngPath);
        }
        let silentAudioIdx = -1;
        if (hasTitle && includeAudio) {
            silentAudioIdx = inputCount++;
            inputs.push('-f', 'lavfi', '-t', fmtSec(titleDur), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
        }
        let bgmInputIdx = -1;
        if (safeBgmPath) {
            bgmInputIdx = inputCount++;
            inputs.push('-stream_loop', '-1', '-t', fmtSec(totalOutDuration), '-i', safeBgmPath);
        }

        const fg = [];
        // Step 1: 裁剪、分段独立倍速/分段静音与拼接主画面
        const segVideoLabels = [];
        const segAudioLabels = [];
        const cropExpr = cropRect ? `crop=${cropRect.w}:${cropRect.h}:${cropRect.x}:${cropRect.y},` : '';
        keepSegments.forEach((seg, idx) => {
            const segSpd = clamp(seg.speed || 1, 0.25, 8.0);
            const speedVideoExpr = Math.abs(segSpd - 1) > 0.005 ? `setpts=(PTS-STARTPTS)/${segSpd.toFixed(4)},` : 'setpts=PTS-STARTPTS,';
            fg.push(
                `[0:v]trim=start=${fmtSec(seg.start)}:end=${fmtSec(seg.end)},${speedVideoExpr}` +
                `${cropExpr}fps=${outFps},scale=${outW}:${outH}:flags=lanczos,setsar=1,format=rgba[vs${idx}]`
            );
            segVideoLabels.push(`[vs${idx}]`);
            if (keepOrigAudio) {
                const segAudioChain = ['asetpts=PTS-STARTPTS'];
                if (Math.abs(segSpd - 1) > 0.005) segAudioChain.push(...buildAtempoChain(segSpd));
                if (seg.muted) segAudioChain.push('volume=0');
                segAudioChain.push('aresample=48000', 'aformat=channel_layouts=stereo');
                fg.push(`[0:a]atrim=start=${fmtSec(seg.start)}:end=${fmtSec(seg.end)},${segAudioChain.join(',')}[as${idx}]`);
                segAudioLabels.push(`[as${idx}]`);
            }
        });

        let curV = segVideoLabels[0];
        let curA = keepOrigAudio ? segAudioLabels[0] : '';
        if (keepSegments.length > 1) {
            if (keepOrigAudio) {
                const interleaved = [];
                for (let i = 0; i < keepSegments.length; i++) interleaved.push(segVideoLabels[i], segAudioLabels[i]);
                fg.push(`${interleaved.join('')}concat=n=${keepSegments.length}:v=1:a=1[vcat][acat]`);
                curV = '[vcat]';
                curA = '[acat]';
            } else {
                fg.push(`${segVideoLabels.join('')}concat=n=${keepSegments.length}:v=1:a=0[vcat]`);
                curV = '[vcat]';
            }
        }

        // 原声变声、全局音量、淡入淡出（分段变速已在各片段内对齐完成）
        if (keepOrigAudio && curA) {
            const aFilters = [];
            aFilters.push(...buildVoiceChangeFilters(voicePreset, voiceOrigin, 48000));
            if (Math.abs(safeVol - 1) > 0.01) aFilters.push(`volume=${safeVol.toFixed(2)}`);
            if (safeFadeIn > 0.05) aFilters.push(`afade=t=in:st=0:d=${fmtSec(Math.min(safeFadeIn, keptDuration / 2))}`);
            if (safeFadeOut > 0.05) aFilters.push(`afade=t=out:st=${fmtSec(Math.max(0, keptDuration - safeFadeOut))}:d=${fmtSec(Math.min(safeFadeOut, keptDuration / 2))}`);
            if (aFilters.length) {
                fg.push(`${curA}${aFilters.join(',')}[aprocessed]`);
                curA = '[aprocessed]';
            }
        }

        // Step 2: 隐私模糊 / 马赛克打码
        validBlurs.forEach((b, idx) => {
            const enable = buildEnableExpr(b.intervals);
            const baseLbl = `[vb_base_${idx}]`;
            const cropLbl = `[vb_crop_${idx}]`;
            const blurLbl = `[vb_eff_${idx}]`;
            const outLbl = `[vb_out_${idx}]`;
            fg.push(`${curV}split=2${baseLbl}${cropLbl}`);
            if (b.style === 'mosaic') {
                const block = Math.max(4, Math.min(48, Math.round(4 + (b.strength / 100) * 28)));
                fg.push(`${cropLbl}crop=${b.w}:${b.h}:${b.x}:${b.y},pixelize=w=${block}:h=${block}${blurLbl}`);
            } else {
                const sigma = Math.max(3, Math.min(40, Math.round(3 + (b.strength / 100) * 26)));
                fg.push(`${cropLbl}crop=${b.w}:${b.h}:${b.x}:${b.y},gblur=sigma=${sigma}:steps=2${blurLbl}`);
            }
            fg.push(`${baseLbl}${blurLbl}overlay=${b.x}:${b.y}:enable='${enable}'${outLbl}`);
            curV = outLbl;
        });

        // Step 2.5: 聚光灯聚焦暗角（仅高亮焦点框内，四周柔和压暗）
        validSpots.forEach((sp, idx) => {
            const enable = buildEnableExpr(sp.intervals);
            const keepBright = (1 - sp.dim).toFixed(2);
            const bgLbl = `[sp_bg_${idx}]`;
            const fgLbl = `[sp_fg_${idx}]`;
            const darkLbl = `[sp_dk_${idx}]`;
            const dimAllLbl = `[sp_da_${idx}]`;
            const outLbl = `[sp_out_${idx}]`;
            fg.push(`${curV}split=3${bgLbl}${dimAllLbl}${fgLbl}`);
            fg.push(`${dimAllLbl}colorchannelmixer=rr=${keepBright}:gg=${keepBright}:bb=${keepBright}[sp_dim_${idx}]`);
            fg.push(`${fgLbl}crop=${sp.w}:${sp.h}:${sp.x}:${sp.y}[sp_box_${idx}]`);
            fg.push(`[sp_dim_${idx}][sp_box_${idx}]overlay=${sp.x}:${sp.y}${darkLbl}`);
            fg.push(`${bgLbl}${darkLbl}overlay=0:0:enable='${enable}'${outLbl}`);
            curV = outLbl;
        });

        // Step 3: 后期局部动态平滑缩放（Zoom Effects）
        const zoomFilter = buildZoompanFilter(mappedZooms, outW, outH, outFps);
        if (zoomFilter) {
            fg.push(`${curV}${zoomFilter},format=rgba[vzoom]`);
            curV = '[vzoom]';
        }

        // Step 4: 所见即所得标注 PNG 图层叠加
        validLayers.forEach((layer, idx) => {
            const inIdx = layerInputIndices[idx];
            const enable = buildEnableExpr(layer.intervals);
            const scaledAnn = `[ann_s_${idx}]`;
            const outLbl = `[vann_${idx}]`;
            fg.push(`[${inIdx}:v]scale=${outW}:${outH}:flags=lanczos,format=rgba${scaledAnn}`);
            fg.push(`${curV}${scaledAnn}overlay=0:0:enable='${enable}'${outLbl}`);
            curV = outLbl;
        });

        // Step 4.5: 若导出 9:16 竖屏成片，在全部打码/缩放/标注完成后做居中毛玻璃竖屏包装
        let finalW = outW;
        let finalH = outH;
        if (isVerticalPad) {
            finalW = 1080;
            finalH = 1920;
            fg.push(`${curV}split=2[vpad_bg][vpad_fg]`);
            fg.push(`[vpad_bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=28:steps=2[vpad_bgb]`);
            fg.push(`[vpad_fg]scale=1080:1920:force_original_aspect_ratio=decrease[vpad_fgs]`);
            fg.push(`[vpad_bgb][vpad_fgs]overlay=(W-w)/2:(H-h)/2,setsar=1,format=rgba[vpad_out]`);
            curV = '[vpad_out]';
        }

        // Step 5: 拼接片头或片尾标题页
        if (hasTitle && titleInputIdx >= 0) {
            const fadeOutStart = fmtSec(Math.max(0.2, titleDur - 0.35));
            fg.push(
                `[${titleInputIdx}:v]scale=${finalW}:${finalH}:flags=lanczos,setsar=1,fps=${outFps},format=rgba,` +
                `fade=t=in:st=0:d=0.35,fade=t=out:st=${fadeOutStart}:d=0.35[vtitle]`
            );
            if (keepOrigAudio && silentAudioIdx >= 0) {
                fg.push(`[${silentAudioIdx}:a]aresample=48000,aformat=channel_layouts=stereo[atitle]`);
                if (titlePos === 'start') {
                    fg.push(`[vtitle][atitle]${curV}${curA}concat=n=2:v=1:a=1[vfinal_raw][afinal]`);
                } else {
                    fg.push(`${curV}${curA}[vtitle][atitle]concat=n=2:v=1:a=1[vfinal_raw][afinal]`);
                }
                curV = '[vfinal_raw]';
                curA = '[afinal]';
            } else {
                if (titlePos === 'start') {
                    fg.push(`[vtitle]${curV}concat=n=2:v=1:a=0[vfinal_raw]`);
                } else {
                    fg.push(`${curV}[vtitle]concat=n=2:v=1:a=0[vfinal_raw]`);
                }
                curV = '[vfinal_raw]';
            }
        }

        // Step 5.5: 混入背景音乐 BGM（支持有原声混音与无原声纯配乐）
        if (bgmInputIdx >= 0 && includeAudio) {
            const bgmFadeOut = safeFadeOut > 0.05 ? `,afade=t=out:st=${fmtSec(Math.max(0, totalOutDuration - safeFadeOut))}:d=${fmtSec(Math.min(safeFadeOut, totalOutDuration / 2))}` : '';
            fg.push(`[${bgmInputIdx}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${safeBgmVol.toFixed(2)}${bgmFadeOut}[abgm]`);
            if (curA) {
                fg.push(`${curA}[abgm]amix=inputs=2:duration=first:normalize=0[amixed]`);
                curA = '[amixed]';
            } else {
                curA = '[abgm]';
            }
        }

        // Step 6: 按目标格式输出（GIF 两遍工业级调色板 vs MP4）
        if (safeMode === 'gif') {
            const finalOut = safeOutputFile(inputPath, outputDir, 'clip', 'gif');
            tmpOut = `${finalOut}.vkd_tmp.gif`;
            const palettePath = path.join(workDir, 'palette.png');

            // Pass 1: 渲染合成流并生成专属最优调色板
            const fgPass1 = [...fg, `${curV}palettegen=stats_mode=diff:max_colors=256[pal]`];
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                ...inputs,
                '-filter_complex', fgPass1.join(';'),
                '-map', '[pal]',
                palettePath,
            ], {
                signal: controller.signal,
                duration: totalOutDuration,
                jobId,
                phase: '正在分析 GIF 高画质调色板（1/2）…',
                onProgress,
                pctBase: 5,
                pctSpan: 45,
            });

            // Pass 2: 应用调色板导出高质量 GIF
            const palIdx = inputCount;
            const fgPass2 = [...fg, `${curV}[${palIdx}:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle[vgif]`];
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                ...inputs,
                '-i', palettePath,
                '-filter_complex', fgPass2.join(';'),
                '-map', '[vgif]',
                '-loop', '0',
                tmpOut,
            ], {
                signal: controller.signal,
                duration: totalOutDuration,
                jobId,
                phase: '正在生成高清动图 GIF（2/2）…',
                onProgress,
                pctBase: 50,
                pctSpan: 48,
            });

            fs.renameSync(tmpOut, finalOut);
            tmpOut = '';
            const stat = fs.statSync(finalOut);
            onProgress?.({ jobId, stage: 'done', percent: 100, filepath: finalOut, filesize: stat.size, message: 'GIF 导出完成' });
            return { filepath: finalOut, filesize: stat.size, duration: totalOutDuration, width: outW, height: outH, format: 'gif' };
        }

        // MP4 / 省流压缩 MP4 导出
        const suffix = safeMode === 'mp4_compact' ? 'compact' : 'edited';
        const finalOut = safeOutputFile(inputPath, outputDir, suffix, 'mp4');
        tmpOut = `${finalOut}.vkd_tmp.mp4`;
        const fgMp4 = [...fg, `${curV}format=yuv420p[vout]`];
        const filterGraphStr = fgMp4.join(';');

        const buildEncodeArgs = (encoderName) => {
            const common = [
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                ...inputs,
                '-filter_complex', filterGraphStr,
                '-map', '[vout]',
            ];
            if (includeAudio && curA) {
                common.push('-map', curA, '-c:a', 'aac', '-b:a', safeMode === 'mp4_compact' ? '96k' : '160k');
            } else {
                common.push('-an');
            }
            if (encoderName === 'h264_nvenc') {
                common.push('-c:v', 'h264_nvenc', '-preset', 'p5', '-cq', safeMode === 'mp4_compact' ? '28' : '21');
            } else if (encoderName === 'h264_qsv') {
                common.push('-c:v', 'h264_qsv', '-global_quality', safeMode === 'mp4_compact' ? '28' : '21');
            } else if (encoderName === 'h264_amf') {
                common.push('-c:v', 'h264_amf', '-rc', 'cqp', '-qp_i', safeMode === 'mp4_compact' ? '27' : '20', '-qp_p', safeMode === 'mp4_compact' ? '29' : '22');
            } else {
                common.push(
                    '-c:v', 'libx264',
                    '-preset', safeMode === 'mp4_compact' ? 'medium' : 'fast',
                    '-crf', safeMode === 'mp4_compact' ? '26' : '19',
                    '-tune', 'animation'
                );
            }
            common.push('-pix_fmt', 'yuv420p', '-movflags', '+faststart', tmpOut);
            return common;
        };

        let encoder = 'libx264';
        if (useGpu && (safeMode === 'mp4' || safeMode === 'mp4_compact')) {
            try {
                const gpus = await detectGpuEncoders();
                if (gpus?.h264?.length) encoder = gpus.h264[0];
            } catch { }
        }

        try {
            await runFfmpeg(buildEncodeArgs(encoder), {
                signal: controller.signal,
                duration: totalOutDuration,
                jobId,
                phase: safeMode === 'mp4_compact' ? '正在省流压缩导出 MP4…' : '正在高清渲染导出 MP4…',
                onProgress,
                pctBase: 5,
                pctSpan: 93,
            });
        } catch (err) {
            if (encoder !== 'libx264' && !controller.signal.aborted) {
                try { fs.unlinkSync(tmpOut); } catch { }
                await runFfmpeg(buildEncodeArgs('libx264'), {
                    signal: controller.signal,
                    duration: totalOutDuration,
                    jobId,
                    phase: '显卡编码不可用，已切换软件高清渲染 MP4…',
                    onProgress,
                    pctBase: 5,
                    pctSpan: 93,
                });
            } else {
                throw err;
            }
        }

        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        const stat = fs.statSync(finalOut);
        onProgress?.({ jobId, stage: 'done', percent: 100, filepath: finalOut, filesize: stat.size, message: '导出完成' });
        return { filepath: finalOut, filesize: stat.size, duration: totalOutDuration, width: finalW, height: finalH, format: safeMode };
    } finally {
        activeEditorJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) { try { fs.unlinkSync(tmpOut); } catch { } }
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { }
    }
}

module.exports = {
    probeEditorVideo,
    extractFilmstrip,
    extractAudioWaveform,
    saveSnapshotPng,
    exportEditedVideo,
    cancelEditorJob,
    computeKeepSegments,
    resolveKeptClipTimeline,
    mapIntervalToKeptTimeline,
    buildZoompanFilter,
    buildAtempoChain,
    buildVoiceChangeFilters,
    decodePngDataUrl,
};
