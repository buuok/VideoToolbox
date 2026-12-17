'use strict';
const { app, session, shell } = require('electron');
shell.openPath = async () => '';
shell.showItemInFolder = () => {};
const fs = require('node:fs');
const path = require('node:path');
const report = { rendererErrors: [], networkBlocked: true };
let finished = false;
function finish(ok, extra = {}) {
  if (finished) return;
  finished = true;
  fs.writeFileSync(path.join(process.env.VIDEOKIT_RECOVERY_DATA, 'smoke-report.json'), JSON.stringify({ ok, ...report, ...extra }, null, 2));
  if (ok && report.normalClose) app.quit();
  else app.exit(ok ? 0 : 1);
}
const testTimeout = Math.min(900000, Math.max(55000, Number(process.env.VIDEOKIT_RECOVERY_TEST_TIMEOUT_MS) || 55000));
const timer = setTimeout(() => finish(false, { error: 'Startup or feature test timed out' }), testTimeout);
timer.unref();
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, callback) => callback({ cancel: true }));
});
app.on('web-contents-created', (_event, contents) => {
  contents.on('console-message', (_event, details) => {
    if (details?.level === 'error') report.rendererErrors.push(String(details.message));
  });
  contents.on('render-process-gone', (_event, details) => finish(false, { crash: details }));
  contents.once('did-finish-load', async () => {
    const url = contents.getURL();
    if (!url.includes('index.html') && !url.includes('downloader.html')) return;
    try {
      contents.setBackgroundThrottling(false);
      await new Promise(resolve => setTimeout(resolve, 2500));
      if (url.includes('downloader.html')) {
        if (process.env.VIDEOKIT_SMOKE_UI_MODE === 'simple' || process.env.VIDEOKIT_SMOKE_UI_MODE === 'pro') {
          const uiMode = JSON.stringify(process.env.VIDEOKIT_SMOKE_UI_MODE);
          await contents.executeJavaScript(`window.DownloaderPro && window.DownloaderPro.setUiMode && window.DownloaderPro.setUiMode(${uiMode})`);
          await new Promise(resolve => setTimeout(resolve, 300));
        }
        const ui = await contents.executeJavaScript(`(async () => ({
          title: document.title,
          edition: 'downloader',
          uiMode: window.DownloaderPro?.getState?.()?.uiMode || '',
          hasInput: !!document.getElementById('dl-url-input'),
          hasQueue: !!document.getElementById('dl-queue-list'),
          hasSettings: !!document.getElementById('dl-settings-drawer'),
          hasApi: typeof window.DownloaderPro === 'object',
          autosave: window.electronAPI?.autoSavePath,
          health: await window.electronAPI.apiCall('health', {}),
          engine: await window.electronAPI.apiCall('video/engine-info', {})
        }))()`);
        const isolatedAutosave = ui.autosave?.startsWith(process.env.VIDEOKIT_RECOVERY_DATA + path.sep);
        if (process.env.VIDEOKIT_SMOKE_PANEL === 'compress' || process.env.VIDEOKIT_SMOKE_PANEL === 'tools') {
          const panel = JSON.stringify(process.env.VIDEOKIT_SMOKE_PANEL);
          await contents.executeJavaScript(`window.DownloaderPro && window.DownloaderPro.switchPanel && window.DownloaderPro.switchPanel(${panel})`);
          await new Promise(resolve => setTimeout(resolve, 600));
        }
        if (process.env.VIDEOKIT_SMOKE_OPEN_SETTINGS === '1') {
          await contents.executeJavaScript('window.DownloaderPro && window.DownloaderPro.openSettings && window.DownloaderPro.openSettings()');
          await new Promise(resolve => setTimeout(resolve, 400));
        }
        if (process.env.VIDEOKIT_RECOVERY_OFFSCREEN === '1') {
          fs.writeFileSync(path.join(process.env.VIDEOKIT_RECOVERY_DATA, 'downloader-smoke.png'), (await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
        }
        finish(!!(ui.hasInput && ui.hasQueue && ui.hasSettings && ui.hasApi && isolatedAutosave && ui.health?.success && ui.health?.data?.status === 'ok'), {
          ui, userData: app.getPath('userData'),
          storagePaths: Object.fromEntries(['userData','sessionData','temp','logs','crashDumps'].map(name => [name, app.getPath(name)])),
        });
        return;
      }
      const ui = await contents.executeJavaScript(`(async () => ({
        title: document.title,
        autoEdit: !!document.getElementById('media-autoedit-subtab'),
        reels: !!document.getElementById('batch-reels-panel'),
        autoEditFunctions: typeof setAutoEditMode === 'function',
        reelsFunctions: typeof reelsSaveProject === 'function',
        autosave: window.electronAPI?.autoSavePath,
        health: await window.electronAPI.apiCall('health', {})
      }))()`);
      const isolatedAutosave = ui.autosave?.startsWith(process.env.VIDEOKIT_RECOVERY_DATA + path.sep);
      const isDownloaderEdition = (() => { try { return !!require('./services/edition').getEdition().isDownloader; } catch { return false; } })();
      if (process.env.VIDEOKIT_RECOVERY_UI_TEST && !isDownloaderEdition && !app.isPackaged) {
        const test = JSON.parse(fs.readFileSync(process.env.VIDEOKIT_RECOVERY_UI_TEST, 'utf8'));
        if (test.chineseMenu) {
          const menu = require('electron').Menu.getApplicationMenu();
          report.menu = menu?.items.map(item => ({label:item.label,items:item.submenu?.items.filter(child=>child.type!=='separator').map(child=>({label:child.label,role:child.role}))}));
          if (JSON.stringify(report.menu?.map(item=>item.label)) !== JSON.stringify(['文件','编辑','视图','窗口','帮助']) ||
              report.menu.some(item=>item.items.some(child=>!/[\u4e00-\u9fff]/.test(child.label)))) throw Error('Chinese menu verification failed');
        }
        report.normalClose = !!test.normalClose;
        const script = fs.readFileSync(test.script, 'utf8');
        report.featureTests = await contents.executeJavaScript(`(async () => { const fixture = ${JSON.stringify(test)}; ${script}\n})()`);
        if (!report.featureTests.ok) throw new Error('Feature UI verification failed: ' + JSON.stringify(report.featureTests));
        fs.writeFileSync(path.join(process.env.VIDEOKIT_RECOVERY_DATA, 'clip-adjustments.png'), (await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
      }
      finish(!!(ui.autoEdit && ui.reels && ui.autoEditFunctions && ui.reelsFunctions && isolatedAutosave && ui.health?.success && ui.health?.data?.status === 'ok'), {
        ui, userData: app.getPath('userData'),
        storagePaths: Object.fromEntries(['userData','sessionData','temp','logs','crashDumps'].map(name => [name, app.getPath(name)])),
        processTemp: require('os').tmpdir(), pythonBytecode: process.env.PYTHONPYCACHEPREFIX,
      });
    } catch (error) { finish(false, { error: error.stack }); }
  });
});
