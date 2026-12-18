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

    const cuts = (Array.isArray(cutSegments) ? cutSegments : [])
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
 * 将原视频时间轴区间 [origStart, origEnd] 映射到删减拼接后的时间轴（返回 0 或多个输出区间）
 */
function mapIntervalToKeptTimeline(origStart, origEnd, keepSegments, timeOffset = 0) {
    const out = [];
    let acc = Number(timeOffset) || 0;
    for (const seg of keepSegments) {
        const segDur = seg.end - seg.start;
        const ovStart = Math.max(origStart, seg.start);
        const ovEnd = Math.min(origEnd, seg.end);
        if (ovEnd - ovStart >= 0.03) {
            const mappedStart = acc + (ovStart - seg.start);
            const mappedEnd = acc + (ovEnd - seg.start);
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
async function exportEditedVideo(options = {}, onProgress = null) {
    const {
        inputPath: rawInput,
        outputDir = '',
        exportMode = 'mp4', // 'mp4' | 'mp4_compact' | 'gif' | 'mp3' | 'm4a'
        trimStart = 0,
        trimEnd = 0,
        cutSegments = [],
        blurs = [],
        zooms = [],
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

    const controller = new AbortController();
    activeEditorJobs.set(jobId, controller);
    const workDir = path.join(settingsService.getSecureTmpDir('quick-editor'), `job_${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(workDir, { recursive: true });
    let tmpOut = '';

    try {
        onProgress?.({ jobId, stage: 'processing', percent: 3, message: '正在分析视频轨道与编辑时间轴…' });
        const meta = await probeVideo(inputPath);
        const srcDuration = Math.max(0.1, Number(meta.duration) || 0);
        const keepSegments = computeKeepSegments(srcDuration, trimStart, trimEnd, cutSegments);
        if (!keepSegments.length) {
            throw new Error('裁剪后没有保留任何有效画面，请调整起止点或删减区间');
        }
        const keptDuration = keepSegments.reduce((sum, s) => sum + (s.end - s.start), 0);

        // 纯音频导出分支（MP3 / M4A）
        if (safeMode === 'mp3' || safeMode === 'm4a') {
            if (!meta.hasAudio) throw new Error('当前视频不包含音轨，无法导出纯音频');
            const finalOut = safeOutputFile(inputPath, outputDir, 'audio', safeMode);
            tmpOut = `${finalOut}.vkd_tmp.${safeMode}`;
            const filters = [];
            const concatIns = [];
            keepSegments.forEach((seg, idx) => {
                filters.push(`[0:a]atrim=start=${fmtSec(seg.start)}:end=${fmtSec(seg.end)},asetpts=PTS-STARTPTS[a${idx}]`);
                concatIns.push(`[a${idx}]`);
            });
            const aOutLabel = keepSegments.length === 1 ? '[a0]' : '[aout]';
            if (keepSegments.length > 1) {
                filters.push(`${concatIns.join('')}concat=n=${keepSegments.length}:v=0:a=1[aout]`);
            }
            const codecArgs = safeMode === 'mp3'
                ? ['-c:a', 'libmp3lame', '-b:a', '192k']
                : ['-c:a', 'aac', '-b:a', '192k'];
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-i', inputPath,
                '-filter_complex', filters.join(';'),
                '-map', aOutLabel,
                '-vn',
                ...codecArgs,
                tmpOut,
            ], { signal: controller.signal, duration: keptDuration, jobId, phase: `正在导出 ${safeMode.toUpperCase()} 音频…`, onProgress });

            fs.renameSync(tmpOut, finalOut);
            tmpOut = '';
            const stat = fs.statSync(finalOut);
            onProgress?.({ jobId, stage: 'done', percent: 100, filepath: finalOut, filesize: stat.size, message: '导出完成' });
            return { filepath: finalOut, filesize: stat.size, duration: keptDuration, format: safeMode };
        }

        // 计算目标分辨率与帧率
        const srcW = roundEven(meta.width || 1280, 16);
        const srcH = roundEven(meta.height || 720, 16);
        const srcFps = clamp(meta.fps || 30, 10, 60);
        let outW = srcW;
        let outH = srcH;
        let outFps = srcFps;

        if (safeMode === 'gif') {
            const targetW = roundEven(clamp(gifWidth, 240, 1280), 16);
            if (srcW > targetW) {
                outW = targetW;
                outH = roundEven((srcH * targetW) / srcW, 16);
            }
            outFps = clamp(gifFps, 8, 24);
        } else if (safeMode === 'mp4_compact') {
            const capW = roundEven(clamp(compactMaxWidth, 480, 1920), 16);
            if (srcW > capW) {
                outW = capW;
                outH = roundEven((srcH * capW) / srcW, 16);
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

        // 准备所见即所得标注 PNG 图层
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

        const totalOutDuration = keptDuration + titleDur;
        const includeAudio = safeMode !== 'gif' && meta.hasAudio;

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

        const fg = [];
        // Step 1: 裁剪与拼接主画面（统一尺寸、帧率、SAR=1）
        const segVideoLabels = [];
        const segAudioLabels = [];
        keepSegments.forEach((seg, idx) => {
            fg.push(
                `[0:v]trim=start=${fmtSec(seg.start)}:end=${fmtSec(seg.end)},setpts=PTS-STARTPTS,` +
                `fps=${outFps},scale=${outW}:${outH}:flags=lanczos,setsar=1,format=rgba[vs${idx}]`
            );
            segVideoLabels.push(`[vs${idx}]`);
            if (includeAudio) {
                fg.push(`[0:a]atrim=start=${fmtSec(seg.start)}:end=${fmtSec(seg.end)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo[as${idx}]`);
                segAudioLabels.push(`[as${idx}]`);
            }
        });

        let curV = segVideoLabels[0];
        let curA = includeAudio ? segAudioLabels[0] : '';
        if (keepSegments.length > 1) {
            if (includeAudio) {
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

        // Step 2: 隐私模糊 / 马赛克打码（必须在缩放和标注之前作用在原像素上，确保打码跟随画面且彻底不可逆）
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

        // Step 3: 后期局部动态平滑缩放（Zoom Effects）
        const zoomFilter = buildZoompanFilter(mappedZooms, outW, outH, outFps);
        if (zoomFilter) {
            fg.push(`${curV}${zoomFilter},format=rgba[vzoom]`);
            curV = '[vzoom]';
        }

        // Step 4: 所见即所得标注 PNG 图层叠加（叠加在缩放后画面上，字迹锐利清晰）
        validLayers.forEach((layer, idx) => {
            const inIdx = layerInputIndices[idx];
            const enable = buildEnableExpr(layer.intervals);
            const scaledAnn = `[ann_s_${idx}]`;
            const outLbl = `[vann_${idx}]`;
            fg.push(`[${inIdx}:v]scale=${outW}:${outH}:flags=lanczos,format=rgba${scaledAnn}`);
            fg.push(`${curV}${scaledAnn}overlay=0:0:enable='${enable}'${outLbl}`);
            curV = outLbl;
        });

        // Step 5: 拼接片头或片尾标题页（带 0.35s 平滑淡入淡出）
        if (hasTitle && titleInputIdx >= 0) {
            const fadeOutStart = fmtSec(Math.max(0.2, titleDur - 0.35));
            fg.push(
                `[${titleInputIdx}:v]scale=${outW}:${outH}:flags=lanczos,setsar=1,fps=${outFps},format=rgba,` +
                `fade=t=in:st=0:d=0.35,fade=t=out:st=${fadeOutStart}:d=0.35[vtitle]`
            );
            if (includeAudio && silentAudioIdx >= 0) {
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
        if (useGpu && safeMode === 'mp4') {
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
        return { filepath: finalOut, filesize: stat.size, duration: totalOutDuration, width: outW, height: outH, format: safeMode };
    } finally {
        activeEditorJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) { try { fs.unlinkSync(tmpOut); } catch { } }
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { }
    }
}

module.exports = {
    probeEditorVideo,
    exportEditedVideo,
    cancelEditorJob,
    computeKeepSegments,
    mapIntervalToKeptTimeline,
    buildZoompanFilter,
    decodePngDataUrl,
};
