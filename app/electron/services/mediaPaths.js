'use strict';
const { pathToFileURL, fileURLToPath } = require('url');
const path = require('path');
const os = require('os');
function toPath(value) {
    if (typeof value !== 'string') return value;
    if (/^(file|local-media):\/\//i.test(value)) return fileURLToPath(value.replace(/^local-media:/i, 'file:'));
    if (value === '~') return os.homedir();
    if (/^~[\\/]/.test(value)) return path.join(os.homedir(), value.slice(2));
    return value;
}
function toMediaUrl(value) {
    if (!value || typeof value !== 'string') return '';
    if (/^(https?|data|blob):/i.test(value)) return value;
    // Only URLs have fragments. A literal # or % in a filename must be encoded.
    if (/^(file|local-media):\/\//i.test(value)) return value.replace(/^file:/i, 'local-media:');
    return pathToFileURL(toPath(value)).href.replace(/^file:/i, 'local-media:');
}
function requireMedia(value,label='素材'){
    const file=toPath(value);
    try{if(typeof file==='string'&&path.isAbsolute(file)&&require('fs').statSync(file).isFile())return file;}catch(_){}
    throw Error(`${label}不存在或已移动，请重新选择或导入包含素材的工程包：${file||'未设置路径'}`);
}
module.exports = { toPath, toMediaUrl, requireMedia };
