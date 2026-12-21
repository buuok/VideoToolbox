'use strict';
const { pathToFileURL, fileURLToPath } = require('url');
const path = require('path');
const fs = require('fs');
const os = require('os');

const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..+)?$/i;

/** 拒绝 Windows UNC 网络路径（含混合正反斜杠 /\\、\\/，防出站 SMB/NTLMv2 泄露）、设备命名空间与控制字符 */
function isUncOrDevicePath(value) {
    if (typeof value !== 'string') return true;
    const s = value.trim();
    if (!s || /[\x00-\x1f]/.test(s)) return true;
    if (/^(?:file|local-media):\/\//i.test(s)) {
        try {
            const u = new URL(s.replace(/^local-media:/i, 'file:'));
            if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return true;
        } catch {
            return true;
        }
    }
    // 拦截任意双斜杠组合 (\\, //, /\, \/) 及 Windows 设备前缀 (\\.\, \\?\, //./, /\?/)
    if (/^[\\/]{2}/.test(s)) return true;
    if (/^[A-Za-z]:[\\/]{2,}[.?][\\/]/.test(s)) return true;
    if (process.platform === 'win32') {
        const base = path.win32.basename(s);
        if (WIN_RESERVED_DEVICE_RE.test(base)) return true;
    }
    return false;
}

function toPath(value) {
    if (typeof value !== 'string') return value;
    if (/^(file|local-media):\/\//i.test(value)) return fileURLToPath(value.replace(/^local-media:/i, 'file:'));
    if (value === '~') return os.homedir();
    if (/^~[\\/]/.test(value)) return path.join(os.homedir(), value.slice(2));
    return value;
}

function assertSafeLocalPath(value, label = '路径') {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}无效`);
    const raw = value.trim();
    if (isUncOrDevicePath(raw)) {
        throw new Error(`安全策略：拒绝访问网络 UNC 或设备${label}`);
    }
    const converted = toPath(raw);
    if (isUncOrDevicePath(converted)) {
        throw new Error(`安全策略：拒绝访问网络 UNC 或设备${label}`);
    }
    const resolved = path.resolve(converted);
    if (isUncOrDevicePath(resolved) || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(resolved))) {
        throw new Error(`安全策略：拒绝访问网络 UNC 或设备${label}`);
    }
    // 若路径或其父目录已存在，穿透符号链接/目录联接后再次校验，阻断通过本地 Junction 跳转远程 SMB 共享
    let probe = resolved;
    while (probe && !fs.existsSync(probe)) {
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
    }
    if (probe && fs.existsSync(probe)) {
        const realProbe = fs.realpathSync(probe);
        if (isUncOrDevicePath(realProbe) || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(realProbe))) {
            throw new Error(`安全策略：拒绝通过符号链接访问网络 UNC 或设备${label}`);
        }
    }
    return resolved;
}

function isPathInsideDir(candidatePath, baseDir) {
    if (!candidatePath || !baseDir) return false;
    const normBase = path.resolve(baseDir);
    const normCand = path.resolve(candidatePath);
    if (process.platform === 'win32') {
        const b = normBase.toLowerCase();
        const c = normCand.toLowerCase();
        return c === b || c.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
    }
    return normCand === normBase || normCand.startsWith(normBase.endsWith(path.sep) ? normBase : normBase + path.sep);
}

function assertRealPathInsideDir(candidatePath, baseDir, { rejectSymlink = true } = {}) {
    const safeBase = assertSafeLocalPath(baseDir, '目录');
    const safeCand = assertSafeLocalPath(candidatePath, '文件路径');
    const realBase = fs.realpathSync(safeBase);
    if (rejectSymlink && fs.lstatSync(safeCand).isSymbolicLink()) {
        throw new Error('安全策略：拒绝符号链接目标文件');
    }
    const realCand = fs.realpathSync(safeCand);
    if (!isPathInsideDir(realCand, realBase)) {
        throw new Error('安全策略：目标路径超出允许的输出目录范围');
    }
    return realCand;
}

function toMediaUrl(value) {
    if (!value || typeof value !== 'string') return '';
    if (/^(https?|data|blob):/i.test(value)) return value;
    // Only URLs have fragments. A literal # or % in a filename must be encoded.
    if (/^(file|local-media):\/\//i.test(value)) return value.replace(/^file:/i, 'local-media:');
    return pathToFileURL(toPath(value)).href.replace(/^file:/i, 'local-media:');
}

function requireMedia(value, label = '素材') {
    const file = toPath(value);
    try {
        if (typeof file === 'string' && !isUncOrDevicePath(file) && path.isAbsolute(file) && fs.statSync(file).isFile()) return file;
    } catch (_) { }
    throw Error(`${label}不存在或已移动，请重新选择或导入包含素材的工程包：${file || '未设置路径'}`);
}

module.exports = {
    toPath,
    toMediaUrl,
    requireMedia,
    isUncOrDevicePath,
    assertSafeLocalPath,
    isPathInsideDir,
    assertRealPathInsideDir,
};
