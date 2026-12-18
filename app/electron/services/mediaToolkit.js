'use strict';
/**
 * 「小丸工具箱」高频实用工具集（纯内置 FFmpeg，零外部依赖）：
 * 1) remuxToMp4       : MKV/WEBM/FLV/TS 无损秒转 MP4（视频流 copy，不兼容音轨自动转 AAC）
 * 2) extractOrMuteAudio: 一键提取音频（MP3/M4A/WAV，AAC 同格式无损直抽）或去除原声（静音纯画面）
 * 3) burnSubtitles    : 将 SRT/ASS 字幕烧录为硬字幕（采用临时 ASCII 目录 + cwd，彻底避开 Windows 中文/括号路径转义坑）
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const ffmpegService = require('./ffmpeg');
const { probeVideo } = require('./videoCompressor');

const activeToolJobs = new Map();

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

function runFfmpeg(args, { cwd, signal, duration = 0, jobId = '', phase = '处理中', onProgress } = {}) {
    if (signal?.aborted) return Promise.reject(new Error('已停止处理'));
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
                    const pct = Math.min(99, Math.round((Number(m[1]) / 1e6 / duration) * 1000) / 10);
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
            if (signal?.aborted) return reject(new Error('已停止处理'));
            if (code === 0) resolve({ stderr });
            else reject(new Error(require('./media-error').formatMediaError(stderr, `FFmpeg 处理失败 (code ${code})`)));
        });
    });
}

function safeOutputFile(inputPath, outputDir, suffix, ext) {
    const mp = require('./mediaPaths');
    const safeIn = mp.assertSafeLocalPath(inputPath, '源文件');
    const dir = outputDir && outputDir.trim() ? mp.assertSafeLocalPath(outputDir, '输出目录') : path.dirname(safeIn);
    fs.mkdirSync(dir, { recursive: true });
    const base = path.parse(safeIn).name;
    const safeSuffix = String(suffix || 'out').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'out';
    const safeExt = String(ext || 'mp4').replace(/[^a-zA-Z0-9]+/g, '').slice(0, 8) || 'mp4';
    let candidate = path.join(dir, `${base}_${safeSuffix}.${safeExt}`);
    let idx = 2;
    while (fs.existsSync(candidate)) {
        candidate = path.join(dir, `${base}_${safeSuffix}_${idx}.${safeExt}`);
        idx++;
    }
    return candidate;
}

function cancelToolJob(jobId) {
    const ctrl = activeToolJobs.get(jobId);
    if (!ctrl) return { stopped: false };
    ctrl.abort();
    return { stopped: true };
}

/** 1) 无损秒转 MP4（重封装） */
async function remuxToMp4(inputPath, options = {}) {
    const { outputDir = '', jobId = crypto.randomUUID(), onProgress = null } = options;
    inputPath = require('./mediaPaths').assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(inputPath)) throw new Error('找不到源视频文件');
    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    let tmpOut = '';
    try {
        onProgress?.({ jobId, stage: 'processing', percent: 5, message: '正在分析音视频轨道…' });
        const meta = await probeVideo(inputPath);
        const finalOut = safeOutputFile(inputPath, outputDir, 'remux', 'mp4');
        tmpOut = `${finalOut}.vkd_tmp.mp4`;

        // MP4 原生兼容的视频编码直接 copy，不兼容的兜底转 H.264
        const mp4SafeVideo = ['h264', 'hevc', 'av1', 'vp9', 'mpeg4', 'mpeg2video'].includes(meta.videoCodec.toLowerCase());
        const vArgs = mp4SafeVideo
            ? ['-c:v', 'copy']
            : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p'];
        // MP4 原生兼容音频直接 copy，其余转高兼容 AAC
        const mp4SafeAudio = ['aac', 'mp3'].includes(meta.audioCodec.toLowerCase());
        const aArgs = !meta.hasAudio
            ? ['-an']
            : (mp4SafeAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k']);

        const tagArgs = meta.videoCodec.toLowerCase() === 'hevc' ? ['-tag:v', 'hvc1'] : [];
        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-progress', 'pipe:1', '-nostats',
            '-i', inputPath,
            '-map', '0:v:0',
            ...(meta.hasAudio ? ['-map', '0:a:0?'] : []),
            ...vArgs, ...tagArgs, ...aArgs,
            '-movflags', '+faststart',
            tmpOut,
        ], { signal: controller.signal, duration: meta.duration, jobId, phase: mp4SafeVideo ? '正在无损重封装 MP4…' : '正在转码封装 MP4…', onProgress });

        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        const outSize = fs.statSync(finalOut).size;
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '无损封装完成' });
        return {
            output_path: finalOut,
            output_size: outSize,
            lossless_video: mp4SafeVideo,
            lossless_audio: !meta.hasAudio || mp4SafeAudio,
            message: mp4SafeVideo ? '已无损秒转 MP4' : '已完成兼容 MP4 封装',
        };
    } finally {
        activeToolJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
    }
}

