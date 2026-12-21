'use strict';
/**
 * 录屏暂存恢复 + 录后快编端到端实测套件（使用真实内置 FFmpeg 9.1）
 * 覆盖：
 *  1) 时间轴区间保留与删减映射纯函数（computeKeepSegments / mapIntervalToKeptTimeline）
 *  2) 合成 5 秒含音轨测试视频 → 端到端实测：首尾裁剪 + 删除中间段 + 高斯模糊 + 像素马赛克 +
 *     平滑局部缩放 (zoompan) + 透明 PNG 标注叠加 + 片头标题页拼接 → 导出高清 MP4 并用 ffprobe 校验时长/音画轨
 *  3) 省流极小 MP4（mp4_compact）导出校验
 *  4) 两遍调色板高清动图 GIF 导出校验（验证 GIF89a 文件头）
 *  5) 纯音频 MP3 导出校验
 *  6) screenRecorder 增量分片暂存 + 异常中断一键恢复为 MP4 + 历史记录 + 路径穿越/UNC 拦截
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const Module = require('node:module');

const repoRoot = path.resolve(__dirname, '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-qedit-test-'));
process.env.VIDEOKIT_DATA_DIR = path.join(tmpRoot, 'data');
fs.mkdirSync(process.env.VIDEOKIT_DATA_DIR, { recursive: true });

// 桩化 electron 模块（不启动 GUI）
const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') {
    return {
      app: { isPackaged: false, getPath: () => process.env.VIDEOKIT_DATA_DIR },
      shell: { openPath: async () => '' },
    };
  }
  return origLoad.apply(this, arguments);
};

// 纯 Node 生成最小合法 RGBA PNG（用于测试标注图层与标题页）
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makeSolidPngDataUrl(w, h, r, g, b, a) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rowLen = 1 + w * 4;
  const raw = Buffer.alloc(rowLen * h);
  for (let y = 0; y < h; y++) {
    const off = y * rowLen;
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      raw[off + 1 + x * 4] = r;
      raw[off + 1 + x * 4 + 1] = g;
      raw[off + 1 + x * 4 + 2] = b;
      raw[off + 1 + x * 4 + 3] = a;
    }
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return 'data:image/png;base64,' + png.toString('base64');
}

const ffmpegSvc = require(path.join(repoRoot, 'app', 'electron', 'services', 'ffmpeg.js'));
const editor = require(path.join(repoRoot, 'app', 'electron', 'services', 'quickVideoEditor.js'));
const recorder = require(path.join(repoRoot, 'app', 'electron', 'services', 'screenRecorder.js'));
const { probeVideo } = require(path.join(repoRoot, 'app', 'electron', 'services', 'videoCompressor.js'));

(async () => {
  try {
    // 1) 纯算法单元测试：多段删减与时间映射
    const keeps = editor.computeKeepSegments(10, 1, 9, [
      { start: 3, end: 4.5 },
      { start: 4.2, end: 5 }, // 重叠自动合并
      { start: 7, end: 8 },
    ]);
    assert.deepEqual(keeps, [
      { start: 1, end: 3 },
      { start: 5, end: 7 },
      { start: 8, end: 9 },
    ]);
    const mapped = editor.mapIntervalToKeptTimeline(2, 6, keeps, 0);
    assert.equal(mapped.length, 1);
    assert(Math.abs(mapped[0].start - 1) < 0.01 && Math.abs(mapped[0].end - 3) < 0.01, `unexpected mapped: ${JSON.stringify(mapped)}`);

    // 2) 生成 5 秒合成测试视频（640x360 @ 24fps + 440Hz 正弦音频）
    const ffBin = ffmpegSvc.resolveCommand('ffmpeg');
    const srcMp4 = path.join(tmpRoot, 'sample_rec.mp4');
    const gen = spawnSync(ffBin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      srcMp4,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(gen.status, 0, `生成测试视频失败: ${gen.stderr}`);

    const annPng = makeSolidPngDataUrl(64, 36, 239, 68, 68, 160);
    const titlePng = makeSolidPngDataUrl(64, 36, 30, 58, 138, 255);
    const outDir = path.join(tmpRoot, 'out');
    fs.mkdirSync(outDir, { recursive: true });

    // 3) 端到端全特效高清 MP4 导出（首尾裁剪 + 中间删段 + 高斯模糊 + 马赛克 + 平滑缩放 + PNG 标注 + 片头标题页）
    const mp4Res = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp4',
      trimStart: 0.3,
      trimEnd: 4.7,
      cutSegments: [{ start: 1.8, end: 2.8 }],
      blurs: [
        { x: 0.1, y: 0.1, w: 0.25, h: 0.2, style: 'blur', strength: 60, start: 0.3, end: 4.7 },
        { x: 0.6, y: 0.5, w: 0.25, h: 0.25, style: 'mosaic', strength: 70, start: 0.3, end: 4.7 },
      ],
      zooms: [
        { cx: 0.5, cy: 0.5, scale: 1.6, ease: 0.3, start: 0.4, end: 1.6 },
      ],
      annotationLayers: [
        { pngDataUrl: annPng, start: 0.5, end: 4.2 },
      ],
      titlePage: {
        enabled: true,
        position: 'start',
        duration: 1.5,
        pngDataUrl: titlePng,
      },
      useGpu: false,
    });
    assert(fs.existsSync(mp4Res.filepath), 'MP4 输出文件缺失');
    const mp4Meta = await probeVideo(mp4Res.filepath);
    assert.equal(mp4Meta.width, 640);
    assert.equal(mp4Meta.height, 360);
    assert.equal(mp4Meta.hasAudio, true, '导出 MP4 应保留音轨');
    // 保留 (4.7-0.3 - 1.0) = 3.4s + 片头 1.5s = 4.9s
    assert(Math.abs(mp4Meta.duration - 4.9) < 0.45, `导出时长异常: ${mp4Meta.duration}`);

    // 4) 省流极小 MP4 导出
    const compactRes = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp4_compact',
      trimStart: 0.5,
      trimEnd: 3.0,
      useGpu: false,
    });
    assert(fs.existsSync(compactRes.filepath) && compactRes.filesize > 1024);

    // 5) 两遍调色板高清动图 GIF 导出
    const gifRes = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'gif',
      trimStart: 0.5,
      trimEnd: 2.2,
      blurs: [{ x: 0.2, y: 0.2, w: 0.2, h: 0.2, style: 'mosaic', strength: 50, start: 0, end: 5 }],
      gifFps: 10,
      gifWidth: 320,
    });
    assert(fs.existsSync(gifRes.filepath) && gifRes.filesize > 512);
    const gifHead = fs.readFileSync(gifRes.filepath).subarray(0, 6).toString('ascii');
    assert(gifHead === 'GIF89a' || gifHead === 'GIF87a', `非法 GIF 头: ${gifHead}`);

    // 6) 纯音频 MP3 导出
    const mp3Res = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp3',
      trimStart: 0.5,
      trimEnd: 3.5,
      cutSegments: [{ start: 1.5, end: 2.5 }],
    });
    assert(fs.existsSync(mp3Res.filepath) && mp3Res.filesize > 1024);

    // 6.5) v3.3.0 商业级扩展：胶片缩略图条 + 内存流式真实音频波形 + PNG 截图 + 画面裁剪 + 聚光灯 + 1.5x 变速 + 人声变声 + BGM 配乐 + 9:16 竖屏
    const strip = await editor.extractFilmstrip(srcMp4, { count: 8, thumbHeight: 48 });
    assert(strip.frames.length >= 6 && strip.frames[0].dataUrl.startsWith('data:image/jpeg;base64,'), '胶片缩略图提取失败');
    const wave = await editor.extractAudioWaveform(srcMp4, { buckets: 120 });
    assert.equal(wave.hasAudio, true, '音频波形应识别到正弦音轨');
    assert.equal(wave.peaks.length, 120, '音频波形采样桶数量不匹配');
    assert(wave.peaks.some(p => p > 400), '音频波形峰值不应全为空');

    const snapRes = editor.saveSnapshotPng({ pngDataUrl: annPng, inputPath: srcMp4, outputDir: outDir });
    assert(fs.existsSync(snapRes.filepath) && snapRes.filesize > 64, '单帧 PNG 截图保存失败');

    // 6.55) 剪映式剃刀分段：第一段 0~1.5s 原速 + 第二段 1.5~2.5s 剪除 + 第三段 2.5~4.5s 2x 局部快进且静音 → 预期成品时长 1.5 + 1.0 = 2.5s
    const varClipRes = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp4',
      clips: [
        { start: 0, end: 1.5, speed: 1.0, muted: false, deleted: false },
        { start: 1.5, end: 2.5, speed: 1.0, muted: false, deleted: true },
        { start: 2.5, end: 4.5, speed: 2.0, muted: true, deleted: false },
      ],
      annotationLayers: [{ pngDataUrl: annPng, start: 2.5, end: 4.5 }],
      useGpu: false,
    });
    const varMeta = await probeVideo(varClipRes.filepath);
    assert(Math.abs(varMeta.duration - 2.5) < 0.4, `分段独立倍速导出时长异常: ${varMeta.duration}`);

    // 6.58) LosslessCut 同款纯剪辑无损流拷贝快速通道校验
    const losslessRes = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp4',
      trimStart: 0.5,
      trimEnd: 4.2,
      allowLosslessCopy: true,
    });
    assert.equal(losslessRes.lossless, true, '纯剪辑应走无损流拷贝快速通道');
    assert(fs.existsSync(losslessRes.filepath) && losslessRes.filesize > 1024, '无损秒导文件无效');

    const bgmWav = path.join(tmpRoot, 'bgm.wav');
    const genB = spawnSync(ffBin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=2',
      bgmWav,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(genB.status, 0);

    const proRes = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp4',
      trimStart: 0.2,
      trimEnd: 3.2,
      crop: { x: 0.05, y: 0.05, w: 0.8, h: 0.8 },
      spotlights: [{ x: 0.2, y: 0.2, w: 0.5, h: 0.5, dim: 0.6, start: 0.2, end: 3.2 }],
      playbackSpeed: 1.5,
      voicePreset: 'gentle_female',
      voiceOrigin: 'male',
      audioVolume: 1.1,
      audioFadeIn: 0.2,
      audioFadeOut: 0.2,
      bgmPath: bgmWav,
      bgmVolume: 0.2,
      outputPreset: 'vertical_9_16',
      useGpu: false,
    });
    assert(fs.existsSync(proRes.filepath), '竖屏全特效导出缺失');
    const proMeta = await probeVideo(proRes.filepath);
    assert.equal(proMeta.width, 1080);
    assert.equal(proMeta.height, 1920);
    assert.equal(proMeta.hasAudio, true);
    // 3.0s / 1.5x = 2.0s
    assert(Math.abs(proMeta.duration - 2.0) < 0.45, `1.5x 变速时长异常: ${proMeta.duration}`);

    // 6.6) 后期变声改用 Rubber Band 共振峰保持引擎：女→成熟男声纯音频导出时长必须不变
    const vf = editor.buildVoiceChangeFilters('mature_male', 'female', 48000);
    assert(vf.some(f => f.startsWith('rubberband=') && f.includes('formant=preserved')), '后期变声应使用 Rubber Band 共振峰保持');
    assert.deepEqual(editor.buildVoiceChangeFilters('none', 'male'), []);
    const voiceMp3 = await editor.exportEditedVideo({
      inputPath: srcMp4,
      outputDir: outDir,
      exportMode: 'mp3',
      trimStart: 0.5,
      trimEnd: 4.5,
      voicePreset: 'mature_male',
      voiceOrigin: 'female',
    });
    const probeBin = ffmpegSvc.resolveCommand('ffprobe');
    const durRes = spawnSync(probeBin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', voiceMp3.filepath], { encoding: 'utf8', windowsHide: true });
    const voiceDur = parseFloat(String(durRes.stdout).trim());
    assert(Math.abs(voiceDur - 4.0) < 0.3, `变声后音频时长异常: ${voiceDur}`);

    // 7) screenRecorder 分片流式写入 + 中断恢复为完整 MP4
    const sampleWebm = path.join(tmpRoot, 'chunk_src.webm');
    const genW = spawnSync(ffBin, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15:duration=2',
      '-c:v', 'libvpx', '-b:v', '400k',
      sampleWebm,
    ], { encoding: 'utf8', windowsHide: true });
    assert.equal(genW.status, 0, `生成 WebM 测试样本失败: ${genW.stderr}`);

    const webmBuf = fs.readFileSync(sampleWebm);
    const stSess = recorder.startStagingSession({ outputDir: outDir, fps: 15, quality: 'compact', modeLabel: '单元测试录屏' });
    await recorder.appendStagingChunk(stSess.sessionId, webmBuf.subarray(0, Math.floor(webmBuf.length / 2)));
    await recorder.appendStagingChunk(stSess.sessionId, webmBuf.subarray(Math.floor(webmBuf.length / 2)));
    const finRes = await recorder.finalizeStagingSession(stSess.sessionId);
    assert(fs.existsSync(finRes.filepath) && finRes.filesize > 1024, 'finalize 应产出完整 MP4');
    const hist = recorder.listRecentRecordings();
    assert(hist.some(h => h.filepath === finRes.filepath), '历史记录应包含刚完成的录屏');

    // 模拟崩溃残留分片 → 探测并一键恢复
    const crashId = 'rec_crash_test_99';
    fs.writeFileSync(path.join(recorder.getStagingDir(), `${crashId}.webm`), webmBuf);
    fs.writeFileSync(path.join(recorder.getStagingDir(), `${crashId}.meta.json`), JSON.stringify({ sessionId: crashId, outputDir: outDir, fps: 15, modeLabel: '崩溃模拟' }));
    const recovList = recorder.listRecoverableSessions();
    assert(recovList.some(r => r.sessionId === crashId), '应检测到未完成的崩溃录屏');
    const recovRes = await recorder.recoverStagingSession(crashId);
    assert(fs.existsSync(recovRes.filepath) && recovRes.recovered === true, '崩溃录屏应成功恢复封装为 MP4');

    // 8) 安全边界校验：非法会话 ID、非法 PNG、UNC 路径拒绝
    assert.throws(() => recorder.assertValidSessionId('../evil'), /无效/);
    assert.throws(() => editor.decodePngDataUrl('data:text/html,<script>alert(1)</script>'), /无效/);
    await assert.rejects(() => editor.exportEditedVideo({ inputPath: '\\\\evil.host\\share\\a.mp4' }), /UNC|设备/);

    console.log(
      `test-quick-editor: ok (MP4全特效 ${mp4Meta.duration.toFixed(2)}s/${Math.round(mp4Res.filesize / 1024)}KB, ` +
      `省流MP4 ${Math.round(compactRes.filesize / 1024)}KB, GIF ${Math.round(gifRes.filesize / 1024)}KB, ` +
      `MP3 ${Math.round(mp3Res.filesize / 1024)}KB, 崩溃恢复MP4 ${Math.round(recovRes.filesize / 1024)}KB)`
    );
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { }
  }
})().catch(err => {
  console.error(err);
  process.exit(1);
});
