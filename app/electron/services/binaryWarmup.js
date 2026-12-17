'use strict';
// 2026-11-05/06 实测：ffmpeg.exe / ffprobe.exe 各约 157MB、NVENC 兼容版 97MB。每天杀毒库更新后
// 第一次启动它们时，Windows 要先扫描整个文件；Node 的 spawn 在 CreateProcess 里等扫描结束，
// 而启动时主进程的 GPU 探测、读媒体时长会在主线程里各卡 4–8 秒，整个窗口“未响应”。
// 这里在后台线程先把它们各运行一次（-version），扫描在后台线程里等；主线程要用时先等它完成。
const fs = require('fs');
const path = require('path');

let warmPromise = null;

function candidates() {
    const list = [process.env.FFMPEG_PATH, process.env.FFPROBE_PATH];
    if (typeof process.resourcesPath === 'string') list.push(path.join(process.resourcesPath, 'vendor', 'ffmpeg-nvenc', 'ffmpeg.exe'));
    return [...new Set(list.filter(file => {
        try { return file && fs.statSync(file).isFile(); } catch (_) { return false; }
    }).map(file => path.resolve(file)))];
}

/** 启动后台预热（只做一次）。log 用于写 app.log。 */
function start(log = () => {}) {
    if (warmPromise) return warmPromise;
    const files = candidates();
    if (!files.length) return (warmPromise = Promise.resolve([]));
    const started = Date.now();
    warmPromise = new Promise(resolve => {
        let worker;
        try {
            const { Worker } = require('worker_threads');
            worker = new Worker(`
                const { workerData, parentPort } = require('worker_threads');
                const { spawnSync } = require('child_process');
                for (const file of workerData) {
                    const t = Date.now();
                    let ok = false;
                    try { ok = spawnSync(file, ['-hide_banner', '-version'], { windowsHide: true, stdio: 'ignore', timeout: 120000 }).status === 0; } catch (_) {}
                    parentPort.postMessage({ file, ok, ms: Date.now() - t });
                }
            `, { eval: true, workerData: files });
        } catch (error) {
            log(`[Warmup] 后台线程启动失败，跳过：${error.message}`);
            resolve([]);
            return;
        }
        const results = [];
        worker.on('message', item => {
            results.push(item);
            log(`[Warmup] ${path.basename(path.dirname(item.file))}\\${path.basename(item.file)} 首次运行 ${(item.ms / 1000).toFixed(1)} 秒${item.ok ? '' : '（未成功）'}`);
        });
        let done = false;
        const finish = () => { if (done) return; done = true; log(`[Warmup] 媒体组件预热完成，共 ${((Date.now() - started) / 1000).toFixed(1)} 秒`); resolve(results); };
        worker.on('error', error => { log(`[Warmup] 预热出错：${error.message}`); finish(); });
        worker.on('exit', finish);
        worker.unref();
    });
    return warmPromise;
}

/** 等预热结束再在主线程启动 ffmpeg/ffprobe；最多等 maxMs，预热没开始则立即返回。 */
function ready(maxMs = 90000) {
    if (!warmPromise) return Promise.resolve();
    return Promise.race([warmPromise, new Promise(resolve => { const t = setTimeout(resolve, maxMs); if (t.unref) t.unref(); })]);
}

module.exports = { start, ready };