/** 2) 提取音频 / 去除原声 */
async function extractOrMuteAudio(inputPath, options = {}) {
    const {
        action = 'extract', // 'extract' | 'mute'
        audioFormat = 'mp3', // 'mp3' | 'm4a' | 'wav'
        bitrate = '192k',
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    inputPath = require('./mediaPaths').assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(inputPath)) throw new Error('找不到源视频文件');
    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    let tmpOut = '';
    try {
        const meta = await probeVideo(inputPath);
        if (action === 'mute') {
            const finalOut = safeOutputFile(inputPath, outputDir, 'muted', 'mp4');
            tmpOut = `${finalOut}.vkd_tmp.mp4`;
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-i', inputPath,
                '-c:v', 'copy', '-an', '-movflags', '+faststart',
                tmpOut,
            ], { signal: controller.signal, duration: meta.duration, jobId, phase: '正在无损去除原声…', onProgress });
            fs.renameSync(tmpOut, finalOut);
            tmpOut = '';
            onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '已生成静音视频' });
            return { output_path: finalOut, output_size: fs.statSync(finalOut).size, message: '已无损去除原声' };
        }

        if (action === 'normalize') {
            if (!meta.hasAudio) throw new Error('该视频本身没有音轨，无法增强音量');
            const finalOut = safeOutputFile(inputPath, outputDir, 'loud', 'mp4');
            tmpOut = `${finalOut}.vkd_tmp.mp4`;
            const mp4SafeVideo = ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'].includes(meta.videoCodec.toLowerCase());
            const vArgs = mp4SafeVideo
                ? ['-c:v', 'copy']
                : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p'];
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-i', inputPath,
                ...vArgs,
                '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
                '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
                '-movflags', '+faststart',
                tmpOut,
            ], { signal: controller.signal, duration: meta.duration, jobId, phase: '正在进行广播级音量响度增强（画面无损）…', onProgress });
            fs.renameSync(tmpOut, finalOut);
            tmpOut = '';
            onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '音量响度增强完成' });
            return { output_path: finalOut, output_size: fs.statSync(finalOut).size, message: '已完成音量响度增强（-14 LUFS）' };
        }

        if (!meta.hasAudio) throw new Error('该视频本身没有音轨，无法提取音频');
        const fmt = ['mp3', 'm4a', 'wav'].includes(audioFormat) ? audioFormat : 'mp3';
        const finalOut = safeOutputFile(inputPath, outputDir, 'audio', fmt);
        tmpOut = `${finalOut}.vkd_tmp.${fmt}`;
        const safeBitrate = /^(320k|256k|192k|128k)$/i.test(bitrate) ? bitrate : '192k';

        let codecArgs;
        if (fmt === 'm4a' && meta.audioCodec.toLowerCase() === 'aac') {
            codecArgs = ['-vn', '-c:a', 'copy'];
        } else if (fmt === 'm4a') {
            codecArgs = ['-vn', '-c:a', 'aac', '-b:a', safeBitrate];
        } else if (fmt === 'wav') {
            codecArgs = ['-vn', '-c:a', 'pcm_s16le'];
        } else {
            codecArgs = ['-vn', '-c:a', 'libmp3lame', '-b:a', safeBitrate];
        }

        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-progress', 'pipe:1', '-nostats',
            '-i', inputPath,
            ...codecArgs,
            tmpOut,
        ], { signal: controller.signal, duration: meta.duration, jobId, phase: `正在提取 ${fmt.toUpperCase()} 音频…`, onProgress });

        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '音频提取完成' });
        return { output_path: finalOut, output_size: fs.statSync(finalOut).size, message: `已提取 ${fmt.toUpperCase()} 音频` };
    } finally {
        activeToolJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
    }
}

