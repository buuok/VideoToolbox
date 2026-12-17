// 视频下载文件名回归：中文输出目录 + Facebook 超长帖子标题（链接、#标签、emoji、换行、| · 等）。
// 1) 拦截 spawn，检查单链接/批量下载传给 yt-dlp 的参数（UTF-8、短标题+id 模板、清洗规则）。
// 2) 若本机有 yt-dlp.exe：用 --load-info-json 离线让真实 yt-dlp 算出文件名（不联网），
//    检查文件名干净、长度安全，并在中文临时目录里真的建出 “.f格式号.mp4.part” 文件。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');

const realSpawnSync = cp.spawnSync;
const calls = [];
cp.spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const p = new EventEmitter();
    p.stdout = new EventEmitter();
    p.stderr = new EventEmitter();
    setImmediate(() => p.emit('close', 0, null));
    return p;
};

const ytdlp = require(path.join(__dirname, '..', 'app', 'electron', 'services', 'ytdlp.js'));
ytdlp._settingsOverride = { proxy: 'none', cookies_browser: '', cookies_file: '' }; // 本测试只管文件名

// 两条真实出过错的标题（11-18、11-21）
const NASTY_TITLES = [
    '139K views · 94K reactions | Nuestro futuro siempre estará seguro en las manos de Dios; Él seguirá siendo nuestra salvación y nuestra provisión. Aun en medio de pérdidas o cuando no tengamos lo que esperábamos, la respuesta está en adorarlo con todo el corazón. 🙌 | Marcos Witt',
    '119K views · 5.4K reactions | 👉👉http://wa.me/5511947998733?text=Olá 👉 Clique no link da minha bio para participar do nosso grupo gratuito de estudo bíblico, aprender a Palavra de Deus e se preparar para a volta do Senhor.\n\n#DomingoAbençoado #DomingoComDeus #Fé #Deus #Oração #PalavraDeDeus@🙏🏿 | Proteção de Deus',
    '🙏🙏🙏 #fe #dios https://x.com/a',
];

function findYtDlp() {
    const c = [process.env.YTDLP_PATH, 'D:\\VideoKit-Setup-4.4.37\\yt-dlp\\yt-dlp.exe', path.resolve(__dirname, '..', '..', '..', '..', 'yt-dlp', 'yt-dlp.exe')];
    return c.find(p => p && fs.existsSync(p));
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-ytdlp-'));
    const outDir = path.join(tmp, '视频下载输出', 'VideoToolbox');
    fs.mkdirSync(outDir, { recursive: true });

    await ytdlp.downloadVideo('https://www.facebook.com/reel/2987158368308414', { outputDir: outDir });
    await ytdlp.downloadBatch([{ url: 'https://www.facebook.com/reel/2987158368308414' }], { outputDir: outDir });
    for (const c of calls) {
        const a = c.args;
        const e = a.indexOf('--encoding');
        assert(e >= 0 && a[e + 1] === 'utf-8', '必须带 --encoding utf-8（PYTHONIOENCODING 对 yt-dlp.exe 无效）');
        const o = a[a.indexOf('-o') + 1];
        assert(/%\(title\)\.\d+B \[%\(id\)s\]\.%\(ext\)s$/.test(o), `文件名模板应为 短标题+[id]：${o}`);
        assert(o.startsWith(outDir), '输出目录必须原样传入');
        assert(a.filter(x => x === '--replace-in-metadata').length >= 3, '必须清洗标题（链接/#标签/emoji/空白）');
        assert(!a.includes('--trim-filenames'), '--trim-filenames 会截掉末尾 [id]，不能用于短标题模板');
        if (process.platform === 'win32') assert(a.includes('--windows-filenames'));
        assert(!a.includes('--restrict-filenames'), '不应把中文/西语重音改成 ASCII');
        assert(a.indexOf('--') > a.indexOf('-o'), '网址必须在 -- 之后');
    }
    // 目录很深时退回只用视频 id
    const deepArgs = ytdlp.titleOutputArgs('D:\\' + '很长的中文目录名字'.repeat(12));
    assert(/\\%\(id\)s\.%\(ext\)s$/.test(deepArgs[1]), `深目录应只用 id：${deepArgs[1]}`);

    const y = findYtDlp();
    if (!y) { console.log('test-ytdlp-long-title: ok（参数检查；本机无 yt-dlp.exe，跳过真实文件名检查）'); return; }

    const userArgs = calls[0].args.slice(0, calls[0].args.indexOf('--'))
        .filter((x, i, arr) => !['--quiet'].includes(x));
    // 去掉格式选择参数，离线 info.json 没有 formats
    const strip = new Set(['-f', '-S', '--merge-output-format']);
    const args = [];
    for (let i = 0; i < userArgs.length; i++) { if (strip.has(userArgs[i])) { i++; continue; } args.push(userArgs[i]); }

    NASTY_TITLES.forEach((title, k) => {
        const info = path.join(tmp, `info${k}.json`);
        fs.writeFileSync(info, JSON.stringify({ id: `29871583683084${k}`, title, ext: 'mp4', url: 'https://example.invalid/v.mp4', extractor: 'generic', extractor_key: 'Generic', webpage_url: 'https://example.invalid/', _type: 'video' }));
        const r = realSpawnSync(y, [...args, '--no-update', '--load-info-json', info, '--simulate', '--print', 'filename'], { encoding: 'utf8', windowsHide: true });
        assert.strictEqual(r.status, 0, `yt-dlp 失败: ${r.stderr}`);
        const full = r.stdout.trim().split(/\r?\n/).pop();
        const name = path.basename(full);
        assert.strictEqual(path.dirname(full), outDir, `中文目录被改动/乱码：${full}`);
        assert(!/[\u{10000}-\u{10FFFF}\u2600-\u27BF\r\n#]|https?[:：]/u.test(name), `文件名未清洗干净：${name}`);
        assert(name.endsWith(`[29871583683084${k}].mp4`), `文件名应带视频 id：${name}`);
        assert(Buffer.byteLength(name) < 200, `文件名过长：${name}`);
        const part = full.replace(/\.mp4$/, '.f1109840431541733v.mp4.part');
        assert(part.length < 260, `整条路径超 260：${part.length}`);
        fs.writeFileSync(part, 'x');
        assert(fs.existsSync(part));
        console.log(`  标题${k + 1} → ${name}（路径 ${part.length} 字符）`);
    });
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log('test-ytdlp-long-title: ok');
})().catch(e => { console.error(e); process.exit(1); });
