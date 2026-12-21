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
        if (process.env.VIDEOKIT_SMOKE_PANEL === 'player' || process.env.VIDEOKIT_SMOKE_PANEL === 'compress' || process.env.VIDEOKIT_SMOKE_PANEL === 'tools' || process.env.VIDEOKIT_SMOKE_PANEL === 'recorder') {
          const panel = JSON.stringify(process.env.VIDEOKIT_SMOKE_PANEL);
          await contents.executeJavaScript(`window.DownloaderPro && window.DownloaderPro.switchPanel && window.DownloaderPro.switchPanel(${panel})`);
          await new Promise(resolve => setTimeout(resolve, 600));
           if (process.env.VIDEOKIT_SMOKE_PANEL === 'player') {
             const enterCheck = await contents.executeJavaScript(`(async () => {
               const p = document.getElementById('panel-player');
               const v = document.getElementById('pl-video');
               const btn = document.getElementById('pl-ctl-fs');
               const st = window._vkdPlayer?.getState?.();
               if (!(p && p.style.display !== 'none' && v && btn && st && typeof st.listCount === 'number')) {
                 return { ok: false, reason: 'missing-elements' };
               }
               btn.click();
               for (let i = 0; i < 20; i++) {
                 await new Promise(r => setTimeout(r, 80));
                 if (window._vkdPlayer?.isFullscreen?.()) break;
               }
               const entered = !!window._vkdPlayer?.isFullscreen?.();
               const iconEntered = document.querySelector('#pl-ctl-fs use')?.getAttribute('href') || '';
               return { entered, iconEntered };
             })()`, true);
             const exitCheck = await contents.executeJavaScript(`(async () => {
               const btn = document.getElementById('pl-ctl-fs');
               btn?.click();
               for (let i = 0; i < 20; i++) {
                 await new Promise(r => setTimeout(r, 80));
                 if (!window._vkdPlayer?.isFullscreen?.()) break;
               }
               const exited = !window._vkdPlayer?.isFullscreen?.();
               const iconExited = document.querySelector('#pl-ctl-fs use')?.getAttribute('href') || '';
               return { exited, iconExited };
             })()`, true);
             const playerCheck = {
               ok: !!(enterCheck?.entered && exitCheck?.exited && enterCheck?.iconEntered === '#ic-pl-fs-exit' && exitCheck?.iconExited === '#ic-pl-fs'),
               ...enterCheck,
               ...exitCheck,
             };
             if (!playerCheck.ok) throw new Error('Player fullscreen verification failed: ' + JSON.stringify(playerCheck));
           }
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
            // 真机校验 PSOLA 变声引擎可在沙箱 + 严格 CSP 下加载并正常出声（离线渲染，无需麦克风）
            const voiceEngine = await (async () => {
              const sr = 48000;
              const oc = new OfflineAudioContext(1, sr, sr);
              await oc.audioWorklet.addModule('./voice-shifter-worklet.js');
              const osc = oc.createOscillator();
              osc.type = 'sawtooth';
              osc.frequency.value = 140;
              const g = oc.createGain();
              g.gain.value = 0.2;
              const node = new AudioWorkletNode(oc, 'voice-shifter-processor', {
                numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
                parameterData: { pitchRatio: Math.pow(2, 5 / 12), formantRatio: 1.15, robotHz: 0 },
              });
              osc.connect(g); g.connect(node); node.connect(oc.destination);
              osc.start();
              const buf = await oc.startRendering();
              const d = buf.getChannelData(0);
              let s = 0, bad = 0;
              for (let i = Math.floor(sr * 0.2); i < d.length; i++) { if (!Number.isFinite(d[i])) bad++; s += d[i] * d[i]; }
              return { rms: Math.sqrt(s / (d.length - Math.floor(sr * 0.2))), bad };
            })();
            if (!(voiceEngine.rms > 0.01) || voiceEngine.bad) throw new Error('Voice engine render failed: ' + JSON.stringify(voiceEngine));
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
            // 在快编中测试剃刀分割 + 局部倍速 + 时间轴放大 + 马赛克/聚光灯/弧线箭头/气泡/键帽贴纸，并等待胶片与音频波形渲染
            if (stAfterStop.editorDuration > 1.2) {
              ctrl.splitAt(Math.min(stAfterStop.editorDuration * 0.5, stAfterStop.editorDuration - 0.3));
              ctrl.setClipSpeedAt(1, 1.5);
            }
            ctrl.setTimelineZoom(1.5);
            ctrl.addTestEdits();
            await new Promise(r => setTimeout(r, 1000));
            const stEditor = ctrl.getState();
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
              voiceEngineRms: Number(voiceEngine.rms.toFixed(4)),
              stageHeight: stEditor.stageHeight,
              filmstripCount: stEditor.filmstripCount,
              waveformCount: stEditor.waveformCount,
              clipCount: stEditor.clipCount,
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
          if (process.env.VIDEOKIT_SMOKE_EDITOR_SCREENSHOT) {
            await contents.executeJavaScript(`(async () => {
              document.querySelectorAll('.vkd-toast').forEach(t => t.remove());
              document.querySelector('[data-ins-tab="props"]')?.click();
              await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
            })()`);
            await new Promise(r => setTimeout(r, 220));
            fs.writeFileSync(process.env.VIDEOKIT_SMOKE_EDITOR_SCREENSHOT, (await contents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG());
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
