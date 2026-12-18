'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { toPath } = require('./mediaPaths');
const configPath = userData => path.join(userData, 'media-cache-config.json');
function load(userData) {
    try {
        const saved = JSON.parse(fs.readFileSync(configPath(userData), 'utf8'));
        if (saved.cacheRoot && path.isAbsolute(saved.cacheRoot)) return saved.cacheRoot;
    } catch (_) {}
    return path.join(userData, 'tmp');
}
function save(userData, selected) {
    let root = path.join(userData, 'tmp');
    if (selected) {
        const directory = toPath(String(selected).trim().replace(/^"(.*)"$/, '$1'));
        if (!path.isAbsolute(directory)) throw new Error('请选择或输入完整的绝对路径');
        root = directory === load(userData) || path.basename(directory).toLowerCase() === 'videokit-cache' ? directory : path.join(directory, 'VideoKit-cache');
    }
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.write-test-${crypto.randomUUID()}`);
    try { fs.writeFileSync(probe, '', { flag: 'wx' }); } finally { if (fs.existsSync(probe)) fs.unlinkSync(probe); }
    fs.mkdirSync(userData, { recursive: true });
    const temp = configPath(userData) + '.' + crypto.randomUUID() + '.tmp';
    try { fs.writeFileSync(temp, JSON.stringify({ cacheRoot: root }, null, 2)); fs.renameSync(temp, configPath(userData)); }
    finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
    return { ok: true, needRestart: true, path: root };
}
function resolveStartup(userData){
    const selected=load(userData),fallback=path.join(userData,'tmp');
    const {writableDirectory}=require('./startupPaths');
    try{
        // Do not recreate another computer's old username/drive hierarchy.
        if(selected!==fallback&&!fs.existsSync(selected)&&!fs.existsSync(path.dirname(selected)))throw Error('原缓存位置不存在');
        return {root:writableDirectory(selected),warnings:[]};
    }catch(e){
        if(selected===fallback)throw e;
        return {root:writableDirectory(fallback),warnings:[`原缓存目录不可用，已临时使用 ${fallback}。可在设置中重新选择；原配置保留。`]};
    }
}
module.exports = { load, save, resolveStartup };
