'use strict';
/**
 * 视频工具箱 · FFmpeg/FFprobe 路径定位与命令执行封装
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { toPath } = require('./mediaPaths');
const { formatMediaError, formatProcessStartError } = require('./media-error');

const DEFAULT_TIMEOUT = 600000;
const MAX_PROCESS_LOG_CHARS = 4 * 1024 * 1024;

function appendProcessLog(previous, chunk) {
    const next = previous + String(chunk || '');
    return next.length > MAX_PROCESS_LOG_CHARS ? next.slice(-MAX_PROCESS_LOG_CHARS) : next;
}

function resolveCommand(cmd) {
    if (cmd !== 'ffmpeg' && cmd !== 'ffprobe') return cmd;
    const envKey = cmd === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
    const configured = process.env[envKey];
    if (configured) {
        const candidate = toPath(configured.trim().replace(/^"(.*)"$/, '$1'));
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch { }
        delete process.env[envKey];
    }
    const exeName = process.platform === 'win32' ? `${cmd}.exe` : cmd;
    const roots = [
        path.join(__dirname, '..', '..', 'vendor'),
        typeof process.resourcesPath === 'string' ? path.join(process.resourcesPath, 'vendor') : '',
    ].filter(Boolean);
    const relativeDirs = process.platform === 'win32'
        ? [path.join('ffmpeg', 'bin'), path.join('windows', 'ffmpeg', 'bin'), 'ffmpeg']
        : ['ffmpeg'];
    for (const root of roots) {
        for (const relativeDir of relativeDirs) {
            const candidate = path.join(root, relativeDir, exeName);
            if (fs.existsSync(candidate)) {
                process.env[envKey] = candidate;
                return candidate;
            }
        }
    }
    return cmd;
}

function runCommand(cmd, args, options = {}) {
    if (cmd === 'ffmpeg' || cmd === 'ffprobe') {
        return require('./binaryWarmup').ready().then(() => runCommandNow(cmd, args, options));
    }
    return runCommandNow(cmd, args, options);
}

function runCommandNow(cmd, args, options = {}) {
    const timeout = options.timeout || DEFAULT_TIMEOUT;
    const resolvedCmd = resolveCommand(cmd);
    const reportProgress = cmd === 'ffmpeg' && typeof options.onProgress === 'function'
        ? require('./ffmpegProgress')(options.onProgress) : null;
    return new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const proc = spawn(resolvedCmd, reportProgress ? ['-progress', 'pipe:1', '-nostats', ...args] : args, {
            windowsHide: true,
            timeout,
            env: { ...process.env, ...options.env },
            cwd: options.cwd,
        });
        let cancelled = false;
        const abort = () => {
            cancelled = true;
            try { proc.kill('SIGTERM'); } catch { }
        };
        if (options.signal) {
            if (options.signal.aborted) abort();
            else options.signal.addEventListener('abort', abort, { once: true });
        }
        proc.stdout.on('data', d => { stdout = appendProcessLog(stdout, d); if (reportProgress) reportProgress(d); });
        proc.stderr.on('data', d => { stderr = appendProcessLog(stderr, d); });
        proc.on('close', code => {
            if (options.signal) options.signal.removeEventListener('abort', abort);
            if (cancelled || options.signal?.aborted) return reject(new Error('任务已停止'));
            if (code === 0 || options.allowNonZero) return resolve({ stdout, stderr, code });
            reject(new Error(formatMediaError(stderr, {
                action: cmd === 'ffprobe' ? '读取媒体信息' : '媒体处理',
                code,
            })));
        });
        proc.on('error', (err) => reject(new Error(formatProcessStartError(cmd, resolvedCmd, err))));
    });
}

module.exports = {
    resolveCommand,
    runCommand,
    formatMediaError,
    formatProcessStartError,
};