/** 3) 硬字幕烧录（SRT/ASS 压进画面，支持中文路径、特殊符号文件名及 3 套影视级样式预设） */
async function burnSubtitles(videoPath, subtitlePath, options = {}) {
    const {
        fontSize = 22,
        marginV = 28,
        style = 'white', // 'white'（影视白字黑边）| 'yellow'（电影黄字）| 'box'（半透黑底条）
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    const mp = require('./mediaPaths');
    videoPath = mp.assertSafeLocalPath(videoPath, '源视频');
    subtitlePath = mp.assertSafeLocalPath(subtitlePath, '字幕文件');
    if (!fs.existsSync(videoPath)) throw new Error('找不到源视频文件');
    if (!fs.existsSync(subtitlePath)) throw new Error('找不到字幕文件（.srt / .ass / .vtt）');

    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-sub-'));
    let tmpOut = '';
    try {
        const meta = await probeVideo(videoPath);
        const subExt = (path.extname(subtitlePath) || '.srt').toLowerCase();
        const safeSubName = `sub${['.srt', '.ass', '.ssa', '.vtt'].includes(subExt) ? subExt : '.srt'}`;
        fs.copyFileSync(subtitlePath, path.join(tmpDir, safeSubName));

        const sz = Math.max(12, Math.min(64, Number(fontSize) || 22));
        const mv = Math.max(8, Math.min(180, Number(marginV) || 28));
        const isAss = subExt === '.ass' || subExt === '.ssa';
        let forceStyle = `FontName=Microsoft YaHei,FontSize=${sz},PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=2,Shadow=1,MarginV=${mv}`;
        if (style === 'yellow') {
            forceStyle = `FontName=Microsoft YaHei,FontSize=${sz},PrimaryColour=&H0033E5FF,OutlineColour=&H00000000,Outline=2,Shadow=1,MarginV=${mv}`;
        } else if (style === 'box') {
            forceStyle = `FontName=Microsoft YaHei,FontSize=${sz},PrimaryColour=&H00FFFFFF,BackColour=&H88000000,BorderStyle=3,Outline=4,Shadow=0,MarginV=${mv}`;
        }
        const vf = isAss
            ? `ass=${safeSubName}`
            : `subtitles=${safeSubName}:force_style='${forceStyle}'`;

        const finalOut = safeOutputFile(videoPath, outputDir, 'subtitled', 'mp4');
        tmpOut = `${finalOut}.vkd_tmp.mp4`;
        const aArgs = !meta.hasAudio
            ? ['-an']
            : (['aac', 'mp3'].includes(meta.audioCodec.toLowerCase()) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']);

        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-progress', 'pipe:1', '-nostats',
            '-i', path.resolve(videoPath),
            '-vf', vf,
            '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p',
            ...aArgs,
            '-movflags', '+faststart',
            path.resolve(tmpOut),
        ], { cwd: tmpDir, signal: controller.signal, duration: meta.duration, jobId, phase: '正在烧录硬字幕…', onProgress });

        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '硬字幕烧录完成' });
        return { output_path: finalOut, output_size: fs.statSync(finalOut).size, message: '硬字幕烧录完成' };
    } finally {
        activeToolJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
}

