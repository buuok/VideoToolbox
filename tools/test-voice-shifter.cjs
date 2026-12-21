'use strict';
/**
 * 实时变声引擎（voice-shifter-worklet.js · TD-PSOLA）离线客观测试
 * 用合成元音（声门脉冲 + 共振峰谐振器）校验：
 *  1) 输出基频是否按目标音高比例准确偏移
 *  2) 共振峰（嗓音音色）是否按独立的音色比例偏移；“只变音高”时共振峰应基本不动
 *  3) 无爆音跳变、无 NaN、响度自动匹配在合理范围
 *  4) 处理速度满足实时（单核实时系数）
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const { VoicePsolaCore } = require(path.join(__dirname, '..', 'app', 'dist', 'voice-shifter-worklet.js'));

const SR = 48000;

function synthVowel({ f0 = 120, formants = [[700, 80], [1220, 90], [2600, 120]], dur = 3.0, seed = 7 }) {
  const n = Math.round(dur * SR);
  const src = new Float32Array(n);
  let phase = 0;
  let rnd = seed;
  const rand = () => { rnd = (rnd * 1103515245 + 12345) & 0x7fffffff; return rnd / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = f0 * (1 + 0.02 * Math.sin(2 * Math.PI * 5 * t));
    phase += f / SR;
    if (phase >= 1) { phase -= 1; src[i] = 1; }
    src[i] += rand() * 0.002;
  }
  let sig = src;
  for (const [F, B] of formants) {
    const r = Math.exp((-Math.PI * B) / SR);
    const th = (2 * Math.PI * F) / SR;
    const a1 = 2 * r * Math.cos(th);
    const a2 = -r * r;
    const out = new Float32Array(n);
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < n; i++) {
      const y = sig[i] + a1 * y1 + a2 * y2;
      out[i] = y;
      y2 = y1;
      y1 = y;
    }
    sig = out;
  }
  // 唇辐射近似（一阶差分）
  const rad = new Float32Array(n);
  for (let i = 1; i < n; i++) rad[i] = sig[i] - 0.95 * sig[i - 1];
  const rms = Math.sqrt(rad.reduce((s, v) => s + v * v, 0) / n);
  for (let i = 0; i < n; i++) rad[i] = (rad[i] / rms) * 0.08;
  return rad;
}

function runCore(input, { pitchRatio = 1, formantRatio = 1, robotHz = 0 }) {
  const core = new VoicePsolaCore(SR);
  core.setParams(pitchRatio, formantRatio, robotHz);
  const out = new Float32Array(input.length);
  const block = 128;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i + block <= input.length; i += block) {
    core.process(input.subarray(i, i + block), out.subarray(i, i + block), block);
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  return { out, rtf: ms / 1000 / (input.length / SR) };
}

function rmsOf(a) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, a.length));
}

function measureF0(seg) {
  const chunk = Math.round(0.08 * SR);
  const lagMin = Math.floor(SR / 500);
  const lagMax = Math.ceil(SR / 60);
  const vals = [];
  for (let s = 0; s + chunk + lagMax < seg.length; s += chunk) {
    let best = 0;
    let bestLag = 0;
    let e0 = 0;
    for (let j = 0; j < chunk; j++) e0 += seg[s + j] * seg[s + j];
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let c = 0;
      let e1 = 0;
      for (let j = 0; j < chunk; j++) {
        c += seg[s + j] * seg[s + j + lag];
        e1 += seg[s + j + lag] * seg[s + j + lag];
      }
      const nc = c / Math.sqrt(e0 * e1 + 1e-12);
      if (nc > best) { best = nc; bestLag = lag; }
    }
    // 优先最短的高相关周期，防止误取倍周期
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let c = 0;
      let e1 = 0;
      for (let j = 0; j < chunk; j++) {
        c += seg[s + j] * seg[s + j + lag];
        e1 += seg[s + j + lag] * seg[s + j + lag];
      }
      const nc = c / Math.sqrt(e0 * e1 + 1e-12);
      if (nc > best * 0.9) { bestLag = lag; break; }
    }
    if (bestLag) vals.push(SR / bestLag);
  }
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)];
}

// LPC 共振峰估计（抽取到 12kHz，14 阶，预加重）
function measureFormants(seg) {
  const ds = 4;
  const fs = SR / ds;
  // 简易抗混叠：8 点均值后抽取
  const dec = [];
  for (let i = 0; i + ds <= seg.length; i += ds) {
    let s = 0;
    for (let k = 0; k < ds; k++) s += seg[i + k];
    dec.push(s / ds);
  }
  const order = 14;
  const win = Math.round(0.04 * fs);
  const f1s = [];
  const f2s = [];
  for (let st = 0; st + win < dec.length; st += Math.round(win / 2)) {
    const x = new Float64Array(win);
    for (let i = 0; i < win; i++) {
      const pre = dec[st + i] - (i > 0 ? 0.97 * dec[st + i - 1] : 0);
      x[i] = pre * (0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (win - 1)));
    }
    const R = new Float64Array(order + 1);
    for (let l = 0; l <= order; l++) {
      let s = 0;
      for (let i = l; i < win; i++) s += x[i] * x[i - l];
      R[l] = s;
    }
    if (R[0] <= 1e-12) continue;
    R[0] *= 1.0001;
    const a = new Float64Array(order + 1);
    a[0] = 1;
    let err = R[0];
    for (let i = 1; i <= order; i++) {
      let acc = R[i];
      for (let j = 1; j < i; j++) acc += a[j] * R[i - j];
      const k = -acc / err;
      const prev = a.slice();
      for (let j = 1; j < i; j++) a[j] = prev[j] + k * prev[i - j];
      a[i] = k;
      err *= 1 - k * k;
    }
    const env = [];
    const step = 10;
    for (let f = 0; f <= 4000; f += step) {
      const w = (2 * Math.PI * f) / fs;
      let re = 0;
      let im = 0;
      for (let j = 0; j <= order; j++) {
        re += a[j] * Math.cos(w * j);
        im -= a[j] * Math.sin(w * j);
      }
      env.push({ f, m: 1 / Math.sqrt(re * re + im * im + 1e-18) });
    }
    const peaks = [];
    for (let i = 1; i < env.length - 1; i++) {
      if (env[i].f >= 250 && env[i].m > env[i - 1].m && env[i].m >= env[i + 1].m) peaks.push(env[i].f);
    }
    if (peaks.length >= 2) {
      f1s.push(peaks[0]);
      f2s.push(peaks[1]);
    }
  }
  const med = (arr) => { const s = arr.slice().sort((p, q) => p - q); return s[Math.floor(s.length / 2)]; };
  return { f1: med(f1s), f2: med(f2s) };
}

function maxJump(a) {
  let m = 0;
  for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - a[i - 1]));
  return m;
}

const results = [];
function check(name, fn) {
  try {
    const info = fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}${info ? `  ${info}` : ''}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.error(`  FAIL  ${name}: ${err.message}`);
  }
}

const semi = (s) => Math.pow(2, s / 12);
const maleVowel = synthVowel({ f0: 120, formants: [[700, 80], [1220, 90], [2600, 120]] });
const femaleVowel = synthVowel({ f0: 210, formants: [[850, 90], [1500, 100], [2900, 130]] });

const a0 = Math.round(1.0 * SR);
const a1 = Math.round(2.6 * SR);
const refMale = { f0: measureF0(maleVowel.subarray(a0, a1)), ...measureFormants(maleVowel.subarray(a0, a1)) };
const refFemale = { f0: measureF0(femaleVowel.subarray(a0, a1)), ...measureFormants(femaleVowel.subarray(a0, a1)) };
console.log(`  参考 男声元音: F0=${refMale.f0.toFixed(1)}Hz F1=${refMale.f1}Hz F2=${refMale.f2}Hz`);
console.log(`  参考 女声元音: F0=${refFemale.f0.toFixed(1)}Hz F1=${refFemale.f1}Hz F2=${refFemale.f2}Hz`);

const cases = [
  { name: '男→成熟男声（-2 半音 / 音色 0.92）', src: maleVowel, ref: refMale, alpha: semi(-2), beta: 0.92 },
  { name: '男→青年男声（+1.5 半音 / 音色 1.04）', src: maleVowel, ref: refMale, alpha: semi(1.5), beta: 1.04 },
  { name: '男→温柔女声（+5 半音 / 音色 1.15）', src: maleVowel, ref: refMale, alpha: semi(5), beta: 1.15 },
  { name: '男→甜美少女（+7 半音 / 音色 1.19）', src: maleVowel, ref: refMale, alpha: semi(7), beta: 1.19 },
  { name: '女→成熟男声（-7 半音 / 音色 0.82）', src: femaleVowel, ref: refFemale, alpha: semi(-7), beta: 0.82 },
  { name: '女→青年男声（-5 半音 / 音色 0.87）', src: femaleVowel, ref: refFemale, alpha: semi(-5), beta: 0.87 },
  { name: '仅变音高（+5 半音，共振峰必须保持）', src: maleVowel, ref: refMale, alpha: semi(5), beta: 1.0 },
  { name: '仅变音色（音高不变，共振峰 ×1.15）', src: maleVowel, ref: refMale, alpha: 1.0, beta: 1.15 },
  { name: '机器人（单调 110Hz）', src: maleVowel, ref: refMale, alpha: 1.0, beta: 1.0, robotHz: 110 },
];

let worstRtf = 0;
for (const c of cases) {
  check(c.name, () => {
    const { out, rtf } = runCore(c.src, { pitchRatio: c.alpha, formantRatio: c.beta, robotHz: c.robotHz || 0 });
    worstRtf = Math.max(worstRtf, rtf);
    for (let i = 0; i < out.length; i++) assert(Number.isFinite(out[i]), '输出含 NaN/Infinity');
    const seg = out.subarray(a0, a1);
    const f0 = measureF0(seg);
    const fm = measureFormants(seg);
    const expF0 = c.robotHz ? c.robotHz : c.ref.f0 * c.alpha;
    const f0Err = Math.abs(f0 / expF0 - 1);
    assert(f0Err < 0.05, `基频偏差过大：实测 ${f0.toFixed(1)}Hz，期望 ${expF0.toFixed(1)}Hz`);
    const expF1 = c.ref.f1 * c.beta;
    const expF2 = c.ref.f2 * c.beta;
    const f1Err = Math.abs(fm.f1 / expF1 - 1);
    const f2Err = Math.abs(fm.f2 / expF2 - 1);
    assert(f1Err < 0.13 && f2Err < 0.13, `共振峰偏差过大：F1=${fm.f1}(期望${expF1.toFixed(0)}) F2=${fm.f2}(期望${expF2.toFixed(0)})`);
    const rIn = rmsOf(c.src.subarray(a0, a1));
    const rOut = rmsOf(seg);
    assert(rOut / rIn > 0.6 && rOut / rIn < 1.6, `响度异常：输出/输入 = ${(rOut / rIn).toFixed(2)}`);
    const jIn = maxJump(c.src.subarray(a0, a1)) / rIn;
    const jOut = maxJump(seg) / rOut;
    assert(jOut < jIn * 2.2 + 1.0, `疑似爆音跳变：${jOut.toFixed(2)} vs 原始 ${jIn.toFixed(2)}`);
    return `F0 ${f0.toFixed(1)}Hz(期望${expF0.toFixed(1)}) F1 ${fm.f1}Hz F2 ${fm.f2}Hz 响度比 ${(rOut / rIn).toFixed(2)} 实时系数 ${rtf.toFixed(3)}`;
  });
}

check('直通模式（音高/音色均为 1.0）零延迟原样输出', () => {
  const { out } = runCore(maleVowel, { pitchRatio: 1, formantRatio: 1 });
  for (let i = 0; i < 4096; i++) assert.equal(out[i], maleVowel[i]);
});

check('静音输入不产生噪声', () => {
  const silent = new Float32Array(SR);
  const { out } = runCore(silent, { pitchRatio: semi(5), formantRatio: 1.15 });
  assert(rmsOf(out) < 1e-6, `静音输出 RMS=${rmsOf(out)}`);
});

check('单核实时性能（处理 1 秒音频耗时 < 0.25 秒）', () => {
  assert(worstRtf < 0.25, `实时系数 ${worstRtf.toFixed(3)} 过高`);
  return `最差实时系数 ${worstRtf.toFixed(3)}`;
});

const failed = results.filter(r => !r.ok);
console.log(`\ntest-voice-shifter: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
