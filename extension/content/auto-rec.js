// Isolated-world half of automatic recording (see page-tap.js for the MAIN
// world half). When the page's call connects it asks the service worker whether
// to record; if so it starts the tap, encodes the PCM to MP3 with lamejs (kept
// private to this world) and streams the MP3 to the service worker over a port.
/* global lamejs */
(() => {
  if (window.__plaudRecAuto) return;
  window.__plaudRecAuto = true;

  const TAG = '__plaudRec';
  const KBPS = 64;
  const FLUSH_MS = 3000;

  let port = null;
  let enc = null; // { encoder, pending, samples, peak, sampleRate, timer }
  let callActive = false;
  let starting = false;

  const ctl = (data) => window.postMessage({ [TAG]: 'ctl', ...data }, location.origin);

  function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }

  function flush(final = false) {
    if (!enc || !port) return;
    if (final) {
      const tail = enc.encoder.flush();
      if (tail.length) enc.pending.push(tail);
    }
    let len = 0;
    for (const p of enc.pending) len += p.length;
    const bytes = new Uint8Array(len);
    let off = 0;
    for (const p of enc.pending) {
      bytes.set(new Uint8Array(p.buffer, p.byteOffset, p.length), off);
      off += p.length;
    }
    enc.pending = [];
    try {
      port.postMessage({
        type: 'chunk', data: len ? toBase64(bytes) : '', samples: enc.samples,
        sampleRate: enc.sampleRate, peak: enc.peak,
        remotePeak: enc.remotePeak, localPeak: enc.localPeak, remoteTracks: enc.remoteTracks,
        playbackPeak: enc.playbackPeak, playbackTracks: enc.playbackTracks,
      });
    } catch { /* port gone */ }
    enc.peak = 0;
    enc.remotePeak = 0;
    enc.localPeak = 0;
    enc.playbackPeak = 0;
  }

  function finish() {
    if (enc) {
      clearInterval(enc.timer);
      flush(true);
      enc = null;
    }
    if (port) {
      try { port.postMessage({ type: 'end' }); } catch { /* ignore */ }
      try { port.disconnect(); } catch { /* ignore */ }
      port = null;
    }
  }

  async function maybeStart() {
    if (port || starting || !callActive) return;
    starting = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: 'auto-call', active: true, url: location.href });
      if (!res || !res.record || !callActive) return;
      port = chrome.runtime.connect({ name: `page-rec:${res.recId}` });
      port.onMessage.addListener((m) => {
        if (m && m.type === 'stop') ctl({ type: 'stop' });
      });
      port.onDisconnect.addListener(() => {
        // Service worker restarted or stopped us: drop the tap quietly.
        port = null;
        if (enc) { clearInterval(enc.timer); enc = null; }
        ctl({ type: 'stop' });
      });
      ctl({ type: 'start', mic: !!res.mic });
    } catch { /* extension reloaded */ } finally {
      starting = false;
    }
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data[TAG] !== 'tap') return;
    const m = ev.data;
    switch (m.type) {
      case 'call':
        callActive = !!m.active;
        if (callActive) maybeStart();
        else {
          if (port) ctl({ type: 'stop' });
          chrome.runtime.sendMessage({ type: 'auto-call', active: false }).catch(() => {});
        }
        break;
      case 'started':
        if (!port) { ctl({ type: 'stop' }); break; }
        enc = {
          encoder: new lamejs.Mp3Encoder(1, m.sampleRate, KBPS),
          pending: [], samples: 0, peak: 0, remotePeak: 0, localPeak: 0, remoteTracks: 0, playbackPeak: 0, playbackTracks: 0, sampleRate: m.sampleRate, timer: null,
        };
        enc.timer = setInterval(() => flush(false), FLUSH_MS);
        port.postMessage({ type: 'started', sampleRate: m.sampleRate, remote: m.remote, local: m.local });
        break;
      case 'pcm':
        if (!enc) break;
        enc.samples += m.pcm.length;
        if (m.peak > enc.peak) enc.peak = m.peak;
        if (m.remotePeak > enc.remotePeak) enc.remotePeak = m.remotePeak;
        if (m.localPeak > enc.localPeak) enc.localPeak = m.localPeak;
        if (m.remoteTracksLive > enc.remoteTracks) enc.remoteTracks = m.remoteTracksLive;
        if (m.playbackPeak > enc.playbackPeak) enc.playbackPeak = m.playbackPeak;
        if (m.playbackTracksLive > enc.playbackTracks) enc.playbackTracks = m.playbackTracksLive;
        {
          const mp3 = enc.encoder.encodeBuffer(m.pcm);
          if (mp3.length) enc.pending.push(mp3);
        }
        break;
      case 'stopped':
        finish();
        break;
      default:
        break;
    }
  });

  window.addEventListener('pagehide', () => finish());
  ctl({ type: 'hello' });
})();