/** 4) 本地视频区间裁剪（支持 1 秒无损秒切或精准帧切） */
async function trimVideo(inputPath, options = {}) {
    const {
        startSec = 0,
        endSec = 0,
        precise = false,
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    inputPath = require('./mediaPaths').assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(inputPath)) throw new Error('找不到源视频文件');
    const s = Math.max(0, Number(startSec) || 0);
    const e = Math.max(0, Number(endSec) || 0);
    if (e <= s + 0.1) throw new Error('结束时间必须大于开始时间');

    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    let tmpOut = '';
    try {
        const meta = await probeVideo(inputPath);
        const clipEnd = meta.duration > 0 ? Math.min(e, meta.duration) : e;
        const clipDur = Math.max(0.2, clipEnd - s);
        const finalOut = safeOutputFile(inputPath, outputDir, 'clip', 'mp4');
        tmpOut = `${finalOut}.vkd_tmp.mp4`;

        if (!precise) {
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-ss', s.toFixed(3),
                '-to', clipEnd.toFixed(3),
                '-i', inputPath,
                '-c', 'copy',
                '-avoid_negative_ts', 'make_zero',
                '-movflags', '+faststart',
                tmpOut,
            ], { signal: controller.signal, duration: clipDur, jobId, phase: '正在 1 秒无损切出片段…', onProgress });
        } else {
            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                '-ss', s.toFixed(3),
                '-to', clipEnd.toFixed(3),
                '-i', inputPath,
                '-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-pix_fmt', 'yuv420p',
                ...(meta.hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
                '-movflags', '+faststart',
                tmpOut,
            ], { signal: controller.signal, duration: clipDur, jobId, phase: '正在精准帧切导出片段…', onProgress });
        }

        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '视频裁剪完成' });
        return {
            output_path: finalOut,
            output_size: fs.statSync(finalOut).size,
            duration: Math.round(clipDur * 10) / 10,
            message: precise ? '已完成精准帧切' : '已无损秒切视频片段',
        };
    } finally {
        activeToolJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
    }
}

/** 5) 无损合并多个视频（同规格 1 秒无损拼接；异构规格自动智能统一转码无缝拼合） */
async function concatVideos(filePaths, options = {}) {
    const {
        forceReencode = false,
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    const mp = require('./mediaPaths');
    const files = (Array.isArray(filePaths) ? filePaths : [])
        .filter(p => typeof p === 'string' && p.trim() && !mp.isUncOrDevicePath(p))
        .map(p => path.resolve(p))
        .filter(p => fs.existsSync(p));
    if (files.length < 2) throw new Error('请至少选择 2 个存在的视频文件进行合并');

    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vkd-concat-'));
    let tmpOut = '';
    try {
        onProgress?.({ jobId, stage: 'processing', percent: 3, message: `正在分析 ${files.length} 个视频规格…` });
        const metas = [];
        for (const fp of files) {
            metas.push(await probeVideo(fp));
        }
        const totalDuration = metas.reduce((sum, m) => sum + (Number(m.duration) || 0), 0);
        const first = metas[0];
        const mp4SafeVideo = ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'].includes(first.videoCodec.toLowerCase());
        const sameSpec = mp4SafeVideo && metas.every(m =>
            m.videoCodec === first.videoCodec
            && m.width === first.width
            && m.height === first.height
            && m.hasAudio === first.hasAudio
            && (!first.hasAudio || m.audioCodec === first.audioCodec)
        );

        const finalOut = safeOutputFile(files[0], outputDir, 'merged', 'mp4');
        tmpOut = `${finalOut}.vkd_tmp.mp4`;

        let usedLossless = false;
        if (sameSpec && !forceReencode) {
            const listTxt = path.join(tmpDir, 'concat_list.txt');
            const listContent = files
                .map(f => {
                    const resolved = path.resolve(f);
                    if (/[\r\n\0]/.test(resolved)) throw new Error('文件路径包含非法换行字符，已中止合并');
                    return `file '${resolved.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
                })
                .join('\n');
            fs.writeFileSync(listTxt, listContent, 'utf8');
            try {
                await runFfmpeg([
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-progress', 'pipe:1', '-nostats',
                    '-f', 'concat', '-safe', '0',
                    '-i', listTxt,
                    '-c', 'copy',
                    '-movflags', '+faststart',
                    tmpOut,
                ], { signal: controller.signal, duration: totalDuration, jobId, phase: `正在 1 秒无损合并 ${files.length} 个同规格视频…`, onProgress });
                usedLossless = true;
            } catch (err) {
                if (controller.signal.aborted) throw err;
                if (fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
            }
        }

        if (!usedLossless) {
            // 异构视频（不同分辨率/帧率/有无音轨）自动按首片画布尺寸居中补黑边统一转码无缝拼合
            const targetW = Math.max(2, Math.floor((first.width || 1280) / 2) * 2);
            const targetH = Math.max(2, Math.floor((first.height || 720) / 2) * 2);
            const anyAudio = metas.some(m => m.hasAudio);
            const inputArgs = [];
            const filterParts = [];
            const concatInputs = [];

            for (let i = 0; i < files.length; i++) {
                inputArgs.push('-i', files[i]);
                filterParts.push(
                    `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=30,format=yuv420p[v${i}]`
                );
                if (anyAudio) {
                    if (metas[i].hasAudio) {
                        filterParts.push(`[${i}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a${i}]`);
                    } else {
                        const dur = Math.max(0.1, Number(metas[i].duration) || 1);
                        filterParts.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=duration=${dur.toFixed(3)},asetpts=N/SR/TB[a${i}]`);
                    }
                    concatInputs.push(`[v${i}][a${i}]`);
                } else {
                    concatInputs.push(`[v${i}]`);
                }
            }
            const concatFilter = `${concatInputs.join('')}concat=n=${files.length}:v=1:a=${anyAudio ? 1 : 0}[vout]${anyAudio ? '[aout]' : ''}`;
            filterParts.push(concatFilter);

            await runFfmpeg([
                '-hide_banner', '-loglevel', 'error', '-y',
                '-progress', 'pipe:1', '-nostats',
                ...inputArgs,
                '-filter_complex', filterParts.join(';'),
                '-map', '[vout]',
                ...(anyAudio ? ['-map', '[aout]', '-c:a', 'aac', '-b:a', '192k'] : ['-an']),
                '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart',
                tmpOut,
            ], { signal: controller.signal, duration: totalDuration, jobId, phase: `规格不同，正在智能统一转码合并 ${files.length} 个视频…`, onProgress });
        }

        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '视频合并完成' });
        return {
            output_path: finalOut,
            output_size: fs.statSync(finalOut).size,
            lossless: usedLossless,
            count: files.length,
            duration: Math.round(totalDuration * 10) / 10,
            message: usedLossless ? `已无损秒合 ${files.length} 个视频` : `已智能转码合并 ${files.length} 个视频`,
        };
    } finally {
        activeToolJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { }
    }
}

