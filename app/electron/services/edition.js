'use strict';
const fs = require('fs');
const path = require('path');

let _cached = null;

function readEditionFile() {
    const candidates = [];
    if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
        candidates.push(path.join(process.resourcesPath, 'downloader-edition.json'));
    }
    try {
        candidates.push(path.join(path.dirname(process.execPath), 'resources', 'downloader-edition.json'));
    } catch { }
    for (const file of candidates) {
        try {
            if (fs.existsSync(file)) {
                return JSON.parse(fs.readFileSync(file, 'utf8'));
            }
        } catch { }
    }
    return null;
}

function getEdition({ refresh = false } = {}) {
    if (_cached && !refresh) return _cached;
    const fromFile = readEditionFile();
    const envMode = String(process.env.VIDEOKIT_EDITION || '').trim().toLowerCase();
    const mode = envMode || String(fromFile?.mode || 'downloader').trim().toLowerCase();
    const isDownloader = mode === 'downloader';
    _cached = {
        mode: isDownloader ? 'downloader' : 'full',
        isDownloader,
        appName: isDownloader ? String(fromFile?.appName || '视频工具箱') : 'VideoKit',
        version: String(fromFile?.version || ''),
        githubRepo: String(fromFile?.githubRepo || 'buuok/VideoToolbox'),
    };
    return _cached;
}

module.exports = { getEdition };
