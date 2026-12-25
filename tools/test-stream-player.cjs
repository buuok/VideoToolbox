'use strict';
/**
 * 在线流媒体播放器单元测试与安全回归（零外部依赖，仅使用 127.0.0.1 临时模拟媒体服务器）
 * 验证：
 * - YouTube DASH 1080p/4K 音画双轨选择 + 原声优先避 AI 配音
 * - Facebook 合并流（含 vcodec/acodec 未标情形）与 HLS (.m3u8) 兜底
 * - 字幕提取与中英排序 + 不安全字幕 URL 过滤
 * - YouTube googlevideo 6MB 分块 Range 计算
 * - SSRF 防护（回环/私网/IPv6/凭证/file://）、CRLF Header 净化、Cookie 域隔离
 * - stream-media:// 端到端 Range 206 拖动、HEAD、字幕、Token 鉴权、会话注销与重定向 SSRF 拦截
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const Module = require('node:module');

const repoRoot = path.resolve(__dirname, '..');

// 桩化 electron 以便在纯 Node.js 环境运行
const origLoad = Module._load;
Module._load = function (req) {
  if (req === 'electron') {
    return {
      app: { isPackaged: false, getPath: () => process.cwd() },
      safeStorage: { isEncryptionAvailable: () => false },
    };
  }
  return origLoad.apply(this, arguments);
};

const sp = require(path.join(repoRoot, 'app', 'electron', 'services', 'streamPlayer.js'));

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`  FAIL  ${name}: ${err.stack || err.message}`);
  }
}

(async () => {
  console.log('Running streamPlayer unit & security tests...');

  await test('selectStreamFormats: YouTube 1080p/4K DASH picks dual-track H.264/VP9 + original audio (avoids AI dubbed)', () => {
    const info = {
      formats: [
        { format_id: 'sb0', ext: 'mhtml', protocol: 'mhtml', vcodec: 'none', acodec: 'none', url: 'https://i.ytimg.com/sb.mhtml' },
        { format_id: '18', ext: 'mp4', protocol: 'https', width: 640, height: 360, vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/v18' },
        { format_id: '137', ext: 'mp4', protocol: 'https', width: 1920, height: 1080, fps: 30, vcodec: 'avc1.640028', acodec: 'none', filesize: 45_000_000, url: 'https://rr1.googlevideo.com/v137' },
        { format_id: '313', ext: 'webm', protocol: 'https', width: 3840, height: 2160, fps: 30, vcodec: 'vp9', acodec: 'none', url: 'https://rr1.googlevideo.com/v313' },
        { format_id: '140-dub', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, audio_channels: 2, language: 'en', format_note: 'English (auto-dubbed)', url: 'https://rr1.googlevideo.com/a140dub' },
        { format_id: '258-orig', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 384, audio_channels: 6, language: 'zh', format_note: 'Chinese (original)', language_preference: 10, url: 'https://rr1.googlevideo.com/a258orig' },
        { format_id: '140-orig', ext: 'm4a', protocol: 'https', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, audio_channels: 2, language: 'zh', format_note: 'Chinese (original)', language_preference: 10, url: 'https://rr1.googlevideo.com/a140orig' },
      ],
    };
    const autoSel = sp.selectStreamFormats(info, { quality: 'auto', audioLang: 'original' });
    assert.equal(autoSel.mode, 'dual');
    assert.equal(autoSel.quality, '1080p');
    assert.equal(autoSel.video.formatId, '137');
    assert.equal(autoSel.audio.formatId, '140-orig');
    assert.deepEqual(autoSel.availableQualities, ['2160p', '1080p', '360p']);

    const sel4k = sp.selectStreamFormats(info, { quality: '2160p', audioFormatId: '140-dub' });
    assert.equal(sel4k.mode, 'dual');
    assert.equal(sel4k.quality, '2160p');
    assert.equal(sel4k.video.formatId, '313');
    assert.equal(sel4k.audio.formatId, '140-dub');
  });

  await test('selectStreamFormats: Facebook combined HD/SD MP4 (undefined codecs) picks single stream', () => {
    const info = {
      formats: [
        { format_id: 'sd', ext: 'mp4', protocol: 'https', width: 640, height: 360, url: 'https://video.xx.fbcdn.net/sd.mp4' },
        { format_id: 'hd', ext: 'mp4', protocol: 'https', width: 1280, height: 720, url: 'https://video.xx.fbcdn.net/hd.mp4' },
      ],
    };
    const sel = sp.selectStreamFormats(info, { quality: 'auto' });
    assert.equal(sel.mode, 'single');
    assert.equal(sel.quality, '720p');
    assert.equal(sel.video.formatId, 'hd');
    assert.equal(sel.audio, null);
  });

  await test('selectStreamFormats: vertical 1080x1920 Shorts/Reels classified as 1080p and HLS fallback works', () => {
    const vert = sp.selectStreamFormats({
      formats: [
        { format_id: 'ig_mp4', ext: 'mp4', protocol: 'https', width: 1080, height: 1920, vcodec: 'avc1', acodec: 'mp4a', url: 'https://scontent.cdninstagram.com/reel.mp4' },
      ],
    });
    assert.equal(vert.mode, 'single');
    assert.equal(vert.quality, '1080p');

    const hlsOnly = sp.selectStreamFormats({
      formats: [
        { format_id: 'hls_720', ext: 'mp4', protocol: 'm3u8_native', width: 1280, height: 720, vcodec: 'avc1', acodec: 'mp4a', url: 'https://manifest.example.com/live.m3u8' },
      ],
    });
    assert.equal(hlsOnly.mode, 'hls_remux');
    assert.equal(hlsOnly.quality, '720p');
  });

  await test('selectStreamFormats: YouTube SABR / web_embedded (360p direct + 720p/1080p muxed HLS) unlocks 1080p/720p instead of locking to 360p', () => {
    const sabrInfo = {
      formats: [
        { format_id: '18', ext: 'mp4', protocol: 'https', width: 640, height: 360, vcodec: 'avc1.42001E', acodec: 'mp4a.40.2', url: 'https://rr1.googlevideo.com/v18' },
        { format_id: '95', ext: 'mp4', protocol: 'm3u8_native', width: 1280, height: 720, vcodec: 'avc1.4D401F', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/95.m3u8' },
        { format_id: '96', ext: 'mp4', protocol: 'm3u8_native', width: 1920, height: 1080, vcodec: 'avc1.640028', acodec: 'mp4a.40.2', url: 'https://manifest.googlevideo.com/96.m3u8' },
        // 无音轨的纯画面 HLS 在存在含音轨 HLS 时不得被误选导致无声
        { format_id: '620', ext: 'mp4', protocol: 'm3u8_native', width: 2560, height: 1440, vcodec: 'vp09.00.50.08', acodec: 'none', url: 'https://manifest.googlevideo.com/620_mute.m3u8' },
      ],
    };
    const autoSel = sp.selectStreamFormats(sabrInfo, { quality: 'auto' });
    assert.deepEqual(autoSel.availableQualities, ['1080p', '720p', '360p']);
    assert.equal(autoSel.mode, 'hls_remux');
    assert.equal(autoSel.quality, '1080p');
    assert.equal(autoSel.video.formatId, '96');

    const sel720 = sp.selectStreamFormats(sabrInfo, { quality: '720p' });
    assert.equal(sel720.mode, 'hls_remux');
    assert.equal(sel720.quality, '720p');
    assert.equal(sel720.video.formatId, '95');

    // 用户手动切 360p 时仍优先走零开销单流直放
    const sel360 = sp.selectStreamFormats(sabrInfo, { quality: '360p' });
    assert.equal(sel360.mode, 'single');
    assert.equal(sel360.quality, '360p');
    assert.equal(sel360.video.formatId, '18');
  });

  await test('extractPlayableSubtitles: prioritizes manual Chinese/English VTT and drops unsafe URLs', () => {
    const subs = sp.extractPlayableSubtitles({
      subtitles: {
        en: [{ ext: 'vtt', url: 'https://www.youtube.com/api/timedtext?lang=en&fmt=vtt' }],
        'zh-Hans': [{ ext: 'vtt', url: 'https://www.youtube.com/api/timedtext?lang=zh-Hans&fmt=vtt' }],
        evil: [{ ext: 'vtt', url: 'http://127.0.0.1:8080/evil.vtt' }],
      },
      automatic_captions: {
        es: [{ ext: 'vtt', url: 'https://www.youtube.com/api/timedtext?lang=es&fmt=vtt' }],
      },
    });
    assert.equal(subs.length, 3);
    assert.equal(subs[0].lang, 'zh-Hans');
    assert.equal(subs[1].lang, 'en');
    assert.equal(subs[2].auto, true);
  });

  await test('parseSubtitleCues & resolveSessionSubtitle: cleans YouTube karaoke/rollup VTT, JSON3, rejects HTML 429, and auto-fallbacks on 429', async () => {
    const karaokeVtt = [
      'WEBVTT',
      'Kind: captions',
      'Language: zh',
      '',
      '00:00:01.000 --> 00:00:03.500 align:start position:0%',
      '第一句<00:00:01.500><c>测试</c><00:00:02.100><c>字幕</c>',
      '',
      '00:00:03.490 --> 00:00:03.500 align:start position:0%',
      '第一句测试字幕',
      '',
      '00:00:03.500 --> 00:00:06.200 align:start position:0%',
      '第一句测试字幕',
      '第二句紧接着出现',
    ].join('\n');
    const cues = sp.parseSubtitleCues(karaokeVtt, 'vtt');
    assert.equal(cues.length, 2);
    assert.equal(cues[0].text, '第一句测试字幕');
    assert.equal(cues[1].text, '第二句紧接着出现');

    const json3Cues = sp.parseSubtitleCues(JSON.stringify({
      events: [
        { tStartMs: 500, dDurationMs: 1800, segs: [{ utf8: 'Hello ' }, { utf8: '<b>World</b>' }] },
      ],
    }), 'json3');
    assert.equal(json3Cues.length, 1);
    assert.equal(json3Cues[0].text, 'Hello World');
    assert.equal(sp.parseSubtitleCues('<html><title>Sorry...</title></html>', 'vtt').length, 0);

    // 模拟 auto_zh-hans (tlang=zh-Hans) 返回 429，自动无感降级到同语系 sub_zh（中文原版）
    const subSrv = http.createServer((req, res) => {
      if (req.url === '/auto_zh_hans.vtt') {
        res.writeHead(429, { 'Content-Type': 'text/html' });
        res.end('<html><title>Sorry...</title></html>');
        return;
      }
      if (req.url === '/man_zh.vtt') {
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(karaokeVtt);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(r => subSrv.listen(0, '127.0.0.1', r));
    const port = subSrv.address().port;
    try {
      const tok = sp.createSessionForTest({
        video: { url: `http://127.0.0.1:${port}/v.mp4`, mime: 'video/mp4', headers: {} },
        subtitles: [
          { id: 'sub_zh', lang: 'zh', baseLang: 'zh', label: '中文（原版）', auto: false, isTranslated: false, ext: 'vtt', url: `http://127.0.0.1:${port}/man_zh.vtt`, headers: {} },
          { id: 'auto_zh-hans', lang: 'zh-Hans', baseLang: 'zh', label: '简体中文（自动）', auto: true, isTranslated: true, ext: 'vtt', url: `http://127.0.0.1:${port}/auto_zh_hans.vtt`, headers: {} },
        ],
        allowPrivateTargets: true,
      });
      const fallbackRes = await sp.resolveSessionSubtitle(tok, 'auto_zh-hans');
      assert.equal(fallbackRes.id, 'sub_zh');
      assert.equal(fallbackRes.cues.length, 2);
      assert(fallbackRes.fallback_notice.includes('中文（原版）'));
      sp.closeSession(tok);
    } finally {
      await new Promise(r => subSrv.close(r));
    }
  });

  await test('security: assertSafeStreamUrl & sanitizeUpstreamHeaders block SSRF, credentials, CRLF & hop-by-hop', () => {
    assert.throws(() => sp.assertSafeStreamUrl('file:///C:/Windows/win.ini'), /拒绝/);
    assert.throws(() => sp.assertSafeStreamUrl('javascript:alert(1)'), /拒绝/);
    assert.throws(() => sp.assertSafeStreamUrl('http://127.0.0.1:8080/v.mp4'), /私有/);
    assert.throws(() => sp.assertSafeStreamUrl('http://192.168.1.5/v.mp4'), /私有/);
    assert.throws(() => sp.assertSafeStreamUrl('https://[::1]/v.mp4'), /私有/);
    assert.throws(() => sp.assertSafeStreamUrl('https://[::ffff:127.0.0.1]/v.mp4'), /私有/);
    assert.throws(() => sp.assertSafeStreamUrl('https://user:pass@example.com/v.mp4'), /凭据/);
    assert.equal(sp.assertSafeStreamUrl('https://rr1.googlevideo.com/videoplayback').hostname, 'rr1.googlevideo.com');

    const hdr = sp.sanitizeUpstreamHeaders({
      'User-Agent': 'Chrome\r\nX-Injected: evil',
      'Referer': 'https://www.youtube.com/',
      'Cookie': 'secret=1',
      'Host': 'evil.host',
      'Proxy-Authorization': 'Basic abc',
    });
    assert.equal(hdr['User-Agent'], 'ChromeX-Injected: evil');
    assert.equal(hdr.Referer, 'https://www.youtube.com/');
    assert.equal(hdr.Cookie, undefined);
    assert.equal(hdr.Host, undefined);
    assert.equal(hdr['Proxy-Authorization'], undefined);
  });

  await test('cookies & range: Netscape domain matching + strict Range passthrough validation', () => {
    const ck = sp.parseNetscapeCookies([
      '# Netscape HTTP Cookie File',
      '.youtube.com\tTRUE\t/\tTRUE\t4102444800\tSID\tabc123',
      '.instagram.com\tTRUE\t/\tTRUE\t4102444800\tsessionid\tig_secret',
      '.youtube.com\tTRUE\t/\tTRUE\t1000\tEXPIRED\told',
    ].join('\n'));
    assert.equal(sp.buildCookieHeaderForUrl(ck, new URL('https://www.youtube.com/watch')), 'SID=abc123');
    assert.equal(sp.buildCookieHeaderForUrl(ck, new URL('http://www.youtube.com/watch')), ''); // secure cookie blocked on http
    assert.equal(sp.buildCookieHeaderForUrl(ck, new URL('https://evil.example/')), '');

    const ytRange = sp.computeUpstreamRange('bytes=0-');
    assert.equal(ytRange.invalid, false);
    assert.equal(ytRange.header, 'bytes=0-');
    const exactRange = sp.computeUpstreamRange('bytes=1024-2047');
    assert.equal(exactRange.invalid, false);
    assert.equal(exactRange.header, 'bytes=1024-2047');
    assert.equal(sp.computeUpstreamRange('bytes=abc-def').invalid, true);
  });

  await test('handleStreamRequest: end-to-end 200/206 Range seek, HEAD, VTT, token rejection & redirect SSRF block', async () => {
    const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz');
    const vttText = 'WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello Stream\n';

    const server = http.createServer((req, res) => {
      if (req.url === '/video.mp4') {
        const range = req.headers.range;
        if (range) {
          const m = /^bytes=(\d+)-(\d*)$/.exec(range);
          const start = Number(m[1]);
          const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
          const slice = payload.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${payload.length}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(req.method === 'HEAD' ? undefined : slice);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(payload.length), 'Accept-Ranges': 'bytes' });
        res.end(req.method === 'HEAD' ? undefined : payload);
        return;
      }
      if (req.url === '/sub.vtt') {
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(vttText);
        return;
      }
      if (req.url === '/redir-ssrf') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/secret' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
      // 1) 非法 Token / 协议拒绝
      const badTok = await sp.handleStreamRequest(new Request('stream-media://play/not-a-valid-token/video'));
      assert.equal(badTok.status, 403);
      const missTok = await sp.handleStreamRequest(new Request(`stream-media://play/${'a'.repeat(48)}/video`));
      assert.equal(missTok.status, 404);

      // 2) 合法会话（仅测试允许回环上游）
      const token = sp.createSessionForTest({
        video: { url: `http://127.0.0.1:${port}/video.mp4`, mime: 'video/mp4', headers: {}, filesize: payload.length },
        audio: { url: `http://127.0.0.1:${port}/video.mp4`, mime: 'audio/mp4', headers: {}, filesize: payload.length },
        subtitles: [{ id: 'sub_en', lang: 'en', label: '英语', auto: false, url: `http://127.0.0.1:${port}/sub.vtt`, headers: {} }],
        allowPrivateTargets: true,
      });

      const fullRes = await sp.handleStreamRequest(new Request(`stream-media://play/${token}/video`));
      assert.equal(fullRes.status, 200);
      assert.equal(await fullRes.text(), payload.toString());

      const rangeRes = await sp.handleStreamRequest(new Request(`stream-media://play/${token}/video`, {
        headers: { Range: 'bytes=10-25' },
      }));
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.headers.get('content-range'), `bytes 10-25/${payload.length}`);
      assert.equal(await rangeRes.text(), 'ABCDEFGHIJKLMNOP');

      const headRes = await sp.handleStreamRequest(new Request(`stream-media://play/${token}/audio`, { method: 'HEAD' }));
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('content-length'), String(payload.length));

      const subRes = await sp.handleStreamRequest(new Request(`stream-media://play/${token}/sub/sub_en`));
      assert.equal(subRes.status, 200);
      assert((await subRes.text()).includes('Hello Stream'));

      // 2.5) 透明多块拼接流测试（模拟 YouTube 8MB/2MB 避限速分块：16 字节/块拼满整个 62 字节流，返回完整 Content-Range）
      const stitchedToken = sp.createSessionForTest({
        video: { url: `http://127.0.0.1:${port}/video.mp4`, mime: 'video/mp4', headers: {}, filesize: payload.length, forceChunkSize: 16 },
        allowPrivateTargets: true,
      });
      const stitchFull = await sp.handleStreamRequest(new Request(`stream-media://play/${stitchedToken}/video`, {
        headers: { Range: 'bytes=0-' },
      }));
      assert.equal(stitchFull.status, 206);
      assert.equal(stitchFull.headers.get('content-range'), `bytes 0-${payload.length - 1}/${payload.length}`);
      assert.equal(stitchFull.headers.get('content-length'), String(payload.length));
      assert.equal(await stitchFull.text(), payload.toString());

      const stitchMid = await sp.handleStreamRequest(new Request(`stream-media://play/${stitchedToken}/video`, {
        headers: { Range: 'bytes=10-' },
      }));
      assert.equal(stitchMid.status, 206);
      assert.equal(stitchMid.headers.get('content-range'), `bytes 10-${payload.length - 1}/${payload.length}`);
      assert.equal(await stitchMid.text(), payload.subarray(10).toString());
      sp.closeSession(stitchedToken);

      // 3) 关闭会话后立刻 404
      assert.equal(sp.closeSession(token).closed, true);
      const afterClose = await sp.handleStreamRequest(new Request(`stream-media://play/${token}/video`));
      assert.equal(afterClose.status, 404);

      // 4) 生产模式 allowPrivateTargets=false 必须拦截指向 127.0.0.1 的媒体请求
      const ssrfTok = sp.createSessionForTest({
        video: { url: `http://127.0.0.1:${port}/video.mp4`, mime: 'video/mp4', headers: {} },
        allowPrivateTargets: false,
      });
      const ssrfRes = await sp.handleStreamRequest(new Request(`stream-media://play/${ssrfTok}/video`));
      assert.equal(ssrfRes.status, 502);
      sp.closeSession(ssrfTok);
    } finally {
      sp.closeAllSessions();
      await new Promise(r => server.close(r));
    }
  });

  await test('selectStreamFormats & handleStreamRequest: YouTube post_live dash_segments fMP4 stitching, indeterminate moov patch & ?start= offset seek', async () => {
    // 1) 未开播预约直播直接给出清晰中文提示
    assert.throws(() => sp.selectStreamFormats({ live_status: 'is_upcoming', formats: [] }), /尚未开播/);

    // 2) YouTube post_live 全 http_dash_segments 流选出 1080p 双轨分片模式
    const postLiveInfo = {
      live_status: 'post_live',
      duration: 15,
      formats: [
        {
          format_id: '134', ext: 'mp4', protocol: 'http_dash_segments', width: 640, height: 360, vcodec: 'avc1.4D401E', acodec: 'none',
          fragments: [{ url: 'https://rr1.googlevideo.com/v134?sq=0' }, { url: 'https://rr1.googlevideo.com/v134?sq=1' }, { url: 'https://rr1.googlevideo.com/v134?sq=2' }],
        },
        {
          format_id: '299', ext: 'mp4', protocol: 'http_dash_segments', width: 1920, height: 1080, fps: 60, vcodec: 'avc1.64002A', acodec: 'none',
          fragments: [{ url: 'https://rr1.googlevideo.com/v299?sq=0' }, { url: 'https://rr1.googlevideo.com/v299?sq=1' }, { url: 'https://rr1.googlevideo.com/v299?sq=2' }],
        },
        {
          format_id: '140', ext: 'm4a', protocol: 'http_dash_segments', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128,
          fragments: [{ url: 'https://rr1.googlevideo.com/a140?sq=0' }, { url: 'https://rr1.googlevideo.com/a140?sq=1' }, { url: 'https://rr1.googlevideo.com/a140?sq=2' }],
        },
      ],
    };
    const sel = sp.selectStreamFormats(postLiveInfo, { quality: 'auto' });
    assert.equal(sel.mode, 'dash_segments');
    assert.equal(sel.quality, '1080p');
    assert.deepEqual(sel.availableQualities, ['1080p', '360p']);
    assert.equal(sel.video.fragments.length, 3);
    assert.equal(sel.audio.fragments.length, 3);
    assert.equal(sel.video.targetDuration, 5);

    // 3) 构造真实 MP4 Box 树测试流拼接、moov 单片时长清零与 tfdt 相对起点归零
    const box = (type, payload) => {
      const b = Buffer.alloc(8 + payload.length);
      b.writeUInt32BE(b.length, 0);
      b.write(type, 4, 4, 'ascii');
      payload.copy(b, 8);
      return b;
    };
    const makeSelfContainedFrag = (seq, tfdtVal, sampleText) => {
      const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00'));
      const mvhdPayload = Buffer.alloc(20); // ver=0, mvhd total size=28, duration at box_off+24 => payload_off+16
      mvhdPayload.writeUInt32BE(5000, 16);
      const mehdPayload = Buffer.alloc(8); // ver=0, fragment_duration=5000
      mehdPayload.writeUInt32BE(5000, 4);
      const tkhdPayload = Buffer.alloc(24); // ver=0, tkhd total size=32, duration at box_off+28 => payload_off+20
      tkhdPayload.writeUInt32BE(5000, 20);
      const mdhdPayload = Buffer.alloc(20); // ver=0, mdhd total size=28, duration at box_off+24 => payload_off+16
      mdhdPayload.writeUInt32BE(5000, 16);
      const moov = box('moov', Buffer.concat([
        box('mvhd', mvhdPayload),
        box('mvex', box('mehd', mehdPayload)),
        box('trak', Buffer.concat([box('tkhd', tkhdPayload), box('mdia', box('mdhd', mdhdPayload))])),
      ]));
      const emsg = box('emsg', Buffer.from('event-meta'));
      const mfhdPayload = Buffer.alloc(8);
      mfhdPayload.writeUInt32BE(seq, 4);
      const tfdtPayload = Buffer.alloc(12); // ver=1 (64-bit baseMediaDecodeTime)
      tfdtPayload[0] = 1;
      tfdtPayload.writeBigUInt64BE(BigInt(tfdtVal), 4);
      const moof = box('moof', Buffer.concat([
        box('mfhd', mfhdPayload),
        box('traf', box('tfdt', tfdtPayload)),
      ]));
      const mdat = box('mdat', Buffer.from(sampleText, 'utf8'));
      return Buffer.concat([ftyp, moov, emsg, moof, mdat]);
    };

    const fragsData = [
      makeSelfContainedFrag(10, 0, 'FRAG0'),
      makeSelfContainedFrag(11, 5000, 'FRAG1'),
      makeSelfContainedFrag(12, 10000, 'FRAG2'),
    ];
    const dashSrv = http.createServer((req, res) => {
      const m = /^\/frag\/(\d+)$/.exec(req.url || '');
      if (m && fragsData[Number(m[1])]) {
        const b = fragsData[Number(m[1])];
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(b.length) });
        res.end(b);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise(r => dashSrv.listen(0, '127.0.0.1', r));
    const dPort = dashSrv.address().port;

    const parseBoxes = (buf) => {
      const list = [];
      let off = 0;
      while (off + 8 <= buf.length) {
        const sz = buf.readUInt32BE(off);
        const tp = buf.subarray(off + 4, off + 8).toString('ascii');
        list.push({ type: tp, size: sz, body: buf.subarray(off + 8, off + sz), raw: buf.subarray(off, off + sz) });
        off += sz;
      }
      return list;
    };

    try {
      const fragUrls = [0, 1, 2].map(i => `http://127.0.0.1:${dPort}/frag/${i}`);
      const tok = sp.createSessionForTest({
        mode: 'dash_segments',
        video: { url: fragUrls[0], fragments: fragUrls, targetDuration: 5, mime: 'video/mp4', headers: {} },
        audio: { url: fragUrls[0], fragments: fragUrls, targetDuration: 5, mime: 'audio/mp4', headers: {} },
        allowPrivateTargets: true,
      });

      // A) 从头播放：仅出现 1 次 ftyp+moov，0 次 emsg，3 个 moof+mdat，mvhd duration 清零，mehd 变 free
      const fullResp = await sp.handleStreamRequest(new Request(`stream-media://play/${tok}/video`));
      assert.equal(fullResp.status, 200);
      const fullBuf = Buffer.from(await fullResp.arrayBuffer());
      const topFull = parseBoxes(fullBuf);
      assert.deepEqual(topFull.map(b => b.type), ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat', 'moof', 'mdat']);
      const moovChildren = parseBoxes(topFull[1].body);
      assert.equal(moovChildren.find(b => b.type === 'mvhd').body.readUInt32BE(16), 0, 'mvhd duration 必须清零防 5 秒停播');
      const mvexChildren = parseBoxes(moovChildren.find(b => b.type === 'mvex').body);
      assert.equal(mvexChildren[0].type, 'free', 'mehd 必须转为 free');

      // B) 拖动到 ?start=5.4（命中第 2 片 sq=1）：仅拉取 FRAG1+FRAG2，且首片 tfdt 从 5000 归零为 0、次片为 5000
      const seekResp = await sp.handleStreamRequest(new Request(`stream-media://play/${tok}/video?start=5.4`));
      assert.equal(seekResp.status, 200);
      const seekBuf = Buffer.from(await seekResp.arrayBuffer());
      const topSeek = parseBoxes(seekBuf);
      assert.deepEqual(topSeek.map(b => b.type), ['ftyp', 'moov', 'moof', 'mdat', 'moof', 'mdat']);
      assert.equal(topSeek[3].body.toString('utf8'), 'FRAG1');
      assert.equal(topSeek[5].body.toString('utf8'), 'FRAG2');
      const readTfdt = (moofBox) => {
        const traf = parseBoxes(moofBox.body).find(b => b.type === 'traf');
        const tfdt = parseBoxes(traf.body).find(b => b.type === 'tfdt');
        return Number(tfdt.body.readBigUInt64BE(4));
      };
      assert.equal(readTfdt(topSeek[2]), 0, 'seek 后首个 moof tfdt 必须归零');
      assert.equal(readTfdt(topSeek[4]), 5000, '后续分片 tfdt 必须保持平滑递增');
      sp.closeSession(tok);
    } finally {
      await new Promise(r => dashSrv.close(r));
    }
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\nstreamPlayer tests summary: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
})();