/** 6) 截取指定时间点的无损原分辨率高清剧照（PNG） */
async function captureFrame(inputPath, options = {}) {
    const {
        timeSec = 0,
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    inputPath = require('./mediaPaths').assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(inputPath)) throw new Error('找不到源视频文件');
    const t = Math.max(0, Number(timeSec) || 0);
    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    let tmpOut = '';
    try {
        const mins = String(Math.floor(t / 60)).padStart(2, '0');
        const secs = String(Math.floor(t % 60)).padStart(2, '0');
        const finalOut = safeOutputFile(inputPath, outputDir, `frame_${mins}m${secs}s`, 'png');
        tmpOut = `${finalOut}.vkd_tmp.png`;
        onProgress?.({ jobId, stage: 'processing', percent: 35, message: '正在导出原画质高清剧照…' });
        await runFfmpeg([
            '-hide_banner', '-loglevel', 'error', '-y',
            '-ss', t.toFixed(3),
            '-i', inputPath,
            '-frames:v', '1',
            '-update', '1',
            tmpOut,
        ], { signal: controller.signal, jobId, phase: '正在导出高清剧照…', onProgress });
        fs.renameSync(tmpOut, finalOut);
        tmpOut = '';
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: finalOut, message: '高清剧照已保存' });
        return {
            output_path: finalOut,
            output_size: fs.statSync(finalOut).size,
            message: '已保存原分辨率高清剧照 PNG',
        };
    } finally {
        activeToolJobs.delete(jobId);
        if (tmpOut && fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch { }
    }
}

