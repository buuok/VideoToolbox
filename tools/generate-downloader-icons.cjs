'use strict';
/**
 * 零外部依赖图标生成器：
 * 使用仓库基线内置的 Electron (Chromium Skia) 将 SVG 矢量源图按原生像素对齐光栅化，
 * 输出标准 Microsoft Win32 多分辨率 .ico（16~128px 32-bit BGRA DIB + 256px PNG）及高清 PNG 与预览拼板。
 *
 * 用法：
 *   node tools/generate-downloader-icons.cjs
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '..');
const baseline = JSON.parse(fs.readFileSync(path.join(repoRoot, 'baseline', 'manifest.json'), 'utf8'));
const electronExe = path.join(baseline.original, 'VideoKit.exe');
const iconDir = path.join(repoRoot, 'app', 'assets', 'downloader-icons');
const appSvgPath = path.join(iconDir, 'app-icon.svg');
const traySvgPath = path.join(iconDir, 'tray-icon.svg');

if (!fs.existsSync(electronExe)) {
  throw new Error(`找不到内置 Electron 运行时: ${electronExe}`);
}
if (!fs.existsSync(appSvgPath) || !fs.existsSync(traySvgPath)) {
  throw new Error(`找不到矢量源图: ${iconDir}`);
}

const previewOut = process.argv[2] || '';

// 构造临时精简 Electron 运行目录（仅有 resources/app，不含原 app.asar），硬链接运行时秒级就绪且零污染
const stageBase = path.join(repoRoot, 'out', '.tmp-icon-gen-' + Date.now() + '-' + process.pid);
const runtimeDir = path.join(stageBase, 'runtime');
const appDir = path.join(runtimeDir, 'resources', 'app');
const userDataDir = path.join(stageBase, 'ud');
fs.mkdirSync(appDir, { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });

for (const item of baseline.runtime) {
  const src = path.join(baseline.original, item.name);
  const dst = path.join(runtimeDir, item.name === 'VideoKit.exe' ? 'icon-gen.exe' : item.name);
  try { fs.linkSync(src, dst); } catch { fs.copyFileSync(src, dst); }
}
const localesSrc = path.join(baseline.original, 'locales');
const localesDst = path.join(runtimeDir, 'locales');
fs.mkdirSync(localesDst, { recursive: true });
for (const loc of ['en-US.pak', 'zh-CN.pak']) {
  const s = path.join(localesSrc, loc);
  if (fs.existsSync(s)) {
    try { fs.linkSync(s, path.join(localesDst, loc)); } catch { fs.copyFileSync(s, path.join(localesDst, loc)); }
  }
}
const isolatedElectronExe = path.join(runtimeDir, 'icon-gen.exe');

const workerMain = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
app.setPath('userData', cfg.userDataDir);
app.setPath('sessionData', cfg.userDataDir);
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.disableHardwareAcceleration();
app.on('window-all-closed', e => e.preventDefault());

/** 将 Canvas RGBA buffer + PNG 封装为规范 Win32 ICO 二进制 */
function buildIcoBuffer(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirEntries = [];
  const payloads = [];
  let offset = 6 + entries.length * 16;

  for (const item of entries) {
    const w = item.size;
    const h = item.size;
    let payload;

    if (w >= 256) {
      payload = item.png;
    } else {
      const rgba = item.rgba; // RGBA top-to-bottom
      const xorSize = w * h * 4;
      const andStride = Math.ceil(w / 32) * 4;
      const andSize = andStride * h;
      const infoHeader = Buffer.alloc(40);
      infoHeader.writeUInt32LE(40, 0);
      infoHeader.writeInt32LE(w, 4);
      infoHeader.writeInt32LE(h * 2, 8);
      infoHeader.writeUInt16LE(1, 12);
      infoHeader.writeUInt16LE(32, 14);
      infoHeader.writeUInt32LE(0, 16);
      infoHeader.writeUInt32LE(xorSize + andSize, 20);

      const xorBuf = Buffer.alloc(xorSize);
      const andBuf = Buffer.alloc(andSize);

      for (let y = 0; y < h; y++) {
        const srcRow = (h - 1 - y) * w * 4;
        const dstRow = y * w * 4;
        const andRowOff = y * andStride;
        for (let x = 0; x < w; x++) {
          const s = srcRow + x * 4;
          const d = dstRow + x * 4;
          const r = rgba[s];
          const g = rgba[s + 1];
          const b = rgba[s + 2];
          const a = rgba[s + 3];
          xorBuf[d] = b;
          xorBuf[d + 1] = g;
          xorBuf[d + 2] = r;
          xorBuf[d + 3] = a;
          if (a === 0) {
            andBuf[andRowOff + (x >> 3)] |= (0x80 >> (x & 7));
          }
        }
      }
      payload = Buffer.concat([infoHeader, xorBuf, andBuf]);
    }

    const dir = Buffer.alloc(16);
    dir.writeUInt8(w >= 256 ? 0 : w, 0);
    dir.writeUInt8(h >= 256 ? 0 : h, 1);
    dir.writeUInt8(0, 2);
    dir.writeUInt8(0, 3);
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(payload.length, 8);
    dir.writeUInt32LE(offset, 12);

    dirEntries.push(dir);
    payloads.push(payload);
    offset += payload.length;
  }

  return Buffer.concat([header, ...dirEntries, ...payloads]);
}

