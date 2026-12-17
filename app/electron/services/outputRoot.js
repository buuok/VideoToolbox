'use strict';
// Default output folder: next to the software, never the C: Downloads folder.
// Development builds live in .../out/<timestamp>/, so walk up to the folder that holds
// the installed VideoKit.exe (e.g. <AppDir>) to keep one stable location.
const fs = require('fs');
const os = require('os');
const path = require('path');
const FOLDER = 'VideoKit-输出';
function softwareRoot(execPath = process.execPath) {
    const start = path.dirname(execPath);
    let dir = path.dirname(start);
    for (let i = 0; i < 8; i++) {
        if (fs.existsSync(path.join(dir, 'VideoKit.exe')) && fs.existsSync(path.join(dir, 'resources'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return start;
}
function defaultOutputRoot() {
    if (process.env.VIDEOKIT_OUTPUT_ROOT) {
        fs.mkdirSync(process.env.VIDEOKIT_OUTPUT_ROOT, { recursive: true });
        return process.env.VIDEOKIT_OUTPUT_ROOT;
    }
    try {
        if (require('./edition').getEdition().isDownloader) {
            let baseDownloads = '';
            try {
                const { app } = require('electron');
                if (app && typeof app.getPath === 'function') baseDownloads = app.getPath('downloads') || '';
            } catch { }
            const dlRoot = path.join(baseDownloads || path.join(os.homedir(), 'Downloads'), '视频工具箱');
            try {
                fs.mkdirSync(dlRoot, { recursive: true });
                return dlRoot;
            } catch {
                const fallback = path.join(path.dirname(process.execPath), 'Downloads');
                fs.mkdirSync(fallback, { recursive: true });
                return fallback;
            }
        }
    } catch { }
    const root = path.join(softwareRoot(), FOLDER);
    fs.mkdirSync(root, { recursive: true });
    return root;
}
module.exports = { softwareRoot, defaultOutputRoot, FOLDER };
