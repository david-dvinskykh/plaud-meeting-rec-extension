// Content script: in-page toasts with their own sound, and a one-time hint when
// a meeting page is open. It never touches the meeting itself.
(() => {
  if (window.__plaudRecContent) return;
  window.__plaudRecContent = true;

  const COLORS = {
    start: '#d93025', stop: '#5f6368', ok: '#188038', error: '#d93025', warn: '#f29900', info: '#1a73e8',
  };
  // [frequency Hz, duration s] notes per toast kind.
  const TUNES = {
    start: [[660, 0.12], [880, 0.18]],
    stop: [[880, 0.12], [660, 0.18]],
    ok: [[784, 0.1], [988, 0.1], [1319, 0.2]],
    error: [[330, 0.2], [262, 0.3]],
    warn: [[523, 0.15], [523, 0.15]],
    info: [[740, 0.12], [988, 0.16]],
  };

  let audioCtx = null;
  function playTune(kind) {
    try {
      audioCtx = audioCtx || new AudioContext();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      let t = audioCtx.currentTime + 0.02;
      for (const [freq, dur] of TUNES[kind] || TUNES.info) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t);
        gain.gain.exponentialRampToValueAtTime(0.18, t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(t);
        osc.stop(t + dur + 0.02);
        t += dur + 0.03;
      }
    } catch { /* autoplay blocked: the toast is still shown */ }
  }

  let host = null;
  let root = null;
  function ensureRoot() {
    if (root && host && host.isConnected) return root;
    host = document.createElement('div');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;';
    root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        .stack { display:flex; flex-direction:column; gap:8px; align-items:flex-end;
          font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
        .toast { display:flex; gap:10px; align-items:flex-start; max-width:360px; padding:12px 14px;
          background:#202124; color:#fff; border-radius:10px; box-shadow:0 6px 24px rgba(0,0,0,.35);
          border-left:4px solid var(--c); opacity:0; transform:translateY(8px);
          transition:opacity .2s ease, transform .2s ease; }
        .toast.show { opacity:1; transform:none; }
        .dot { width:10px; height:10px; border-radius:50%; background:var(--c); margin-top:5px; flex:none; }
        .body { flex:1; }
        .title { font-weight:600; margin-bottom:2px; }
        button { all:unset; cursor:pointer; color:#8ab4f8; font-weight:600; margin-left:8px; }
        button:focus-visible { outline:2px solid #8ab4f8; border-radius:4px; }
        @media (prefers-reduced-motion: reduce) { .toast { transition:none; } }
      </style>
      <div class="stack" role="status" aria-live="polite"></div>`;
    (document.body || document.documentElement).appendChild(host);
    return root;
  }

  // The sticky "meeting detected" hint is only useful until something
  // happens: any later toast (recording started, saved, error) replaces it.
  let stickyDismiss = null;

  function showToast(text, kind = 'info', { sticky = false } = {}) {
    const r = ensureRoot();
    if (stickyDismiss) { stickyDismiss(); stickyDismiss = null; }
    const el = document.createElement('div');
    el.className = 'toast';
    el.style.setProperty('--c', COLORS[kind] || COLORS.info);
    const dot = document.createElement('div');
    dot.className = 'dot';
    const body = document.createElement('div');
    body.className = 'body';
    const title = document.createElement('div');
    title.className = 'title';
    title.textContent = 'Plaud Meeting Recorder';
    const msg = document.createElement('div');
    msg.textContent = text;
    body.append(title, msg);
    const close = document.createElement('button');
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => dismiss());
    el.append(dot, body, close);
    r.querySelector('.stack').appendChild(el);
    requestAnimationFrame(() => el.classList.add('show'));
    playTune(kind);
    let timer = null;
    function dismiss() {
      clearTimeout(timer);
      el.classList.remove('show');
      setTimeout(() => el.remove(), 250);
    }
    if (sticky) stickyDismiss = dismiss;
    else timer = setTimeout(dismiss, kind === 'error' ? 12000 : 6000);
  }

  chrome.runtime.onMessage.addListener((message) => {
    if (message && message.type === 'toast') showToast(message.text, message.kind);
  });

  // Meeting hint: ask the service worker once per distinct meeting URL.
  const seen = new Set();
  async function checkMeeting() {
    const key = location.origin + location.pathname;
    if (seen.has(key)) return;
    seen.add(key);
    try {
      const res = await chrome.runtime.sendMessage({ type: 'meeting-detected', url: location.href });
      if (res && res.show) showToast(res.text, 'info', { sticky: true });
    } catch { /* extension reloaded */ }
  }
  checkMeeting();
  setInterval(checkMeeting, 3000);
})();