async function renderBatchWithCanvas(win, jobs) {
  const payloadJson = JSON.stringify(jobs);
  return await win.webContents.executeJavaScript(\`(async () => {
    const jobs = \${payloadJson};
    const out = [];
    for (const j of jobs) {
      const img = new Image();
      img.src = 'data:image/svg+xml;base64,' + j.svgB64;
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error('SVG load failed at size ' + j.size));
      });
      const c = document.createElement('canvas');
      c.width = j.size;
      c.height = j.size;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, j.size, j.size);
      ctx.drawImage(img, 0, 0, j.size, j.size);
      const pngB64 = c.toDataURL('image/png').split(',')[1] || '';
      let rgbaB64 = '';
      if (j.size < 256) {
        const data = ctx.getImageData(0, 0, j.size, j.size).data;
        let bin = '';
        for (let i = 0; i < data.length; i += 8192) {
          bin += String.fromCharCode.apply(null, data.subarray(i, i + 8192));
        }
        rgbaB64 = btoa(bin);
      }
      out.push({ size: j.size, pngB64, rgbaB64 });
    }
    return out;
  })()\`);
}

async function renderPreviewSheet(appSvgText, traySvgText, outPath) {
  const previewHtmlPath = path.join(__dirname, 'preview.html');
  const appUrl = 'data:image/svg+xml;base64,' + Buffer.from(appSvgText, 'utf8').toString('base64');
  const trayUrl = 'data:image/svg+xml;base64,' + Buffer.from(traySvgText, 'utf8').toString('base64');
  const html = \`<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    *{box-sizing:border-box;margin:0;padding:0;font-family:"Microsoft YaHei UI","Segoe UI",sans-serif}
    body{width:1120px;height:620px;background:#0d1117;color:#f0f4fa;padding:28px 34px;display:flex;flex-direction:column;gap:22px}
    h1{font-size:20px;font-weight:700;letter-spacing:.3px}
    .sub{font-size:12px;color:#9aa7bd;margin-top:4px}
    .grid{display:grid;grid-template-columns:1fr 1fr;gap:22px;flex:1}
    .panel{border-radius:16px;padding:22px;display:flex;flex-direction:column;gap:18px;border:1px solid rgba(255,255,255,.08)}
    .dark{background:#141923;color:#f0f4fa}
    .light{background:#f3f6fb;color:#111827;border-color:#d8e1ee}
    .ptitle{font-size:13px;font-weight:700;opacity:.8}
    .row{display:flex;align-items:flex-end;gap:22px;flex-wrap:wrap}
    .item{display:flex;flex-direction:column;align-items:center;gap:8px}
    .lbl{font-size:11px;opacity:.7}
    .tray-strip{display:flex;align-items:center;gap:16px;padding:12px 16px;border-radius:10px}
    .dark .tray-strip{background:#0b0f17;border:1px solid rgba(255,255,255,.08)}
    .light .tray-strip{background:#e5ebf4;border:1px solid #cbd5e1}
  </style></head><body>
    <div>
      <h1>视频工具箱 v3.1 — 全新原创品牌图标与多分辨率验收拼板</h1>
      <div class="sub">深色桌面 / 浅色桌面 · 256 / 128 / 64 / 48 / 32 / 24 / 16 px 实寸预览（含专用高对比系统托盘图标）</div>
    </div>
    <div class="grid">
      <div class="panel dark">
        <div class="ptitle">深色模式 / Win11 深色任务栏</div>
        <div class="row">
          <div class="item"><img src="\${appUrl}" width="180" height="180"><span class="lbl">主图标 256px</span></div>
          <div class="item"><img src="\${appUrl}" width="64" height="64"><span class="lbl">64px</span></div>
          <div class="item"><img src="\${appUrl}" width="48" height="48"><span class="lbl">48px</span></div>
          <div class="item"><img src="\${appUrl}" width="32" height="32"><span class="lbl">32px</span></div>
          <div class="item"><img src="\${trayUrl}" width="24" height="24"><span class="lbl">24px</span></div>
          <div class="item"><img src="\${trayUrl}" width="16" height="16"><span class="lbl">16px</span></div>
        </div>
        <div class="tray-strip">
          <span class="lbl" style="font-weight:700">专调托盘图标：</span>
          <img src="\${trayUrl}" width="32" height="32">
          <img src="\${trayUrl}" width="24" height="24">
          <img src="\${trayUrl}" width="16" height="16">
          <span class="lbl" style="margin-left:auto">16/24/32px 清晰不糊</span>
        </div>
      </div>
      <div class="panel light">
        <div class="ptitle">浅色模式 / Win11 浅色资源管理器与桌面</div>
        <div class="row">
          <div class="item"><img src="\${appUrl}" width="180" height="180"><span class="lbl">主图标 256px</span></div>
          <div class="item"><img src="\${appUrl}" width="64" height="64"><span class="lbl">64px</span></div>
          <div class="item"><img src="\${appUrl}" width="48" height="48"><span class="lbl">48px</span></div>
          <div class="item"><img src="\${appUrl}" width="32" height="32"><span class="lbl">32px</span></div>
          <div class="item"><img src="\${trayUrl}" width="24" height="24"><span class="lbl">24px</span></div>
          <div class="item"><img src="\${trayUrl}" width="16" height="16"><span class="lbl">16px</span></div>
        </div>
        <div class="tray-strip">
          <span class="lbl" style="font-weight:700">专调托盘图标：</span>
          <img src="\${trayUrl}" width="32" height="32">
          <img src="\${trayUrl}" width="24" height="24">
          <img src="\${trayUrl}" width="16" height="16">
          <span class="lbl" style="margin-left:auto">浅底高对比锐利边缘</span>
        </div>
      </div>
    </div>
  </body></html>\`;
  fs.writeFileSync(previewHtmlPath, html, 'utf8');
  const win = new BrowserWindow({
    width: 1120,
    height: 620,
    show: false,
    frame: false,
    useContentSize: true,
    webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  await win.loadFile(previewHtmlPath);
  await new Promise(r => setTimeout(r, 350));
  const shot = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, shot.toPNG());
  win.destroy();
}

app.whenReady().then(async () => {
  try {
    const appSvg = fs.readFileSync(cfg.appSvgPath, 'utf8');
    const traySvg = fs.readFileSync(cfg.traySvgPath, 'utf8');
    const appB64 = Buffer.from(appSvg, 'utf8').toString('base64');
    const trayB64 = Buffer.from(traySvg, 'utf8').toString('base64');

    const blankHtml = path.join(__dirname, 'canvas.html');
    fs.writeFileSync(blankHtml, '<!DOCTYPE html><html><body></body></html>', 'utf8');
    const win = new BrowserWindow({
      width: 600,
      height: 600,
      show: false,
      webPreferences: { offscreen: true, nodeIntegration: false, contextIsolation: true, sandbox: true },
    });
    await win.loadFile(blankHtml);

    const appSizes = [16, 24, 32, 48, 64, 128, 256];
    const traySizes = [16, 24, 32, 48];
    const jobs = [
      ...appSizes.map(size => ({ kind: 'app', size, svgB64: size <= 24 ? trayB64 : appB64 })),
      { kind: 'png512', size: 512, svgB64: appB64 },
      ...traySizes.map(size => ({ kind: 'tray', size, svgB64: trayB64 })),
    ];
    const rendered = await renderBatchWithCanvas(win, jobs);
    win.destroy();

    const appFrames = rendered.slice(0, appSizes.length).map(r => ({
      size: r.size,
      png: Buffer.from(r.pngB64, 'base64'),
      rgba: r.rgbaB64 ? Buffer.from(r.rgbaB64, 'base64') : null,
    }));
    const png512 = Buffer.from(rendered[appSizes.length].pngB64, 'base64');
    const png256 = appFrames.find(f => f.size === 256).png;
    const trayFrames = rendered.slice(appSizes.length + 1).map(r => ({
      size: r.size,
      png: Buffer.from(r.pngB64, 'base64'),
      rgba: r.rgbaB64 ? Buffer.from(r.rgbaB64, 'base64') : null,
    }));

    const appIcoBuf = buildIcoBuffer(appFrames);
    const trayIcoBuf = buildIcoBuffer(trayFrames);

    fs.writeFileSync(path.join(cfg.iconDir, 'VideoToolbox.ico'), appIcoBuf);
    fs.writeFileSync(path.join(cfg.iconDir, 'tray-icon.ico'), trayIcoBuf);
    fs.writeFileSync(path.join(cfg.iconDir, 'app-icon-256.png'), png256);
    fs.writeFileSync(path.join(cfg.iconDir, 'app-icon-512.png'), png512);

    if (cfg.previewOut) {
      await renderPreviewSheet(appSvg, traySvg, cfg.previewOut);
    }

    fs.writeFileSync(cfg.resultFile, JSON.stringify({
      ok: true,
      appIcoBytes: appIcoBuf.length,
      appSizes,
      trayIcoBytes: trayIcoBuf.length,
      traySizes,
      png256Bytes: png256.length,
      png512Bytes: png512.length,
      previewOut: cfg.previewOut || null,
    }, null, 2));
    app.exit(0);
  } catch (err) {
    fs.writeFileSync(cfg.resultFile, JSON.stringify({ ok: false, error: err.stack || err.message }, null, 2));
    app.exit(1);
  }
});
`;

const resultFile = path.join(stageBase, 'result.json');
fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'vkd-icon-gen', main: 'main.js' }), 'utf8');
fs.writeFileSync(path.join(appDir, 'main.js'), workerMain, 'utf8');
fs.writeFileSync(path.join(appDir, 'config.json'), JSON.stringify({
  userDataDir,
  iconDir,
  appSvgPath,
  traySvgPath,
  previewOut,
  resultFile,
}), 'utf8');

try {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const res = spawnSync(isolatedElectronExe, [], {
    env,
    windowsHide: true,
    timeout: 60000,
    encoding: 'utf8',
  });
  if (fs.existsSync(resultFile)) {
    const summary = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    if (!summary.ok) throw new Error(summary.error || '未知错误');
    console.log(JSON.stringify(summary, null, 2));
  } else {
    throw new Error(`图标生成进程失败 (code=${res.status}): ${res.stderr || res.stdout || ''}`);
  }
} finally {
  try { fs.rmSync(stageBase, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { }
}