/** 7) 长视频多段打点批量切片（一口气按顺序无损或精准导出多段片段） */
async function trimBatch(inputPath, segments, options = {}) {
    const {
        precise = false,
        outputDir = '',
        jobId = crypto.randomUUID(),
        onProgress = null,
    } = options;
    inputPath = require('./mediaPaths').assertSafeLocalPath(inputPath, '源视频');
    if (!fs.existsSync(inputPath)) throw new Error('找不到源视频文件');
    const cleanSegs = (Array.isArray(segments) ? segments : [])
        .map(seg => ({
            startSec: Math.max(0, Number(seg?.startSec ?? seg?.start_sec) || 0),
            endSec: Math.max(0, Number(seg?.endSec ?? seg?.end_sec) || 0),
        }))
        .filter(seg => seg.endSec > seg.startSec + 0.1);
    if (!cleanSegs.length) throw new Error('切片清单里没有有效的起止时间区间');

    const controller = new AbortController();
    activeToolJobs.set(jobId, controller);
    let currentTmp = '';
    try {
        const meta = await probeVideo(inputPath);
        const outputs = [];
        let totalSize = 0;
        const totalN = cleanSegs.length;

        for (let i = 0; i < totalN; i++) {
            if (controller.signal.aborted) throw new Error('已停止处理');
            const seg = cleanSegs[i];
            const clipEnd = meta.duration > 0 ? Math.min(seg.endSec, meta.duration) : seg.endSec;
            const clipDur = Math.max(0.2, clipEnd - seg.startSec);
            const tag = `clip${String(i + 1).padStart(2, '0')}`;
            const finalOut = safeOutputFile(inputPath, outputDir, tag, 'mp4');
            currentTmp = `${finalOut}.vkd_tmp.mp4`;
            const phase = `正在导出第 ${i + 1}/${totalN} 段片段…`;
            const basePct = Math.round((i / totalN) * 100);
            const segSpan = 100 / totalN;

            const args = !precise
                ? [
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-progress', 'pipe:1', '-nostats',
                    '-ss', seg.startSec.toFixed(3),
                    '-to', clipEnd.toFixed(3),
                    '-i', inputPath,
                    '-c', 'copy',
                    '-avoid_negative_ts', 'make_zero',
                    '-movflags', '+faststart',
                    currentTmp,
                ]
                : [
                    '-hide_banner', '-loglevel', 'error', '-y',
                    '-progress', 'pipe:1', '-nostats',
                    '-ss', seg.startSec.toFixed(3),
                    '-to', clipEnd.toFixed(3),
                    '-i', inputPath,
                    '-c:v', 'libx264', '-preset', 'fast', '-crf', '19', '-pix_fmt', 'yuv420p',
                    ...(meta.hasAudio ? ['-c:a', 'aac', '-b:a', '192k'] : ['-an']),
                    '-movflags', '+faststart',
                    currentTmp,
                ];

            await runFfmpeg(args, {
                signal: controller.signal,
                duration: clipDur,
                jobId,
                phase,
                onProgress: p => {
                    const overall = Math.min(99, Math.round(basePct + ((p.percent || 0) / 100) * segSpan));
                    onProgress?.({ ...p, percent: overall, message: phase });
                },
            });

            fs.renameSync(currentTmp, finalOut);
            currentTmp = '';
            const sz = fs.statSync(finalOut).size;
            totalSize += sz;
            outputs.push(finalOut);
        }

        const firstOut = outputs[0] || '';
        onProgress?.({ jobId, stage: 'done', percent: 100, outputPath: firstOut, message: `已批量导出 ${outputs.length} 段片段` });
        return {
            output_path: firstOut,
            outputs,
            count: outputs.length,
            output_size: totalSize,
            message: precise ? `已精准批量导出 ${outputs.length} 段视频片段` : `已无损批量秒切 ${outputs.length} 段视频片段`,
        };
    } finally {
        activeToolJobs.delete(jobId);
        if (currentTmp && fs.existsSync(currentTmp)) try { fs.unlinkSync(currentTmp); } catch { }
    }
}

module.exports = {
    remuxToMp4,
    extractOrMuteAudio,
    burnSubtitles,
    trimVideo,
    trimBatch,
    concatVideos,
    captureFrame,
    cancelToolJob,
};
