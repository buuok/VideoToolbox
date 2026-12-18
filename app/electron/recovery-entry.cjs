'use strict';
// Every executable produced by this recovery workspace uses isolated data.
const { app, dialog, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const executableDir = path.dirname(process.execPath);
const edition = require('./services/edition').getEdition();
if (edition.isDownloader) process.env.VIDEOKIT_EDITION = 'downloader';
const appDisplayName = edition.isDownloader ? edition.appName : 'VideoKit';
let data,cache;
try{
    data=require('./services/startupPaths').resolveData(
        executableDir,
        path.join(app.getPath('appData'), edition.isDownloader ? 'VideoToolbox' : 'VideoKit-Recovered'),
        { localFolder: edition.isDownloader ? 'data' : 'development-data' }
    );
    cache=require('./services/cacheLocation').resolveStartup(data.root);
}catch(error){
    dialog.showErrorBox(`${appDisplayName} 启动位置不可用`,error.message);
    app.exit(1);return;
}
const root=data.root;
process.env.VIDEOKIT_RECOVERY_DATA = root;
const cacheRoot = cache.root;
fs.mkdirSync(cacheRoot, { recursive: true });
process.env.VIDEOKIT_CACHE_DIR = cacheRoot;
process.env.TEMP = cacheRoot;
process.env.TMP = cacheRoot;
app.commandLine.appendSwitch('disk-cache-dir', path.join(cacheRoot, 'browser-cache'));
app.commandLine.appendSwitch('disk-cache-size', String(256 * 1024 * 1024));
app.commandLine.appendSwitch('media-cache-size', String(64 * 1024 * 1024));
app.setPath('temp', cacheRoot);
const crashRoot = path.join(cacheRoot, 'crash-dumps');
fs.mkdirSync(crashRoot, { recursive: true });
app.setPath('crashDumps', crashRoot);
app.setAppLogsPath(path.join(root, 'logs'));
process.env.PYTHONPYCACHEPREFIX = path.join(cacheRoot, 'python-bytecode');
app.setPath('userData', root);
app.setPath('sessionData', root);
app.setName(edition.isDownloader ? edition.appName : 'VideoKit Development');
if (process.platform === 'win32' && edition.isDownloader && typeof app.setAppUserModelId === 'function') {
    app.setAppUserModelId('com.videotoolbox.downloader');
}
const gpuSafeFlag = path.join(root, 'gpu-safe-mode.flag');
const safeMode = process.argv.includes('--videokit-safe-mode') || fs.existsSync(gpuSafeFlag);
if (safeMode) { app.disableHardwareAcceleration(); process.env.VIDEOKIT_FORCE_CPU = '1'; }
if(!app.requestSingleInstanceLock()) {app.quit();return;}
app.on('second-instance',()=>{const win=BrowserWindow.getAllWindows().find(w=>!w.isDestroyed());if(win){if(win.isMinimized())win.restore();win.show();win.focus();}});
const diagnosticPath=path.join(root,'startup-diagnostics.json'),warnings=[...data.warnings,...cache.warnings];
let previousWarnings=[];try{previousWarnings=JSON.parse(fs.readFileSync(diagnosticPath,'utf8')).warnings||[];}catch(_){}
fs.writeFileSync(diagnosticPath,JSON.stringify({platform:process.platform,arch:process.arch,electron:process.versions.electron,chrome:process.versions.chrome,edition:edition.mode,dataRoot:root,cacheRoot,safeMode,warnings},null,2));
if(warnings.length&&JSON.stringify(warnings)!==JSON.stringify(previousWarnings)&&process.env.VIDEOKIT_RECOVERY_SMOKE!=='1')app.whenReady().then(()=>dialog.showMessageBox({type:'info',title:`${appDisplayName} 存储位置`,message:warnings.join('\n'),buttons:['知道了']}));
const isPackagedAsar = app.isPackaged && fs.existsSync(path.join(process.resourcesPath || '', 'app.asar'));
if (process.env.VIDEOKIT_RECOVERY_SMOKE === '1' && !isPackagedAsar) require('./recovery-smoke.cjs');
require('./main.js');
