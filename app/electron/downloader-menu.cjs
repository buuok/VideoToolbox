'use strict';
/**
 * 视频工具箱 (VideoToolbox) · 实用化中文顶部应用菜单
 * - 专为视频工具箱定制（文件 / 编辑 / 功能 / 视图 / 帮助），剔除无用空壳与开发者工具误点项
 * - 「帮助」菜单内置离线分步小白使用教程中心、常见问题排查、快捷键速查与安全官方更新入口
 * - 与独立开源仓共享，绝不修改完整版 VideoKit 的 chinese-menu.cjs
 */
const fs = require('fs');
const path = require('path');

module.exports = function installDownloaderMenu(getMainWindow = null) {
    const { Menu, app, dialog, BrowserWindow, shell } = require('electron');
    const edition = require('./services/edition').getEdition();
    const appUpdater = require('./services/appUpdater');
    const outputRoot = require('./services/outputRoot');

    const productName = edition.appName || '视频工具箱';
    const currentVersion = String(edition.version || appUpdater.getAppUpdateInfo().currentVersion || '3.3.0').replace(/^v/i, '');

    function resolveMainWin() {
        try {
            if (typeof getMainWindow === 'function') {
                const w = getMainWindow();
                if (w && !w.isDestroyed()) return w;
            }
        } catch { }
        const all = BrowserWindow.getAllWindows().filter(w => w && !w.isDestroyed());
        return all.find(w => !/^VideoToolbox-(?:Region|Countdown|Overlay|Toolbar)$/i.test(w.getTitle() || '')) || all[0] || null;
    }

    function sendMenuAction(action, payload = {}) {
        const win = resolveMainWin();
        if (!win) return;
        try {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
            win.webContents.send('downloader:menu-action', { action, payload });
        } catch { }
    }

    async function openLocalFolder(subDir = '') {
        try {
            const base = outputRoot.defaultOutputRoot();
            const target = subDir ? path.join(base, subDir) : base;
            fs.mkdirSync(target, { recursive: true });
            await shell.openPath(target);
        } catch (err) {
            const win = resolveMainWin();
            dialog.showMessageBox(win || undefined, {
                type: 'warning',
                title: '打开目录失败',
                message: err?.message || '无法打开目标文件夹',
                buttons: ['确定'],
            });
        }
    }

    let alwaysOnTop = false;

    const template = [
        {
            label: '文件',
            submenu: [
                {
                    label: '粘贴剪贴板链接并解析',
                    accelerator: 'CmdOrCtrl+Shift+V',
                    click: () => sendMenuAction('paste-and-analyze'),
                },
                {
                    label: '导入批量链接清单 (.txt / .csv)…',
                    click: () => sendMenuAction('import-url-list'),
                },
                { type: 'separator' },
                {
                    label: '选择本地视频去智能压缩…',
                    accelerator: 'CmdOrCtrl+O',
                    click: () => sendMenuAction('pick-compress-videos'),
                },
                {
                    label: '打开本地视频进入录后快编…',
                    click: () => sendMenuAction('pick-editor-video'),
                },
                {
                    label: '打开屏幕录制控制台',
                    accelerator: 'CmdOrCtrl+Shift+R',
                    click: () => sendMenuAction('open-recorder'),
                },
                { type: 'separator' },
                {
                    label: '打开默认下载文件夹',
                    click: () => openLocalFolder(''),
                },
                {
                    label: '打开屏幕录制文件夹',
                    click: () => openLocalFolder('屏幕录制'),
                },
                {
                    label: '一键清理下载残留碎片',
                    click: () => sendMenuAction('clean-temps'),
                },
                { type: 'separator' },
                {
                    label: '设置与账号登录…',
                    accelerator: 'CmdOrCtrl+,',
                    click: () => sendMenuAction('open-settings'),
                },
                { type: 'separator' },
                { label: `退出 ${productName}`, role: 'quit' },
            ],
        },
        {
            label: '编辑',
            submenu: [
                { label: '撤销', role: 'undo' },
                { label: '重做', role: 'redo' },
                { type: 'separator' },
                { label: '剪切', role: 'cut' },
                { label: '复制', role: 'copy' },
                { label: '粘贴', role: 'paste' },
                { label: '删除', role: 'delete' },
                { label: '全选', role: 'selectAll' },
                { type: 'separator' },
                {
                    label: '清空下载链接输入框',
                    click: () => sendMenuAction('clear-url-input'),
                },
            ],
        },
        {
            label: '功能',
            submenu: [
                {
                    label: '视频下载（YouTube / FB / IG）',
                    accelerator: 'CmdOrCtrl+1',
                    click: () => sendMenuAction('switch-panel', { panel: 'download' }),
                },
                {
                    label: '在线播放（链接直接播放）',
                    accelerator: 'CmdOrCtrl+2',
                    click: () => sendMenuAction('switch-panel', { panel: 'player' }),
                },
                {
                    label: '智能视频压缩（体积优先）',
                    accelerator: 'CmdOrCtrl+3',
                    click: () => sendMenuAction('switch-panel', { panel: 'compress' }),
                },
                {
                    label: '录屏快编工作室',
                    accelerator: 'CmdOrCtrl+4',
                    click: () => sendMenuAction('switch-panel', { panel: 'recorder' }),
                },
                {
                    label: '5 合 1 实用工具箱（专业模式）',
                    accelerator: 'CmdOrCtrl+5',
                    click: () => sendMenuAction('open-tools-pro'),
                },
                { type: 'separator' },
                {
                    label: '账号一键登录（YouTube / FB / IG）',
                    click: () => sendMenuAction('open-settings', { focus: 'login' }),
                },
                {
                    label: '网络与代理设置',
                    click: () => sendMenuAction('open-settings', { focus: 'proxy' }),
                },
                {
                    label: '一键环境与网络体检',
                    click: () => sendMenuAction('run-diagnostics'),
                },
                {
                    label: '一键更新下载引擎 (yt-dlp)',
                    click: () => sendMenuAction('update-engine'),
                },
            ],
        },
        {
            label: '视图',
            submenu: [
                {
                    label: '切换为「简洁模式」（适合新手）',
                    click: () => sendMenuAction('set-ui-mode', { mode: 'simple' }),
                },
                {
                    label: '切换为「专业模式」（全部高阶功能）',
                    click: () => sendMenuAction('set-ui-mode', { mode: 'pro' }),
                },
                { type: 'separator' },
                {
                    label: '窗口总在最前',
                    type: 'checkbox',
                    checked: alwaysOnTop,
                    click: (menuItem) => {
                        alwaysOnTop = !!menuItem.checked;
                        const win = resolveMainWin();
                        if (win) win.setAlwaysOnTop(alwaysOnTop);
                    },
                },
                { type: 'separator' },
                { label: '界面放大', role: 'zoomIn' },
                { label: '界面缩小', role: 'zoomOut' },
                { label: '恢复默认缩放', role: 'resetZoom' },
                { type: 'separator' },
                { label: '切换全屏', role: 'togglefullscreen' },
                { label: '最小化到任务栏', role: 'minimize' },
                { label: '刷新界面', role: 'reload' },
            ],
        },
        {
            label: '帮助',
            submenu: [
                {
                    label: '新手 1 分钟快速上手总览',
                    accelerator: 'F1',
                    click: () => sendMenuAction('open-guide', { topic: 'overview' }),
                },
                { type: 'separator' },
                {
                    label: '教程一：怎么下载视频、纯音频与字幕',
                    click: () => sendMenuAction('open-guide', { topic: 'download' }),
                },
                {
                    label: '教程二：遇到要登录 / 风控 / 连不上怎么办',
                    click: () => sendMenuAction('open-guide', { topic: 'login_net' }),
                },
                {
                    label: '教程三：视频怎么压得又小又清晰（省流攻略）',
                    click: () => sendMenuAction('open-guide', { topic: 'compress' }),
                },
                {
                    label: '教程四：怎么录屏（系统音 / F5 放大 / F6 画笔）',
                    click: () => sendMenuAction('open-guide', { topic: 'record' }),
                },
                {
                    label: '教程五：录完怎么剪片、打码、标注与转 GIF',
                    click: () => sendMenuAction('open-guide', { topic: 'editor' }),
                },
                {
                    label: '教程六：5 合 1 实用工具箱怎么用',
                    click: () => sendMenuAction('open-guide', { topic: 'tools' }),
                },
                {
                    label: '常见问题排查与快捷键一览',
                    click: () => sendMenuAction('open-guide', { topic: 'faq' }),
                },
                { type: 'separator' },
                {
                    label: '创建桌面快捷方式',
                    click: () => sendMenuAction('create-desktop-shortcut'),
                },
                {
                    label: '检查软件新版本 (GitHub Releases)',
                    click: () => sendMenuAction('check-app-update'),
                },
                {
                    label: '访问官方开源主页 (GitHub)',
                    click: () => {
                        const info = appUpdater.getAppUpdateInfo();
                        appUpdater.openOfficialGithubUrl(info.releasesUrl).catch(() => { });
                    },
                },
                { type: 'separator' },
                {
                    label: `关于 ${productName}`,
                    click: () => {
                        const win = resolveMainWin();
                        const options = {
                            type: 'info',
                            title: `关于 ${productName}`,
                            message: `${productName} (VideoToolbox) v${currentVersion}`,
                            detail: [
                                'Windows 11 / 10 x64 全集成绿色便携视频工具箱（完全开源 · 零外部依赖）',
                                '',
                                '四大核心模块：',
                                '· 高速多平台视频下载（YouTube / Facebook / Instagram / TikTok 等）',
                                '· 智能视频压缩（VMAF 感知画质寻优 · 体积优先省流）',
                                '· 录屏快编工作室（免驱动内录 · F5 放大 · F6 画笔 · 剪辑/打码/标注/GIF）',
                                '· 5 合 1 实用工具箱（秒切 / 合并 / 硬字幕 / 无损转 MP4 / 音频处理）',
                                '',
                                `官方开源仓库：https://github.com/${appUpdater.getAppUpdateInfo().repo}`,
                            ].join('\n'),
                            buttons: ['确定'],
                        };
                        if (win) dialog.showMessageBox(win, options);
                        else dialog.showMessageBox(options);
                    },
                },
            ],
        },
    ];

    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
};
