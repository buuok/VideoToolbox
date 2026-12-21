'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const zlib = require('node:zlib');
const Module = require('node:module');

const repoRoot = path.resolve(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-sec-test-'));
process.env.VIDEOKIT_DATA_DIR = path.join(tmpRoot, 'data');
fs.mkdirSync(process.env.VIDEOKIT_DATA_DIR, { recursive: true });

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { isPackaged: true, getPath: () => process.env.VIDEOKIT_DATA_DIR },
      shell: { openPath: async () => '', openExternal: async () => {} },
    };
  }
  return origLoad.apply(this, arguments);
};

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function buildZip(entries) {
  const localParts = [], centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const dataBuf = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '', 'utf8');
    const compressed = e.deflate ? zlib.deflateRawSync(dataBuf) : dataBuf;
    const method = e.deflate ? 8 : 0;
    const crc = crc32(dataBuf);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14); lfh.writeUInt32LE(compressed.length, 18); lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compressed);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); cdh.writeUInt16LE(e.unix ? 0x031e : 0x0014, 4); cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(method, 10); cdh.writeUInt32LE(crc, 16); cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24); cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE((e.externalAttr || 0) >>> 0, 38); cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

(async () => {
  const safeExtract = require(path.join(repoRoot, 'app/electron/services/safeExtract.js'));
  const zipSlip = path.join(tmpRoot, 'slip.zip');
  fs.writeFileSync(zipSlip, buildZip([{ name: '../pwn.txt', data: 'x' }]));
  await assert.rejects(() => safeExtract(zipSlip, { dir: path.join(tmpRoot, 'd1') }));
  await assert.rejects(() => safeExtract(zipSlip, { dir: '' }), /required/i);
  const zipAds = path.join(tmpRoot, 'ads.zip');
  fs.writeFileSync(zipAds, buildZip([{ name: 'a.txt:evil', data: 'x' }]));
  await assert.rejects(() => safeExtract(zipAds, { dir: path.join(tmpRoot, 'd_ads') }));
  const zipRes = path.join(tmpRoot, 'res.zip');
  fs.writeFileSync(zipRes, buildZip([{ name: 'CON.txt', data: 'x' }]));
  await assert.rejects(() => safeExtract(zipRes, { dir: path.join(tmpRoot, 'd_res') }));

  const zipSym = path.join(tmpRoot, 'sym.zip');
  fs.writeFileSync(zipSym, buildZip([{ name: 'lnk', data: '/etc/passwd', unix: true, externalAttr: (0o120777 << 16) >>> 0 }]));
  await assert.rejects(() => safeExtract(zipSym, { dir: path.join(tmpRoot, 'd2') }), /symbolic link/i);

  const trusted = require(path.join(repoRoot, 'app/electron/services/trustedRenderer.js'));
  assert.equal(trusted.isTrustedRendererUrl('data:text/html,<script>alert(1)</script>'), false);

  const appUpdater = require(path.join(repoRoot, 'app/electron/services/appUpdater.js'));
  assert.equal(appUpdater.compareSemver('3.2.0', '3.1.2'), 1);
  assert.throws(() => appUpdater.assertSafeGithubReleaseUrl('https://evil.example/releases', 'buuok/VideoToolbox'));
  assert.throws(() => appUpdater.assertSafeGithubReleaseUrl('https://github.com/buuok/VideoToolbox/releases-evil', 'buuok/VideoToolbox'));
  assert.throws(() => appUpdater.assertSafeGithubReleaseUrl('https://user:pass@github.com/buuok/VideoToolbox/releases', 'buuok/VideoToolbox'));
  assert.equal(appUpdater.normalizeRepo('../evil'), 'buuok/VideoToolbox');

  const ytdlp = require(path.join(repoRoot, 'app/electron/services/ytdlp.js'));
  const masked = ytdlp.explainYtDlpError('ProxyError: Connection refused', { proxy: 'http://user:secret99@127.0.0.1:7890' });
  assert(!masked.includes('secret99'));
  assert.equal(ytdlp.normalizeWinSystemProxy('http://127.0.0.1:7890 --on-download-complete=calc.exe'), null);
  assert.throws(() => ytdlp.assertSafeExternalHttpUrl('file:///C:/Windows/win.ini'));
  assert.throws(() => ytdlp.assertSafeExternalHttpUrl('http://127.0.0.1:8080/a'));
  assert.throws(() => ytdlp.assertSafeExternalHttpUrl('http://[::ffff:127.0.0.1]/a'));
  assert.equal(ytdlp.isUrlHostIn('https://evil.example?.instagram.com/', ['instagram.com']), false);

  const mp = require(path.join(repoRoot, 'app/electron/services/mediaPaths.js'));
  assert.equal(mp.isUncOrDevicePath('\\\\attacker\\share\\a.mp4'), true);
  assert.equal(mp.isUncOrDevicePath('/\\attacker/share/a.mp4'), true);
  assert.equal(mp.isUncOrDevicePath('\\/attacker\\share\\a.mp4'), true);
  assert.throws(() => mp.assertSafeLocalPath('/\\attacker/share/a.mp4'), /UNC|设备/);

  const ig = require(path.join(repoRoot, 'app/electron/services/instagramEmbed.js'));
  assert.equal(ig.isPrivateOrLoopbackHost('[::7f00:1]'), true);
  assert.equal(ig.isPrivateOrLoopbackHost('[::ffff:0:7f00:1]'), true);
  assert.equal(ig.isPrivateOrLoopbackHost('[64:ff9b::7f00:1]'), true);
  assert.equal(ig.isPrivateOrLoopbackHost('[2002:7f00:1::]'), true);
  assert.equal(ig.isPrivateOrLoopbackHost('198.18.0.1'), true);

  const sp = require(path.join(repoRoot, 'app/electron/services/streamPlayer.js'));
  assert.throws(() => sp.assertSafeStreamUrl('file:///C:/Windows/win.ini'));
  assert.throws(() => sp.assertSafeStreamUrl('http://127.0.0.1:8080/a.mp4'));
  assert.throws(() => sp.assertSafeStreamUrl('https://[::ffff:127.0.0.1]/a.mp4'));
  assert.throws(() => sp.assertSafeStreamUrl('http://[::127.0.0.1]/a.mp4'));
  assert.throws(() => sp.assertSafeStreamUrl('https://u:p@example.com/a.mp4'));

  const dlHtml = fs.readFileSync(path.join(repoRoot, 'app/dist/downloader.html'), 'utf8');
  assert(dlHtml.includes("script-src 'self'"));
  assert(dlHtml.includes("connect-src 'none'"));
  assert(dlHtml.includes("form-action 'none'"));

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('VideoToolbox security tests: ok');
})().catch(e => { console.error(e); process.exit(1); });
