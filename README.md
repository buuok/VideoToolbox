# 视频工具箱 (VideoToolbox)

> 面向 Windows 11 / 10 (x64) 的绿色便携、全集成、安全沙箱化高速视频下载、在线播放、智能压缩与录屏快编一体机。  
> 开箱即用，内置全部运行组件（yt-dlp + Node.js JS 引擎 + FFmpeg 9.1 + aria2c 16 线程加速），无需安装 Python、Node 或运行库。

📦 **最新版绿色便携压缩包下载**：前往 [GitHub Releases](https://github.com/buuok/VideoToolbox/releases/latest) 下载 `VideoToolbox-Windows-x64-v*.zip`，先完整解压再双击 `视频工具箱.exe` 即可使用（老显卡/虚拟机黑屏可双击 `黑屏兼容模式启动.bat`）。

---

## 核心特性

### 1. 极速多平台视频下载 + 免下载 1080p/4K 在线播放器（公开视频免登录 · 默认直连）
- **多平台支持**：YouTube（含 4K / 直播与刚下播回放 `/live/` / Shorts / 播放列表 / 章节）、Facebook（含分享短链自动展开 / Reels）、Instagram（公开 Reels/帖子官方 Embed 免登录直解）、TikTok 等千余站点。
- **「▶ 在线播放」链接直放（v3.3.1 强化直播回放）**：粘贴 YouTube / Facebook / Instagram 链接免先下载即可直接流畅播放（亦支持本地视频拖入播放）；默认直连免登录直解 YouTube **1080p / 2K / 4K 音画双轨同步流**，更支持刚下播尚在归档期的 YouTube 直播回放（`post_live` 纯内存 fMP4 分片无缝拼接，1080p60 秒开 + 5 秒级分片秒拖）；支持多档画质切换、多语种音轨切换、**多格式 CC 字幕实时显示**、官方章节跳播、0.5x~2x 倍速、画中画小窗、全屏影院模式、播放列表连播及一键转高速下载。
- **智能满速加速与直播回放无卡死直下**：YouTube 点播自动采用单连接大缓冲高速直连（避开多分片限速，提速 4~6 倍），直播回放分片流自动切换 16 线程无 Range 挂起并发直下与按需分片秒级区间截取；其余站点启用内置 `aria2c` 16 线程直链加速 + 原生 16 线程分片加速；手动开启代理时自动通过本地零依赖 HTTP→SOCKS5 隧道桥加速。
- **智能兼容与防坑**：默认直连模式（不误连本机 VPN）；默认锁定「原声优先」防 YouTube 自动 AI 配音；支持纯 H.264+AAC 微信/手机/剪映兼容模式、单抽 SRT/TXT 字幕、SponsorBlock 去恰饭广告、频道追更与断点续传。
- **两阶段「零调试标志」正版浏览器安全登录（v3.3.1）**：仅遇私密帖、18+ 限龄或频道会员视频时，在「设置 → 一键登录」拉起本机正版 Chrome / Edge 纯净独立窗口（全程不带调试参数，彻底避开 Google“此浏览器或应用可能不安全”拦截；提取加密保存后即时销毁临时浏览器目录，凭据经 Windows DPAPI 加密仅存本机）。

### 2. 智能视频压缩（开源 VMAF 人眼画质寻优 · 体积优先）
- 提供 **万能兼容 (H.264)**、**高清省空间 (H.265 10-bit)**、**极限最小体积 (SVT-AV1 10-bit)**、**剪辑友好 (CFR)**、**指定目标大小 (2-Pass)** 五大模式。
- 内置 VMAF 感知画质自动寻优、「试压 8 秒」预览与防反向变大保护，支持 NVIDIA / AMD / Intel 硬件加速与 HDR→SDR 色调映射。

### 3. 专业录屏 + 自然变声 + 商业级 NLE 录后快编工作室（v3.3.0 全面进化）
- **零驱动丝滑录屏与自然变声**：支持全屏/多显示器（可选排除任务栏）、指定窗口、全屏框选区域、固定尺寸（含**录制框平滑跟随鼠标**）及仅录音频（MP3/M4A）；屏幕正中央圆环倒计时（3→2→1→REC，预热后 0ms 无卡顿开录且绝不入画）；原生 WASAPI 系统内录 + 麦克风混录，内置 **YIN + TD-PSOLA 独立音高与共振峰实时自然变声**（男变女 / 女变男 / 浑厚男低音 / 清亮女声，支持「🎧 试听 3 秒」）；支持摄像头画中画、光标高亮光环、防录屏穿透浮动控制条、`F5` 实时局部放大、`F6` 屏幕实时画笔批注与崩溃中断一键恢复。
- **商业级 NLE 多轨快编工作室**：四区 100vh 满屏深色工作台，配备**真实音频波形 + 视频胶片帧缩略图 + 1x~16x 可缩放多轨时间轴**；支持**刀片分割（`C` / `Ctrl+B`）**、**分段独立变速（0.5x~4x）与静音**、**纯剪切 FFmpeg 无损秒导（`-c copy`）**、**Rubber Band 高保真后期共振峰变声**、画面自由裁剪、实时像素级高斯模糊/马赛克打码、**HiDPI 矢量标注（二次贝塞尔曲线箭头 / 对话框气泡 / 3D 按键贴纸 / 自动步骤圆标 ①②③ / 聚光灯暗角 / 页面内双击改字）**、BGM 混音、片头标题页与 9:16 竖屏毛玻璃导出（高清 MP4 / 省流 MP4 / 两遍调色板高清 GIF / MP3）。

### 4. 5 合 1 实用工具箱（专业模式一键切换 · 支持直接拖拽导入）
- **可视化拖动秒切片段**：本地预览、1 秒无损秒切 / 帧级精准裁剪 / 多段批量导出 / 高清截帧。
- **无损合并多个视频**：同规格秒拼，异构分辨率自动统一适配。
- **硬字幕烧录**：SRT / ASS 压进画面（完整支持中文路径与影视字号样式）。
- **无损秒转 MP4**：MKV / WEBM / FLV / TS / MOV 秒级换壳。
- **音频提取 / 广播级响度增强 / 无损去原声**。

### 5. 安全与隐私设计
- **严格沙箱隔离**：渲染进程强制启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，配合最小特权 `preload-downloader.js`（零 Node `fs` / `child_process` 暴露）与严格 CSP（`script-src 'self'`）。
- **零无签名自动覆盖**：软件内置 **GitHub Releases 更新检测**（设置 → 软件版本与 GitHub 更新），仅访问官方 `https://github.com/buuok/VideoToolbox` 并跳转官方发布页核验下载。
- **安全流式解压与代理防护**：纯 `yauzl` 防 Zip Slip / 符号链接 / Zip Bomb 解压器、Windows DPAPI 凭据加密、本地 SOCKS5 桥接随机会话鉴权与 CRLF 过滤、严格 HTTPS 与私网 SSRF 拦截。

---

## 目录结构

```text
├── app/
│   ├── assets/downloader-icons/   # 自定义矢量品牌图标与 Windows 多尺寸 ICO
│   ├── dist/                      # 渲染层界面（下载 / 在线播放 / 录屏变声 / NLE 快编 / 离线教程）
│   └── electron/
│       ├── main.js                # 独立安全沙箱 Electron 主进程
│       ├── preload-downloader.js  # 最小特权 Preload
│       ├── apiRouter.js           # 下载/播放/压缩/录屏快编/工具箱/更新 IPC 路由白名单
│       └── services/              # yt-dlp / 在线流与字幕 / VMAF 压缩 / 录屏与快编 / IG Embed / SOCKS5 桥
└── tools/                         # 图标生成、PE 资源写入、单元测试与安全回归测试
```

## 开发者测试

```bash
# 安全回归测试
node tools/test-security.cjs

# 下载、在线播放器、压缩、录屏快编、变声与媒体工具单元测试
node tools/test-ytdlp-network.cjs
node tools/test-downloader-pro.cjs
node tools/test-stream-player.cjs
node tools/test-video-compressor.cjs
node tools/test-quick-editor.cjs
node tools/test-voice-shifter.cjs
node tools/test-media-toolkit.cjs
```
