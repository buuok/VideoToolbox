'use strict';
/**
 * 视频工具箱 · 专业级实时本地变声引擎（AudioWorklet 独立音频线程）
 *
 * 算法：YIN 基频检测 + TD-PSOLA（基频同步重叠相加），音高与共振峰（嗓音音色）独立控制
 *  - 按说话人真实声带振动周期切片重组，消除传统延迟线移调的“颤音 / 金属回声 / 爆音”
 *  - 共振峰独立偏移：降调不再像“慢放磁带”，升调不再像“花栗鼠”
 *  - 清辅音与气声段保持原节奏、只做音色偏移，杜绝嗡嗡声
 *  - 响度自动匹配 + 软限幅；零联网、原声不落盘；约 50ms 固定处理延迟
 *
 * 本文件同时兼容 Node 环境（导出 VoicePsolaCore 供离线测试），在 AudioWorklet 中自动注册处理器。
 */
(function () {
  class VoicePsolaCore {
    constructor(sr) {
      this.sr = sr;
      this.N = 65536;
      this.mask = this.N - 1;
      this.inBuf = new Float32Array(this.N);
      this.outBuf = new Float32Array(this.N);
      this.w = 0; // 已写入输入样本绝对计数
      this.r = 0; // 已输出样本绝对计数
      this.D = Math.round(0.05 * sr); // 固定处理延迟

      this.minF0 = 70;
      this.maxF0 = 450;
      this.Pmax = Math.ceil(sr / this.minF0);
      this.unvoicedP = Math.round(0.008 * sr);

      // 基频检测：一阶低通 + 抽取到约 12kHz
      this.ds = Math.max(1, Math.round(sr / 12000));
      this.fsd = sr / this.ds;
      this.lpCoef = 1 - Math.exp((-2 * Math.PI * 1000) / sr);
      this.lpState = 0;
      this.dsAcc = 0;
      this.dsCount = 0;
      this.dN = 8192;
      this.dMask = this.dN - 1;
      this.dBuf = new Float32Array(this.dN);
      this.dW = 0;
      this.yinW = Math.round(0.03 * this.fsd);
      this.tauMin = Math.max(2, Math.floor(this.fsd / this.maxF0));
      this.tauMax = Math.ceil(this.fsd / this.minF0);
      this.yinD = new Float32Array(this.tauMax + 2);
      this.detHop = Math.round(0.01 * sr);
      this.sinceDet = 0;

      this.voiced = false;
      this.unvoicedCount = 0;
      this.curP = this.unvoicedP;
      this.pHist = [];

      // 分析标记（基频同步）
      this.marks = [];
      this.mi = 0;
      this.lastMarkT = 0;
      this.lastWasVoiced = false;

      // 合成
      this.ts = -1;

      // 参数
      this.alpha = 1;
      this.beta = 1;
      this.robotP = 0;

      // 响度自动匹配
      this.inPow = 0;
      this.outPow = 0;
      this.agc = 1;
      this.powCoef = 1 - Math.exp(-1 / (0.3 * sr));
      this.agcCoef = 1 - Math.exp(-1 / (0.25 * sr));
    }

    setParams(pitchRatio, formantRatio, robotHz) {
      const p = Number(pitchRatio);
      const f = Number(formantRatio);
      this.alpha = Number.isFinite(p) ? Math.max(0.5, Math.min(2.0, p)) : 1;
      this.beta = Number.isFinite(f) ? Math.max(0.7, Math.min(1.45, f)) : 1;
      const rh = Number(robotHz) || 0;
      this.robotP = rh >= 50 ? this.sr / Math.min(400, rh) : 0;
    }

    isBypass() {
      return this.robotP === 0 && Math.abs(this.alpha - 1) < 0.004 && Math.abs(this.beta - 1) < 0.004;
    }

    pushDecimated(x) {
      this.lpState += this.lpCoef * (x - this.lpState);
      this.dsAcc += this.lpState;
      this.dsCount++;
      if (this.dsCount >= this.ds) {
        this.dBuf[this.dW & this.dMask] = this.dsAcc / this.dsCount;
        this.dW++;
        this.dsAcc = 0;
        this.dsCount = 0;
      }
    }

    setUnvoiced() {
      this.unvoicedCount++;
      // 迟滞：连续两次判定为清音才切换，避免浊音/清音频繁抖动
      if (this.unvoicedCount >= 2) {
        this.voiced = false;
        this.pHist.length = 0;
      }
    }

    detectPitch() {
      const W = this.yinW;
      const tMax = this.tauMax;
      const need = W + tMax + 1;
      if (this.dW < need) return;
      const base = this.dW - need;
      const buf = this.dBuf;
      const m = this.dMask;

      let e = 0;
      for (let j = 0; j < W; j++) {
        const v = buf[(base + j) & m];
        e += v * v;
      }
      if (Math.sqrt(e / W) < 0.0025) {
        this.setUnvoiced();
        return;
      }

      const d = this.yinD;
      d[0] = 1;
      let run = 0;
      for (let tau = 1; tau <= tMax; tau++) {
        let s = 0;
        for (let j = 0; j < W; j++) {
          const a = buf[(base + j) & m] - buf[(base + j + tau) & m];
          s += a * a;
        }
        run += s;
        d[tau] = run > 0 ? (s * tau) / run : 1;
      }

      let best = -1;
      for (let tau = this.tauMin; tau <= tMax; tau++) {
        if (d[tau] < 0.15) {
          while (tau + 1 <= tMax && d[tau + 1] < d[tau]) tau++;
          best = tau;
          break;
        }
      }
      if (best < 0) {
        let mv = 1;
        let mt = -1;
        for (let tau = this.tauMin; tau <= tMax; tau++) {
          if (d[tau] < mv) { mv = d[tau]; mt = tau; }
        }
        if (mv < 0.3) best = mt;
      }
      if (best < 0) {
        this.setUnvoiced();
        return;
      }

      let tf = best;
      if (best > 1 && best < tMax) {
        const a = d[best - 1];
        const b = d[best];
        const c = d[best + 1];
        const den = a - 2 * b + c;
        if (Math.abs(den) > 1e-9) tf = best + (0.5 * (a - c)) / den;
      }
      let P = tf * this.ds;

      // 倍频/半频误判纠正
      if (this.voiced && this.pHist.length) {
        const prev = this.curP;
        const ratio = P / prev;
        if (ratio > 1.75 && ratio < 2.3) P /= 2;
        else if (ratio > 0.43 && ratio < 0.57) P *= 2;
      }
      this.pHist.push(P);
      if (this.pHist.length > 3) this.pHist.shift();
      const sorted = this.pHist.slice().sort((x, y) => x - y);
      const med = sorted[Math.floor(sorted.length / 2)];
      this.curP = Math.max(this.sr / this.maxF0, Math.min(this.Pmax, med));
      this.voiced = true;
      this.unvoicedCount = 0;
    }

    refineMark(prev, cand, P) {
      const R = Math.max(2, Math.round(P * 0.1));
      const half = Math.floor(P / 2);
      const ib = this.inBuf;
      const mk = this.mask;
      let bestC = cand;
      let bestScore = -Infinity;
      for (let c = cand - R; c <= cand + R; c++) {
        if (c + half + 1 > this.w) break;
        let s = 0;
        let e = 0;
        for (let k = -half; k < half; k += 2) {
          const a = ib[(prev + k) & mk];
          const b = ib[(c + k) & mk];
          s += a * b;
          e += b * b;
        }
        const score = s / Math.sqrt(e + 1e-12);
        if (score > bestScore) { bestScore = score; bestC = c; }
      }
      return bestC;
    }

    genMarks() {
      for (;;) {
        const P = this.voiced ? Math.round(this.curP) : this.unvoicedP;
        let next = this.lastMarkT + P;
        if (next + P + 2 > this.w) break;
        if (this.voiced && this.lastWasVoiced && this.lastMarkT > P) {
          next = this.refineMark(this.lastMarkT, next, P);
        }
        this.marks.push({ t: next, P, v: this.voiced });
        this.lastMarkT = next;
        this.lastWasVoiced = this.voiced;
      }
    }

    pruneMarks(tc) {
      const keepFrom = tc - 2 * this.Pmax;
      let cut = 0;
      while (cut < this.mi && this.marks[cut].t < keepFrom) cut++;
      if (cut > 0) {
        this.marks.splice(0, cut);
        this.mi -= cut;
      }
    }

    synth(blockEnd) {
      const marks = this.marks;
      if (!marks.length) return;
      if (this.ts < 0) this.ts = marks[0].t + this.D;
      const ib = this.inBuf;
      const ob = this.outBuf;
      const mk = this.mask;
      const beta = this.beta;

      for (;;) {
        const tc = this.ts - this.D;
        if (marks[marks.length - 1].t < tc) break; // 等待更多分析标记
        while (this.mi + 1 < marks.length && marks[this.mi + 1].t <= tc) this.mi++;
        let mark = marks[this.mi];
        const nxt = marks[this.mi + 1];
        if (nxt && Math.abs(nxt.t - tc) < Math.abs(mark.t - tc)) mark = nxt;
        if (mark.t + mark.P + 2 > this.w) break;

        const Lo = Math.max(8, Math.floor(mark.P / beta));
        if (this.ts - Lo >= blockEnd) break; // 暂不需要

        const tsInt = Math.round(this.ts);
        const invL = Math.PI / (Lo + 1);
        for (let k = -Lo; k <= Lo; k++) {
          const win = 0.5 + 0.5 * Math.cos(k * invL);
          const pos = mark.t + k * beta;
          const i0 = Math.floor(pos);
          const fr = pos - i0;
          const a = ib[i0 & mk];
          const b = ib[(i0 + 1) & mk];
          ob[(tsInt + k) & mk] += (a + (b - a) * fr) * win;
        }

        let step;
        if (mark.v) step = this.robotP > 0 ? this.robotP : mark.P / this.alpha;
        else step = mark.P;
        this.ts += Math.max(16, step);
        this.pruneMarks(tc);
      }
    }

    process(input, output, n) {
      const ib = this.inBuf;
      const mk = this.mask;
      for (let i = 0; i < n; i++) {
        const x = input ? input[i] : 0;
        ib[(this.w + i) & mk] = x;
        this.pushDecimated(x);
        this.inPow += this.powCoef * (x * x - this.inPow);
      }
      this.w += n;
      this.sinceDet += n;
      if (this.sinceDet >= this.detHop) {
        this.sinceDet = 0;
        this.detectPitch();
      }

      if (this.isBypass()) {
        for (let i = 0; i < n; i++) output[i] = input ? input[i] : 0;
        this.r += n;
        // 直通时重置合成游标，切回变声时从当前位置无缝起步
        this.ts = -1;
        this.marks.length = 0;
        this.mi = 0;
        this.lastMarkT = this.w;
        this.lastWasVoiced = false;
        return;
      }

      this.genMarks();
      this.synth(this.r + n);

      const ob = this.outBuf;
      for (let i = 0; i < n; i++) {
        const idx = (this.r + i) & mk;
        let y = ob[idx];
        ob[idx] = 0;
        this.outPow += this.powCoef * (y * y - this.outPow);
        if (this.inPow > 1e-7 && this.outPow > 1e-9) {
          const target = Math.max(0.5, Math.min(2.5, Math.sqrt(this.inPow / this.outPow)));
          this.agc += this.agcCoef * (target - this.agc);
        }
        y *= this.agc;
        const ay = Math.abs(y);
        if (ay > 0.8) y = Math.sign(y) * (0.8 + 0.2 * Math.tanh((ay - 0.8) / 0.2));
        output[i] = y;
      }
      this.r += n;
    }
  }

  if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
    class VoiceShifterProcessor extends AudioWorkletProcessor {
      static get parameterDescriptors() {
        return [
          { name: 'pitchRatio', defaultValue: 1.0, minValue: 0.5, maxValue: 2.0, automationRate: 'k-rate' },
          { name: 'formantRatio', defaultValue: 1.0, minValue: 0.7, maxValue: 1.45, automationRate: 'k-rate' },
          { name: 'robotHz', defaultValue: 0, minValue: 0, maxValue: 400, automationRate: 'k-rate' },
        ];
      }

      constructor() {
        super();
        // eslint-disable-next-line no-undef
        this.core = new VoicePsolaCore(sampleRate);
        this.mono = new Float32Array(128);
      }

      process(inputs, outputs, parameters) {
        const output = outputs[0];
        if (!output || !output.length) return true;
        const out0 = output[0];
        const n = out0.length;
        if (this.mono.length < n) this.mono = new Float32Array(n);
        const input = inputs[0];
        let src = null;
        if (input && input.length) {
          if (input.length === 1) {
            src = input[0];
          } else {
            const mono = this.mono;
            const chs = input.length;
            for (let i = 0; i < n; i++) {
              let s = 0;
              for (let c = 0; c < chs; c++) s += input[c][i];
              mono[i] = s / chs;
            }
            src = mono;
          }
        }
        this.core.setParams(parameters.pitchRatio[0], parameters.formantRatio[0], parameters.robotHz[0]);
        this.core.process(src, out0, n);
        for (let c = 1; c < output.length; c++) output[c].set(out0);
        return true;
      }
    }
    registerProcessor('voice-shifter-processor', VoiceShifterProcessor);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { VoicePsolaCore };
  }
})();
