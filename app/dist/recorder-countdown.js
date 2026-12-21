'use strict';
(() => {
  const q = new URLSearchParams(window.location.search);
  const total = Math.max(1, Math.min(10, parseInt(q.get('seconds') || '3', 10) || 3));
  const label = q.get('label') || '准备开始录制';
  const numEl = document.getElementById('num');
  const subEl = document.getElementById('sub');
  const ringEl = document.getElementById('ring-fg');
  const cancelBtn = document.getElementById('btn-cancel');
  const CIRC = 2 * Math.PI * 62;
  let canceled = false;

  subEl.textContent = label;
  ringEl.style.strokeDasharray = String(CIRC);

  function cancel() {
    if (canceled) return;
    canceled = true;
    window.recorderUiAPI.sendCountdownResult({ canceled: true });
  }

  cancelBtn.addEventListener('click', cancel);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') cancel();
  });

  function showStep(sec) {
    numEl.className = 'num';
    numEl.textContent = String(sec);
    void numEl.offsetWidth;
    const progress = (total - sec + 1) / total;
    requestAnimationFrame(() => {
      ringEl.style.strokeDashoffset = String(CIRC * progress);
    });
  }

  let current = total;
  showStep(current);
  const timer = setInterval(() => {
    if (canceled) { clearInterval(timer); return; }
    current -= 1;
    if (current > 0) {
      showStep(current);
    } else {
      clearInterval(timer);
      numEl.className = 'num go';
      numEl.textContent = 'REC';
      subEl.textContent = '即将开始';
      // 短暂收尾后立即告知主进程关闭浮窗并开录（确保 REC 不会出现在视频第 0 帧）
      setTimeout(() => {
        if (!canceled) window.recorderUiAPI.sendCountdownResult({ canceled: false });
      }, 110);
    }
  }, 1000);
})();
