'use strict';
/**
 * 录屏辅助安全子窗（框选遮罩 / 透明画板 / 浮动控制条）极窄 Preload
 * 严格兼容 sandbox: true / contextIsolation: true，零文件系统或外部执行能力
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('recorderUiAPI', {
    sendRegionResult: (payload) => ipcRenderer.send('recorder-ui:region-result', payload),
    sendCountdownResult: (payload) => ipcRenderer.send('recorder-ui:countdown-result', payload),
    sendAction: (payload) => ipcRenderer.send('recorder-ui:action', payload),
    onState: (cb) => {
        const listener = (_e, data) => { try { cb(data); } catch { } };
        ipcRenderer.on('recorder-ui:state', listener);
        return () => ipcRenderer.removeListener('recorder-ui:state', listener);
    },
    onCursor: (cb) => {
        const listener = (_e, data) => { try { cb(data); } catch { } };
        ipcRenderer.on('recorder-ui:cursor', listener);
        return () => ipcRenderer.removeListener('recorder-ui:cursor', listener);
    },
    onDrawMode: (cb) => {
        const listener = (_e, data) => { try { cb(data); } catch { } };
        ipcRenderer.on('recorder-ui:draw-mode', listener);
        return () => ipcRenderer.removeListener('recorder-ui:draw-mode', listener);
    },
    onDrawCmd: (cb) => {
        const listener = (_e, data) => { try { cb(data); } catch { } };
        ipcRenderer.on('recorder-ui:draw-cmd', listener);
        return () => ipcRenderer.removeListener('recorder-ui:draw-cmd', listener);
    },
    onRegionUpdate: (cb) => {
        const listener = (_e, data) => { try { cb(data); } catch { } };
        ipcRenderer.on('recorder-ui:region-update', listener);
        return () => ipcRenderer.removeListener('recorder-ui:region-update', listener);
    },
});
