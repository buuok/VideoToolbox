# 视频工具箱 (VideoToolbox)

> 面向 Windows 11 / 10 (x64) 的绿色便携、全集成、安全沙箱化高速视频下载与智能压缩工具。  
> 开箱即用，内置全部运行组件（yt-dlp + Node.js JS 引擎 + FFmpeg 9.1 + aria2c 16 线程加速），无需安装 Python、Node 或运行库。

📦 **最新版绿色便携压缩包下载**：前往 [GitHub Releases](https://github.com/buuok/VideoToolbox/releases/latest) 下载 `视频工具箱-Windows-x64-v*.zip`，解压后双击 `视频工具箱.exe` 即可使用。

---

## 核心特性

### 1. 极速多平台视频下载（公开视频免登录 · 默认直连）
- **多平台支持**：YouTube（含 4K / Shorts / 播放列表 / 章节 / 直播回录）、Facebook（含分享短链自动展开 / Reels）、Instagram（公开 Reels/帖子官方 Embed 免登录直解）、TikTok 等千余站点。
- **满速多线程加速**：内置 `aria2c` 16 线程直链加速 + 64MB 内存缓冲 + 原生 16 线程分片加速；支持手动开启代理时自动通过本地零依赖 HTTP→SOCKS5 隧道桥加速。
- **智能兼容与防坑**：默认直连模式（不误连本机 VPN）；默认锁定「原声优先」防 YouTube 自动 AI 配音；支持纯 H.264+AAC 微信/手机/剪映兼容模式、单抽 SRT/TXT 字幕、SponsorBlock 去恰饭广告、频道追更与断点续传。
- **正版浏览器一键登录**：仅遇私密帖、18+ 限龄或频道会员视频时，在「设置 → 一键登录」借用本机正版 Chrome / Edge 独立窗口安全登录（不触碰日常浏览记录，登录态仅存本机）。

### 2. 智能视频压缩（开源 VMAF 人眼画质寻优）
- 提供 **万能兼容 (H.264)**、**高清省空间 (H.265 10-bit)**、**极限最小体积 (SVT-AV1 10-bit)**、**剪辑友好 (CFR)**、**指定目标大小 (2-Pass)** 五大模式。
- 内置 VMAF 感知画质自动寻优与「试压 8 秒」预览，支持 NVIDIA / AMD / Intel 硬件加速与 HDR→SDR 色调映射。

### 3. 轻量专业录屏 + 录后内置快编（全新 v3.2.0）
- **零驱动全场景录屏**：支持全屏/多显示器（可选排除任务栏）、指定窗口、全屏框选区域、固定尺寸（含**录制框平滑跟随鼠标**）及仅录音频（MP3/M4A）；原生支持 Windows WASAPI 系统声音内录 + 麦克风混录、摄像头画中画、光标高亮光环、**防录屏穿透浮动控制条**、**`F5` 实时局部放大**、**`F6` 屏幕实时画笔批注**，以及意外断电/闪退后的**一键录屏恢复**。
- **录后内置快编工作室**：录完自动秒进快编（也支持拖入任意本地视频），内置**首尾拖拽裁剪 + 多段删废片**、**隐私高斯模糊/像素马赛克打码**、**所见即所得画面标注（文字/箭头/方框/椭圆/荧光高亮/自动步骤圆标 ①②③/水印）**、**后期平滑局部缩放**、**片头/片尾标题页**，支持一键导出高清 MP4、省流极小 MP4、**两遍调色板高清动图 GIF** 与纯音频 MP3。

### 4. 5 合 1 实用工具箱（专业模式一键切换）
- **可视化拖动秒切片段**：本地预览、1 秒无损秒切 / 帧级精准裁剪 / 多段批量导出 / 高清截帧。
- **无损合并多个视频**：同规格秒拼，异构分辨率自动统一适配。
- **硬字幕烧录**：SRT / ASS 压进画面（完整支持中文路径与影视字号样式）。
- **无损秒转 MP4**：MKV / WEBM / FLV / TS / MOV 秒级换壳。
- **音频提取 / 广播级响度增强 / 无损去原声**。

### 5. 安全与隐私设计
- **严格沙箱隔离**：渲染进程强制启用 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，配合最小特权 `preload-downloader.js`（零 Node `fs` / `child_process` 暴露）与严格 CSP（`script-src 'self'`）。
- **零无签名自动覆盖**：软件内置 **GitHub Releases 更新检测**（设置 → 软件版本与 GitHub 更新），仅访问官方 `https://github.com/buuok/VideoToolbox` 并跳转官方发布页核验下载。
- **安全流式解压与代理防护**：纯 `yauzl` 防 Zip Slip / 符号链接 / Zip Bomb 解压器、本地 SOCKS5 桥接随机会话鉴权与 CRLF 过滤、严格 HTTPS 与域名白名单。

---

## 目录结构

```text
├── app/
│   ├── assets/downloader-icons/   # 自定义矢量品牌图标与 Windows 多尺寸 ICO
│   ├── dist/                      # 渲染层界面（downloader.html / css / js / tools）
│   └── electron/
│       ├── main.js                # 独立安全沙箱 Electron 主进程
│       ├── preload-downloader.js  # 最小特权 Preload
│       ├── apiRouter.js           # 视频下载/压缩/工具箱/更新 IPC 路由
│       └── services/              # yt-dlp / IG Embed / SOCKS5 桥 / VMAF 压缩 / 媒体工具 / GitHub 更新
└── tools/                         # 图标生成、PE 资源写入、单元测试与安全回归测试
```

## 开发者测试

```bash
# 安全回归测试
node tools/test-security.cjs

# 网络、下载、压缩与媒体工具测试（需配置本地 yt-dlp / ffmpeg）
node tools/test-ytdlp-network.cjs
node tools/test-downloader-pro.cjs
node tools/test-video-compressor.cjs
node tools/test-media-toolkit.cjs
```
