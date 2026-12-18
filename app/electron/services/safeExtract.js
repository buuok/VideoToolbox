'use strict';
/**
 * 安全流式 ZIP 解压器（直接基于 yauzl，彻底绕开 extract-zip@2.0.1 CVE-2026-19693 / CVE-2026-56876）：
 * - 在创建任何目录或写入任何字节之前校验路径归属、拒绝绝对路径 / 跨盘符 / `..`
 * - 拒绝 POSIX 符号链接（0xa000）与 Windows 重解析点（0x0400）条目
 * - 逐级 `lstatSync` 拒绝目标目录树中已有符号链接/目录联接
 * - 内置 Zip Bomb 防护（默认最多 5,000 个条目、累计解压字节 <= 2 GB，按真实流字节计数）
 */
const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');

const DEFAULT_MAX_ENTRIES = 5000;
const DEFAULT_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

function isInsideRoot(root, target) {
    if (process.platform === 'win32') {
        const r = root.toLowerCase();
        const t = target.toLowerCase();
        return t === r || t.startsWith(r + path.sep);
    }
    return target === root || target.startsWith(root + path.sep);
}

function assertNoSymlinkInTree(root, target) {
    let current = target;
    while (true) {
        let stat = null;
        try {
            stat = fs.lstatSync(current);
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
        }
        if (stat && stat.isSymbolicLink()) {
            throw new Error('ZIP destination contains a symbolic link');
        }
        if (process.platform === 'win32' ? current.toLowerCase() === root.toLowerCase() : current === root) break;
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
    }
}

const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

module.exports = function safeExtract(archive, options = {}) {
    if (!options || typeof options.dir !== 'string' || !options.dir.trim()) {
        return Promise.reject(new Error('ZIP destination directory is required'));
    }
    const requestedRoot = path.resolve(options.dir.trim());
    fs.mkdirSync(requestedRoot, { recursive: true });
    if (fs.lstatSync(requestedRoot).isSymbolicLink()) {
        return Promise.reject(new Error('ZIP destination is a symbolic link'));
    }
    const root = fs.realpathSync(requestedRoot);
    const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : DEFAULT_MAX_ENTRIES;
    const maxTotalBytes = Number(options.maxTotalBytes) > 0 ? Number(options.maxTotalBytes) : DEFAULT_MAX_TOTAL_BYTES;

    return new Promise((resolve, reject) => {
        yauzl.open(archive, { lazyEntries: true, autoClose: true, validateEntrySizes: true }, (openErr, zipfile) => {
            if (openErr) return reject(openErr);
            let entryCount = 0;
            let totalBytes = 0;
            let settled = false;

            const fail = (err) => {
                if (settled) return;
                settled = true;
                try { zipfile.close(); } catch { }
                reject(err);
            };

            zipfile.on('error', fail);
            zipfile.on('end', () => {
                if (!settled) {
                    settled = true;
                    resolve();
                }
            });

            zipfile.on('entry', (entry) => {
                if (settled) return;
                try {
                    entryCount++;
                    if (entryCount > maxEntries) {
                        return fail(new Error(`ZIP entry count exceeds limit (${maxEntries})`));
                    }

                    const rawName = String(entry.fileName || '');
                    if (!rawName || /[\x00-\x1f]/.test(rawName) || rawName.includes('\\') || rawName.includes(':') || rawName.startsWith('/')) {
                        return fail(new Error('ZIP path contains forbidden characters or root'));
                    }
                    const segments = rawName.split('/').filter(Boolean);
                    if (segments.some(seg => seg === '..' || WIN_RESERVED_NAME_RE.test(seg))) {
                        return fail(new Error('ZIP path traversal or reserved device name detected'));
                    }

                    // 拒绝 POSIX symlink (0xa000) 及 Windows reparse point (0x0400)
                    const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
                    if ((unixMode & 0xf000) === 0xa000) {
                        return fail(new Error('ZIP symbolic links are not allowed'));
                    }
                    if ((entry.externalFileAttributes & 0x0400) !== 0 && (unixMode === 0)) {
                        return fail(new Error('ZIP reparse points are not allowed'));
                    }

                    const target = path.resolve(root, rawName);
                    if (!isInsideRoot(root, target)) {
                        return fail(new Error('ZIP path escapes destination'));
                    }
                    assertNoSymlinkInTree(root, target);

                    if (typeof options.onEntry === 'function') {
                        options.onEntry(entry, zipfile);
                    }

                    if (/\/$/.test(rawName)) {
                        fs.mkdirSync(target, { recursive: true });
                        assertNoSymlinkInTree(root, target);
                        zipfile.readEntry();
                        return;
                    }

                    const parentDir = path.dirname(target);
                    assertNoSymlinkInTree(root, parentDir);
                    fs.mkdirSync(parentDir, { recursive: true });
                    assertNoSymlinkInTree(root, target);

                    zipfile.openReadStream(entry, (streamErr, readStream) => {
                        if (streamErr) return fail(streamErr);
                        const writeStream = fs.createWriteStream(target, { flags: 'w' });
                        readStream.on('data', (chunk) => {
                            totalBytes += chunk.length;
                            if (totalBytes > maxTotalBytes) {
                                readStream.destroy();
                                writeStream.destroy();
                                try { fs.unlinkSync(target); } catch { }
                                fail(new Error('ZIP decompressed size exceeds safety limit'));
                            }
                        });
                        readStream.on('error', (e) => {
                            writeStream.destroy();
                            fail(e);
                        });
                        writeStream.on('error', (e) => {
                            readStream.destroy();
                            fail(e);
                        });
                        writeStream.on('finish', () => {
                            if (!settled) zipfile.readEntry();
                        });
                        readStream.pipe(writeStream);
                    });
                } catch (err) {
                    fail(err);
                }
            });

            zipfile.readEntry();
        });
    });
};
