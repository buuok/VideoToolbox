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
        if (process.env.VIDEOKIT_SMOKE_PANEL === 'compress' || process.env.VIDEOKIT_SMOKE_PANEL === 'tools' || process.env.VIDEOKIT_SMOKE_PANEL === 'recorder') {
          const panel = JSON.stringify(process.env.VIDEOKIT_SMOKE_PANEL);
          await contents.executeJavaScript(`window.DownloaderPro && window.DownloaderPro.switchPanel && window.DownloaderPro.switchPanel(${panel})`);
          await new Promise(resolve => setTimeout(resolve, 600));
        }
        if (process.env.VIDEOKIT_SMOKE_OPEN_SETTINGS === '1') {
          await contents.executeJavaScript('window.DownloaderPro && window.DownloaderPro.openSettings && window.DownloaderPro.openSettings()');
          await new Promise(resolve => setTimeout(resolve, 400));
        }
        if (process.env.VIDEOKIT_SMOKE_OPEN_GUIDE === '1') {
          const guideOk = await contents.executeJavaScript(`(() => {
            const topics = window._vkdGuideTopics || [];
            if (!topics.length || typeof window.DownloaderPro?.openGuide !== 'function') return false;
            for (const id of topics) window.DownloaderPro.openGuide(id);
            window.DownloaderPro.openGuide('overview');
            const modal = document.getElementById('dl-guide-backdrop');
            return !!(modal && modal.style.display === 'flex' && document.getElementById('guide-content-body')?.textContent?.length > 50);
          })()`);
          if (!guideOk) throw new Error('Guide modal verification failed');
          await new Promise(resolve => setTimeout(resolve, 350));
        }
        if (process.env.VIDEOKIT_SMOKE_TEST_LIVE_RECORD === '1') {
          const recOutDir = path.join(process.env.VIDEOKIT_RECOVERY_DATA, 'live-rec-out');
          fs.mkdirSync(recOutDir, { recursive: true });
          const liveRecReport = await contents.executeJavaScript(`(async () => {
            const outDir = ${JSON.stringify(recOutDir)};
            window.DownloaderPro.switchPanel('recorder');
            await new Promise(r => setTimeout(r, 700));
            const dispOpt = document.querySelector('#rec-display-select option');
            const displayLabel = dispOpt ? dispOpt.textContent : '';
            document.getElementById('rec-countdown').value = '0';
            document.getElementById('rec-fps').value = '15';
            document.getElementById('rec-output-dir').value = outDir;
            // 直接覆盖输出目录并测试默认勾选（含系统内录 + 光标光环 + F5/F6 + 最小化录制）
            const ctrl = window._vkdRecorderController;
            if (!ctrl) throw new Error('Missing _vkdRecorderController');
            ctrl.setOutputDir?.(outDir);
            await ctrl.startRecording();
            const stStart = ctrl.getState();
            if (!stStart.recording) throw new Error('Recording failed to enter active state');
            await new Promise(r => setTimeout(r, 1300));
            ctrl.togglePauseRecording(false);
            await new Promise(r => setTimeout(r, 350));
            ctrl.togglePauseRecording(false);
            await new Promise(r => setTimeout(r, 1400));
            await ctrl.stopRecording();
            const stAfterStop = ctrl.getState();
            if (!stAfterStop.editorFile || stAfterStop.view !== 'editor') {
              throw new Error('Did not auto-enter quick editor after recording: ' + JSON.stringify(stAfterStop));
            }
            // 在快编中加入马赛克打码 + 步骤圆标 ① + 中文标注，并分别导出高清 MP4、省流极小 MP4 与高清 GIF
            ctrl.addTestEdits();
            ctrl.setExportMode('mp4');
            await ctrl.runExport();
            const exportedMp4 = ctrl.getState().lastExportPath;
            ctrl.setExportMode('mp4_compact');
            await ctrl.runExport();
            const exportedCompactMp4 = ctrl.getState().lastExportPath;
            ctrl.setExportMode('gif');
            await ctrl.runExport();
            const exportedGif = ctrl.getState().lastExportPath;
            return {
              ok: true,
              displayLabel,
              recordedMp4: stAfterStop.editorFile,
              recordedDuration: stAfterStop.editorDuration,
              exportedMp4,
              exportedCompactMp4,
              exportedGif,
            };
          })()`);
          report.liveRecord = liveRecReport;
          if (!liveRecReport?.ok
            || !liveRecReport.displayLabel
            || !fs.existsSync(liveRecReport.recordedMp4) || fs.statSync(liveRecReport.recordedMp4).size < 2048
            || !fs.existsSync(liveRecReport.exportedMp4) || fs.statSync(liveRecReport.exportedMp4).size < 2048
            || !fs.existsSync(liveRecReport.exportedCompactMp4) || fs.statSync(liveRecReport.exportedCompactMp4).size < 2048
            || !fs.existsSync(liveRecReport.exportedGif) || fs.statSync(liveRecReport.exportedGif).size < 1024) {
            throw new Error('Live screen recording / quick-editor export verification failed: ' + JSON.stringify(liveRecReport));
          }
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
      finish(false, { error: 'Unsupported page in standalone smoke' });
    } catch (error) { finish(false, { error: error.stack }); }
  });
});
