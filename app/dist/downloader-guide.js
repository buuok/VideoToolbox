'use strict';
/**
 * 视频工具箱 · 离线内置「小白使用教程中心」与顶部实用菜单动作调度器
 * - 零外网依赖、零内联事件（完全兼容严格 CSP script-src 'self'）
 * - 8 大保姆级分步章节 + 一键直达对应功能按钮 + 快捷键速查与自救指南
 */
(() => {
  const B = window._vkdBridge;
  if (!B) return;

  const $ = (id) => document.getElementById(id);
  const escapeHtml = B.escapeHtml;
  const toast = B.toast;

  const GUIDE_TOPICS = [
    {
      id: 'overview',
      icon: '📘',
      nav: '新手 1 分钟总览',
      title: '新手 1 分钟快速上手总览',
      subtitle: '不用折腾环境、不用学专业术语，点开就能干这 5 件事：',
      recommend: '首次使用保持默认的「🌱 简洁模式」+「直连模式」即可，绝大多数公开视频免登录直接就能看、能下；需要更多进阶功能时，再点右上角切换到「⚡ 专业模式」。',
      steps: [
        { num: '1', title: '⬇ 视频下载（YouTube / FB / IG / TikTok）', desc: '复制视频网址 → 点「粘贴」或「极速下载」，自动高速下载 MP4、纯音频 MP3 或 SRT/TXT 字幕（YouTube 自动高速直连满速，其他网站 16 线程加速）。' },
        { num: '2', title: '▶ 在线播放（贴链接直接看，无需先下载）', desc: '切到「在线播放」粘贴 YouTube / Facebook / Instagram 链接就能直接播放，支持 1080p/4K 画质切换、倍速、章节跳播、画中画小窗和播放列表连播，看中随时一键转下载。' },
        { num: '3', title: '🗜 智能视频压缩（手机/微信省流神器）', desc: '把大视频直接拖进窗口，选「万能兼容」或「极限最小」，画质几乎看不出差别，体积轻松减半甚至省 70%+。' },
        { num: '4', title: '🔴 录屏快编工作室（教程演示闭环）', desc: '免驱动直接录电脑声音 + 麦克风 + 画面，支持实时变声、F5 实时放大与 F6 画笔；录完自动进快编，几秒剪废片、打码、加箭头序号或导出高清 GIF。' },
        { num: '5', title: '🛠 5 合 1 实用工具箱（右上角切专业模式）', desc: '内置 1 秒无损切片段、多视频无损合并、SRT/ASS 硬字幕烧录、MKV/MOV 秒转 MP4、抽音频/音量增强/去原声。' },
      ],
      tips: [
        '所有文件默认保存在系统「下载\\视频工具箱」文件夹，不写注册表，绿色便携。',
        '随时按键盘 F1 或点击顶部「帮助」菜单，都能立刻打开本教程中心。',
        '桌面找不到软件时，点顶部「帮助 → 创建桌面快捷方式」一键放回桌面。',
      ],
      actions: [
        { label: '⬇ 去试一下视频下载', action: 'switch-panel', payload: { panel: 'download' }, primary: true },
        { label: '▶ 去试一下在线播放', action: 'switch-panel', payload: { panel: 'player' } },
        { label: '🔴 去试一下录屏快编', action: 'switch-panel', payload: { panel: 'recorder' } },
        { label: '🩺 先做一次环境体检', action: 'run-diagnostics' },
      ],
    },
    {
      id: 'player',
      icon: '▶',
      nav: '在线链接播放器',
      title: '在线播放：粘贴 YouTube / FB / IG 链接直接看',
      subtitle: '免先下载、免切浏览器，支持 1080p/4K 高清流直放、倍速、字幕与播放列表连播。',
      recommend: '遇到不确定的长视频或合集，可以先在「在线播放」里直接看，或者在下载队列卡片上点「▶ 试播」；确定要收藏时点画面下方「⬇ 下载此视频」秒转高速下载！',
      steps: [
        { num: '1', title: '粘贴单条或多条视频链接即刻开播', desc: '在顶部输入框粘贴 YouTube（含 Shorts / 播放列表）、Facebook（含 Reels / 分享短链）或 Instagram（公开 Reels 免登录直解）网址，点「粘贴即播」或按 Enter 即可开播。' },
        { num: '2', title: '自由切换清晰度、多语种音轨与字幕', desc: '画面底部控制栏支持一键切换 360p~4K 清晰度（无缝保持当前进度续播）、YouTube 原声/多语种配音、以及视频自带的 CC 字幕。' },
        { num: '3', title: '播放列表自动连播 + 画中画小窗', desc: '右侧列表会自动记住你的待看清单，支持顺序连播、列表循环、单曲循环；点右下角「⧉」可弹出悬浮画中画小窗边看边工作。' },
        { num: '4', title: '顺手也能播本地视频，随时一键转下载', desc: '把电脑本地 MP4/MKV 拖进「在线播放」页也能直接播；看在线视频时随时点「⬇ 下载此视频」或列表右上角「⬇ 全部下载」送入高速下载队列。' },
      ],
      shortcuts: [
        { key: 'Space / K', desc: '播放 / 暂停当前视频' },
        { key: '← / →', desc: '后退 / 快进 5 秒' },
        { key: '↑ / ↓ / M', desc: '调节音量 / 一键静音' },
        { key: '[ / ]', desc: '降低 / 提高倍速（0.5× ~ 2.0×）' },
        { key: 'N / P', desc: '切换下一条 / 上一条视频' },
        { key: 'F / 双击画面', desc: '进入 / 退出全屏影院模式' },
      ],
      tips: [
        '播放通道完全走主进程安全代理，自动跟随你当前的网络/代理与一键登录状态，不向界面暴露任何账号 Cookie。',
        '如果暂停很久导致原网站临时链接过期，点「🔄 刷新流」即可从当前进度无感续播。',
      ],
      actions: [
        { label: '▶ 立即打开在线播放', action: 'switch-panel', payload: { panel: 'player' }, primary: true },
        { label: '⬇ 切到视频下载', action: 'switch-panel', payload: { panel: 'download' } },
      ],
    },
    {
      id: 'download',
      icon: '⬇',
      nav: '1. 视频/音频/字幕下载',
      title: '教程一：怎么下载视频、纯音频与字幕',
      subtitle: '支持 YouTube（含 4K / Shorts / 播放列表 / 直播）、Facebook、Instagram、TikTok 等千余站点。',
      recommend: '小白最省心选法：类型选「🎬 视频」→ 画质选「1080p 高清」→ 格式选「MP4（最兼容）」；手机或微信转发建议在设置里勾选「强制手机/微信/剪映兼容」。',
      steps: [
        { num: '1', title: '复制视频链接', desc: '在浏览器或手机分享里复制视频网址（一次复制多条链接换行粘贴也可以批量下载，或直接把 .txt 链接清单拖进窗口）。' },
        { num: '2', title: '点「粘贴」预览，或直接「⚡ 极速下载」', desc: '点「解析」可以先看封面、时长、选画质和音轨；赶时间直接点「极速下载」跳过预览、立刻开跑。' },
        { num: '3', title: '只想要声音或文案？一键切换模式', desc: '顶部分段选「🎵 仅音频」直接出 320K MP3 / 原轨 M4A；选「📝 仅字幕」1 秒导出带时间轴的 SRT + 干净无时间戳的纯文本 TXT 讲稿！' },
        { num: '4', title: '下载完找不到文件？', desc: '点任务卡片右侧「📂 定位」直接打开文件夹并高亮选中视频，也可以点顶部菜单「文件 → 打开默认下载文件夹」。' },
      ],
      tips: [
        '软件默认锁定「🎙️ 原声优先」，自动避开 YouTube 烦人的 AI 机器配音。',
        '粘贴播放列表链接时会自动弹出勾选框，可以一键「🚫 隐藏 Shorts」或按序号区间挑着下。',
        '右上角切「⚡ 专业模式」还能解锁：去赞助恰饭广告（SponsorBlock）、内封软字幕、频道追更与剪贴板自动监听。',
      ],
      actions: [
        { label: '⬇ 切到视频下载', action: 'switch-panel', payload: { panel: 'download' }, primary: true },
        { label: '📋 立即粘贴剪贴板链接', action: 'paste-and-analyze' },
      ],
    },
    {
      id: 'login_net',
      icon: '🔑',
      nav: '2. 登录/代理/防风控',
      title: '教程二：遇到要登录、风控或连不上怎么办',
      subtitle: '90% 的公开视频无需登录账号即可直接下载；只有少数受限视频才需要配置。',
      recommend: '平时保持默认「直连模式」+「公开模式」即可。只有遇到「要求登录 / 私密帖 / 18+ 限龄 / 机器人验证」提示时，再用正版浏览器一键登录。',
      steps: [
        { num: '1', title: '什么时候需要登录？', desc: '公开 YouTube、Facebook、Instagram Reels 通常免登录直解；如果提示需要登录或风控拦截，点右上角「账号」或「⚙ 设置 → 账号登录」。' },
        { num: '2', title: '点「一键登录」（不报不安全）', desc: '软件会调用你电脑里已安装的正版 Chrome / Edge 打开独立干净窗口登录对应网站，不碰你平时浏览记录，也不会被 Google 判为不安全。登录成功后窗口自动关闭并加密保存（Windows DPAPI）。' },
        { num: '3', title: '提示连不上 YouTube / IG 怎么办？', desc: '先确认你的网络/VPN 已打开，然后在「⚙ 设置 → 网络与代理」把模式改为「自动检测系统代理 / 本机 VPN」（或手动填 socks5/http 代理），点「重新检测」即可。' },
        { num: '4', title: '还是下不了？3 秒自查', desc: '点「⚙ 设置 → 立即体检」，软件会自动检测代理端口、网站连通性、磁盘空间和引擎版本；遇到网站刚改版，点「一键更新下载引擎」升级 yt-dlp 即可恢复。' },
      ],
      tips: [
        '登录凭证和含密码的代理都会用 Windows 系统级 DPAPI 加密存放在本机，绝不上传任何服务器。',
        '如果只是某条公开视频下载失败，不要盲目开代理，先点「立即体检」看一眼具体原因最快。',
      ],
      actions: [
        { label: '🔑 打开账号一键登录', action: 'open-settings', payload: { focus: 'login' }, primary: true },
        { label: '🌐 打开网络与代理设置', action: 'open-settings', payload: { focus: 'proxy' } },
        { label: '🩺 立即一键体检', action: 'run-diagnostics' },
      ],
    },
    {
      id: 'compress',
      icon: '🗜',
      nav: '3. 智能视频压缩',
      title: '教程三：怎么把视频压得又小又清晰',
      subtitle: '发微信传不过去、手机看太费流量、网盘空间不够？直接把视频拖进来压！',
      recommend: '发微信/手机观看/追求最小体积：选「📱 手机省流」画质档 + 「万能兼容 H.264」（或「极限最小 AV1」）；追求几乎无损画质选「高清省空间 H.265 10-bit」。',
      steps: [
        { num: '1', title: '拖入视频（支持批量和整个文件夹）', desc: '切换到「智能压缩」，把一个或多个视频（甚至整个文件夹）直接拖进窗口，或点「选择视频」加入队列。' },
        { num: '2', title: '挑选压缩模式（5 档按需选）', desc: '· 万能兼容 (H.264)：微信/手机/电视/剪映 100% 都能播，且自带防变大体积保护；\n· 高清省空间 (H.265)：比 H.264 再省约 30% 体积；\n· 极限最小 (SVT-AV1)：同等画质体积最小，省流量王者；\n· 指定目标大小 (2-Pass)：比如严格压到 20MB 以内发邮箱/微信。' },
        { num: '3', title: '不确定画质？先点「试压 8 秒」', desc: '不用等整片压完，点「试压 8 秒」立刻估算压缩后体积和观感，满意再点「全部开始」。' },
        { num: '4', title: '压完安心腾空间', desc: '压缩不会覆盖原视频；确认成品满意后，可点「清理原文件」把旧大文件安全移入 Windows 回收站（随时可还原）。' },
      ],
      tips: [
        '内置体积防膨胀保护：遇到原本码率就很低的视频，会自动降码率重压，保证「视频变小第一优先」。',
        '有 NVIDIA / AMD / Intel 独立或核显时可勾选「⚡ 显卡加速」，压缩速度提升数倍。',
      ],
      actions: [
        { label: '🗜 去智能压缩', action: 'switch-panel', payload: { panel: 'compress' }, primary: true },
        { label: '📂 立即选视频去压缩', action: 'pick-compress-videos' },
      ],
    },
    {
      id: 'record',
      icon: '🔴',
      nav: '4. 屏幕录制教程',
      title: '教程四：怎么录制高清操作教程 / 会议屏幕',
      subtitle: '零驱动直接录电脑声音、麦克风与摄像头，录制中还能放大和画笔圈重点！',
      recommend: '做软件演示最爽组合：选「📐 框选区域」或「🖥️ 全屏」+ 勾选「🔊 系统声音」+ 勾选「✨ 光标高亮光环 / 🔍 F5 局部放大 / ✏ F6 实时画笔」+ 30 fps 高清均衡。',
      steps: [
        { num: '1', title: '选好录制范围（5 种随心选）', desc: '· 全屏：支持多显示器，还能一键排除底部任务栏；\n· 指定窗口：直接点缩略图锁住某个软件；\n· 框选区域：鼠标拖框或一键选 1080p/720p/竖屏预设；\n· 固定尺寸：勾选「跟随鼠标移动」，小画幅也能平滑跟拍大桌面；\n· 仅录音频：直出高品质 MP3 / M4A。' },
        { num: '2', title: '勾选声音与画中画', desc: '「🔊 系统声音」采用 Windows 原生 WASAPI 内录，不用装虚拟声卡就能清晰录电脑播放的声音；可同时开「🎙️ 麦克风」和「📷 摄像头画中画」。' },
        { num: '3', title: '录屏中的两个演示大招（F5 / F6）', desc: '· 按 F5：画面立刻围绕鼠标位置平滑放大 2 倍并跟随移动，再按 F5 还原，讲小字超清楚！\n· 按 F6：屏幕变成透明画板，直接画笔/箭头/方框/荧光笔圈重点（Ctrl+Z 撤销、C 清屏），再按 F6 恢复操作桌面！' },
        { num: '4', title: '停止录制自动进快编', desc: '浮动控制条自带 Windows 防录屏隐藏（绝不会被录进视频）；点红色「■ 停止并快编」，1~3 秒封装好 MP4 并自动跳进录后快编工作室！' },
      ],
      tips: [
        '防断电丢稿：录制中每秒自动流式落盘暂存，万一电脑突然断电或重启，下次打开「录屏快编」顶部会弹出「🔧 一键恢复」帮你救回 MP4。',
        '录长会议可设置「定时停止」（如 30 分钟/60 分钟），到点自动收尾保存。',
      ],
      actions: [
        { label: '🔴 去录屏控制台', action: 'open-recorder', primary: true },
      ],
    },
    {
      id: 'editor',
      icon: '✂️',
      nav: '5. 录后快编与转 GIF',
      title: '教程五：录完怎么快速剪废片、打码、标注与转 GIF',
      subtitle: '不用打开大型剪辑软件，录完当场 30 秒搞定精修并导出！任意本地视频也能拖进来编。',
      recommend: '日常发教程/提 Bug 演示：掐头去尾 → 剪掉中间卡壳片段 → 给密码/账号拖个马赛克 → 标 ①②③ 步骤序号 → 一键导出「📱 省流极小 MP4」或「🎞 高清动图 GIF」。',
      steps: [
        { num: '1', title: '看音频波形精剪口误 + 剃刀一刀分割（Ctrl+B）', desc: '底部自动生成真实声音波形（按住 Ctrl + 滚轮可放大 16 倍看清每一句说话停顿）；把黄线移到分割点按 Ctrl+B（或点「✂ 分割」），选中废片段按 Delete 一键剪除，或单独把某段加载等待设为 2×/4× 局部快进！' },
        { num: '2', title: '隐私模糊 / 像素马赛克打码（画完即选）', desc: '点「打码」在密码、手机号上拖框即实时打码，松手自动回到选择态微调 8 个控制点（双击左侧工具可锁定连续绘制 📌），紧贴上方悬浮条可一键切换高斯模糊/马赛克。' },
        { num: '3', title: '原地打字、弧线箭头、指向气泡与 3D 快捷键贴纸', desc: '点「文字 / 气泡」直接在视频画面原地光标闪烁输入（支持多行，气泡尾巴可自由拖拽指向按钮）；「箭头」拖中点黄菱形即可掰弯成优雅弧线箭头；点「按键贴」按一下 Ctrl+C 就自动生成立体 3D 机械键帽！' },
        { num: '4', title: '1 秒无损极速秒导 & 全模式显卡加速导出', desc: '只做裁剪/删片段时，默认启用「⚡ 纯剪辑无损极速秒导」（1 秒出片、零画质损耗）；加了打码/标注/变速/9:16 竖屏或高清 GIF 时自动调用显卡硬件加速精准渲染。' },
      ],
      tips: [
        '所有快编操作都是非破坏性的，绝不会覆盖原视频，支持 50 步 Ctrl+Z / Ctrl+Y 撤销重做。',
        '选中任意标注后：上方紧贴浮出改色/粗细/复制快捷条，键盘方向键 ↑↓←→ 可 1 像素级微调位置，按 , / . 可逐帧步进定位。',
      ],
      actions: [
        { label: '✂️ 打开本地视频快编', action: 'pick-editor-video', primary: true },
        { label: '🔴 返回录屏工作室', action: 'open-recorder' },
      ],
    },
    {
      id: 'tools',
      icon: '🛠',
      nav: '6. 5 合 1 实用工具箱',
      title: '教程六：5 合 1 实用工具箱怎么用',
      subtitle: '右上角切换到「⚡ 专业模式」后即可在顶部看到「实用工具」，涵盖 5 项高频视频处理：',
      recommend: '把视频直接拖到对应工具卡片上就会自动填好路径（不会抢跳压缩页）；所有工具都支持原画质无损模式，几秒出成品。',
      steps: [
        { num: '1', title: '✂ 可视化拖动秒切片段 & 批量截帧', desc: '选视频即可直接预览，拖动起止滑块或点「设为当前点」：支持「1 秒无损秒切（不重编码）」、「帧级精准裁剪」、「多段批量导出」和「一键截取当前帧高清 PNG」。' },
        { num: '2', title: '🔗 无损合并多个视频', desc: '按顺序添加多段视频并上下调序：同规格视频 1 秒无损秒拼，不同分辨率/帧率自动统一适配无缝拼接。' },
        { num: '3', title: '📝 硬字幕烧录（SRT / ASS）', desc: '把下载或做好的字幕永久压进视频画面，发微信、电视或手机播放器都能 100% 显示（完美支持中文路径、字号与底边距调整）。' },
        { num: '4', title: '🔄 无损秒转 MP4 & 🎵 音频/响度处理', desc: 'MKV / WEBM / FLV / TS / MOV 秒级无损换壳为通用 MP4；还能一键抽 MP3/M4A/WAV、广播级响度增强（解决视频声音太小且画面无损）、1 秒去除原声。' },
      ],
      tips: [
        '专业模式与简洁模式随时可在右上角一键互切，不影响进行中的任务。',
      ],
      actions: [
        { label: '🛠 打开 5 合 1 实用工具箱', action: 'open-tools-pro', primary: true },
      ],
    },
    {
      id: 'faq',
      icon: '❓',
      nav: '常见问题与快捷键',
      title: '常见问题自救指南 & 快捷键一览',
      subtitle: '遇到小状况别慌，对照下面几条通常 10 秒就能解决：',
      recommend: '90% 的下载/网络问题点一次「🩺 一键体检」就能看到明确中文原因与解决按钮。',
      steps: [
        { num: 'Q1', title: '打开软件窗口黑屏 / 白屏怎么办？', desc: '极少数老旧核显、虚拟机或远程桌面存在 GPU 渲染兼容问题：关闭软件后，双击同文件夹里的「黑屏兼容模式启动.bat」即可稳定进入。' },
        { num: 'Q2', title: '下载报 403 / 429 / 无法解析 / 网站改版？', desc: '① 优先点「设置 → 一键更新下载引擎」把 yt-dlp 升到最新版；② 若是 429 字幕限流，软件会自动跳过字幕保视频下完；③ 私密/限龄视频请用「一键登录」。' },
        { num: 'Q3', title: '下载的视频发微信只有声音黑屏，或剪映导不进？', desc: '因为部分 4K/YouTube 原片是 VP9/AV1 编码：在「设置」勾选「📱 强制手机/微信/剪映兼容」，或把已下好的视频拖进「智能压缩 → 万能兼容 H.264」转一下即可。' },
        { num: 'Q4', title: '录屏没有系统声音或麦克风没声音？', desc: '① 确认勾选了「🔊 系统声音（免驱动内录）」且电脑播放软件未静音；② 麦克风请在下拉框确认选对当前正在使用的麦克风设备。' },
      ],
      shortcuts: [
        { key: 'F1', desc: '随时打开本小白使用教程中心' },
        { key: 'Ctrl + 1 / 2 / 3 / 4 / 5', desc: '一键切换 下载 / 在线播放 / 压缩 / 录屏快编 / 实用工具' },
        { key: 'Ctrl + Shift + V', desc: '粘贴剪贴板视频链接并直接解析' },
        { key: 'Ctrl + O', desc: '选择本地视频加入智能压缩队列' },
        { key: 'Ctrl + Shift + R', desc: '快速打开屏幕录制控制台' },
        { key: 'Ctrl + ,', desc: '打开设置、网络代理与账号登录抽屉' },
        { key: 'F5（录屏中）', desc: '围绕当前鼠标位置实时平滑放大 2x / 还原' },
        { key: 'F6（录屏中）', desc: '切换屏幕实时画笔批注模式（Ctrl+Z 撤销 / C 清屏）' },
        { key: 'Space / K（快编中）', desc: '播放/暂停；按 , / . 逐帧微调；按 Ctrl+B 在播放头一刀分割片段' },
        { key: 'Ctrl+D / Delete（快编中）', desc: '复制或删除选中的标注/片段；方向键 1px 精准微调元素位置' },
      ],
      actions: [
        { label: '🩺 一键环境与网络体检', action: 'run-diagnostics', primary: true },
        { label: '🔄 一键更新下载引擎', action: 'update-engine' },
        { label: '🔎 检查软件新版本', action: 'check-app-update' },
      ],
    },
  ];

  let activeTopicId = 'overview';

  function openGuide(topicId = 'overview') {
    const backdrop = $('dl-guide-backdrop');
    if (!backdrop) return;
    activeTopicId = GUIDE_TOPICS.some(t => t.id === topicId) ? topicId : 'overview';
    renderGuideNav();
    renderGuideBody(activeTopicId);
    backdrop.style.display = 'flex';
  }

  function closeGuide() {
    const backdrop = $('dl-guide-backdrop');
    if (backdrop) backdrop.style.display = 'none';
  }

  function renderGuideNav() {
    const nav = $('guide-nav-list');
    if (!nav) return;
    nav.innerHTML = GUIDE_TOPICS.map(t => `
      <button type="button" class="vkd-guide-nav-item ${t.id === activeTopicId ? 'active' : ''}" data-guide-topic="${escapeHtml(t.id)}">
        <span>${escapeHtml(t.icon)}</span>
        <span>${escapeHtml(t.nav)}</span>
      </button>
    `).join('');
    nav.querySelectorAll('[data-guide-topic]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeTopicId = btn.dataset.guideTopic;
        renderGuideNav();
        renderGuideBody(activeTopicId);
      });
    });
  }

  function renderGuideBody(topicId) {
    const body = $('guide-content-body');
    if (!body) return;
    const t = GUIDE_TOPICS.find(x => x.id === topicId) || GUIDE_TOPICS[0];

    const stepsHtml = (t.steps || []).map(s => `
      <div class="vkd-guide-step">
        <div class="vkd-guide-step-num">${escapeHtml(s.num)}</div>
        <div class="vkd-guide-step-main">
          <div class="vkd-guide-step-title">${escapeHtml(s.title)}</div>
          <div class="vkd-guide-step-desc">${escapeHtml(s.desc).replace(/\n/g, '<br>')}</div>
        </div>
      </div>
    `).join('');

    const shortcutsHtml = Array.isArray(t.shortcuts) && t.shortcuts.length ? `
      <div class="vkd-guide-section-label">⌨️ 常用快捷键速查</div>
      <div class="vkd-guide-shortcut-grid">
        ${t.shortcuts.map(sc => `
          <div class="vkd-guide-shortcut-item">
            <kbd class="vkd-kbd">${escapeHtml(sc.key)}</kbd>
            <span>${escapeHtml(sc.desc)}</span>
          </div>
        `).join('')}
      </div>
    ` : '';

    const tipsHtml = Array.isArray(t.tips) && t.tips.length ? `
      <div class="vkd-guide-tips">
        <div class="vkd-guide-tips-title">💡 实用避坑小贴士</div>
        <ul>${t.tips.map(tip => `<li>${escapeHtml(tip)}</li>`).join('')}</ul>
      </div>
    ` : '';

    const actionsHtml = Array.isArray(t.actions) && t.actions.length ? `
      <div class="vkd-guide-actions">
        ${t.actions.map((act, idx) => `
          <button type="button" class="vkd-btn ${act.primary ? 'vkd-btn-primary' : 'vkd-btn-secondary'} vkd-btn-sm" data-guide-act-idx="${idx}">${escapeHtml(act.label)}</button>
        `).join('')}
      </div>
    ` : '';

    body.innerHTML = `
      <div class="vkd-guide-hero">
        <div class="vkd-guide-hero-title">${escapeHtml(t.icon)} ${escapeHtml(t.title)}</div>
        <div class="vkd-muted">${escapeHtml(t.subtitle)}</div>
      </div>
      ${t.recommend ? `<div class="vkd-guide-recommend"><strong>⭐ 小白推荐用法：</strong>${escapeHtml(t.recommend)}</div>` : ''}
      <div class="vkd-guide-steps">${stepsHtml}</div>
      ${shortcutsHtml}
      ${tipsHtml}
      ${actionsHtml}
    `;

    body.scrollTop = 0;
    body.querySelectorAll('[data-guide-act-idx]').forEach(btn => {
      btn.addEventListener('click', () => {
        const act = t.actions[Number(btn.dataset.guideActIdx)];
        if (!act) return;
        closeGuide();
        dispatchMenuAction(act.action, act.payload || {});
      });
    });
  }

  // ==================== 顶部应用菜单统一调度 ====================
  async function dispatchMenuAction(action, payload = {}) {
    switch (action) {
      case 'open-guide':
        openGuide(payload?.topic || 'overview');
        return;

      case 'switch-panel':
        if (payload?.panel) B.switchMainPanel(payload.panel);
        return;

      case 'open-tools-pro':
        window.DownloaderPro?.setUiMode?.('pro');
        B.switchMainPanel('tools');
        return;

      case 'open-recorder':
        B.switchMainPanel('recorder');
        $('rec-tab-record')?.click();
        return;

      case 'set-ui-mode':
        if (payload?.mode === 'simple' || payload?.mode === 'pro') {
          const cur = window.DownloaderPro?.getState?.()?.uiMode;
          if (cur !== payload.mode) $('dl-ui-mode-toggle')?.click();
        }
        return;

      case 'paste-and-analyze':
        B.switchMainPanel('download');
        $('dl-btn-paste')?.click();
        return;

      case 'clear-url-input': {
        const input = $('dl-url-input');
        if (input) { input.value = ''; input.focus(); }
        return;
      }

      case 'import-url-list': {
        const files = await window.electronAPI?.selectFiles?.({
          title: '选择批量链接清单文件 (.txt / .csv)',
          multiple: false,
          filters: [{ name: '文本清单', extensions: ['txt', 'csv', 'm3u', 'm3u8'] }],
        });
        if (!files || !files[0]) return;
        const text = window.electronAPI?.readFileText?.(files[0]);
        if (!text) { toast('读取链接清单失败，请检查文件大小与格式', 'warning'); return; }
        const urls = B.extractUrls(text);
        if (!urls.length) { toast('文件中未找到有效的 http/https 视频链接', 'warning'); return; }
        B.switchMainPanel('download');
        const input = $('dl-url-input');
        if (input) {
          input.value = [...new Set(urls)].join('\n');
          B.handleAnalyzeOrInstant(false);
        }
        return;
      }

      case 'pick-compress-videos': {
        const files = await window.electronAPI?.selectFiles?.({
          title: '选择要智能压缩的视频文件',
          multiple: true,
          filters: [{ name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'flv', 'ts', 'wmv'] }],
        });
        if (files && files.length) {
          B.switchMainPanel('compress');
          B.enqueueCompressFiles?.(files);
        }
        return;
      }

      case 'pick-editor-video': {
        const files = await window.electronAPI?.selectFiles?.({
          title: '选择要快编的视频文件',
          multiple: false,
          filters: [{ name: '视频文件', extensions: ['mp4', 'mkv', 'mov', 'webm', 'avi', 'm4v', 'wmv'] }],
        });
        if (files && files[0]) window._vkdOpenQuickEditor?.(files[0]);
        return;
      }

      case 'open-settings': {
        B.openDrawer?.();
        const focus = payload?.focus || '';
        setTimeout(() => {
          const targetId = focus === 'login' ? 'set-login-browser-bar'
            : focus === 'proxy' ? 'set-proxy-mode'
            : focus === 'engine' ? 'set-engine-update'
            : '';
          if (targetId) $(targetId)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        }, 120);
        return;
      }

      case 'run-diagnostics':
        B.openDrawer?.();
        setTimeout(() => $('set-run-diag')?.click(), 160);
        return;

      case 'update-engine':
        B.openDrawer?.();
        setTimeout(() => {
          $('set-engine-update')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          $('set-engine-update')?.click();
        }, 160);
        return;

      case 'check-app-update':
        B.openDrawer?.();
        setTimeout(() => {
          $('set-app-update-check')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          $('set-app-update-check')?.click();
        }, 160);
        return;

      case 'clean-temps':
        B.openDrawer?.();
        setTimeout(() => {
          $('set-clean-temps')?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
          $('set-clean-temps')?.click();
        }, 160);
        return;

      case 'create-desktop-shortcut':
        $('set-create-shortcut')?.click();
        return;

      default:
        return;
    }
  }

  function boot() {
    $('dl-open-guide')?.addEventListener('click', () => openGuide('overview'));
    $('guide-btn-close')?.addEventListener('click', closeGuide);
    $('dl-guide-backdrop')?.addEventListener('click', (e) => {
      if (e.target === $('dl-guide-backdrop')) closeGuide();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'F1') {
        e.preventDefault();
        openGuide('overview');
      } else if (e.key === 'Escape' && $('dl-guide-backdrop')?.style.display === 'flex') {
        closeGuide();
      }
    });
    window.electronAPI?.onMenuAction?.((msg) => {
      if (msg && msg.action) dispatchMenuAction(msg.action, msg.payload || {});
    });
  }

  window._vkdOpenGuide = openGuide;
  window._vkdCloseGuide = closeGuide;
  window._vkdGuideTopics = GUIDE_TOPICS.map(t => t.id);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
