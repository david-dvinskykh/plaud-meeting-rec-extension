// Runs in the page's MAIN world at document_start on meeting sites.
//
// Chrome only lets an extension capture a tab after the user invokes it
// (click or shortcut), so automatic recording cannot use tabCapture. Instead
// this script watches the page's own WebRTC connections and audio output: it
// collects what the page plays to its speakers and the remote audio tracks (the
// other participants) and the local microphone track the
// meeting app already opened, mixes them with Web Audio and hands 16-bit PCM to
// the isolated content script (content.js), which encodes MP3 and streams it to
// the extension. Nothing here changes what the meeting sends or plays.
(() => {
  if (window.__plaudRecTap) return;
  Object.defineProperty(window, '__plaudRecTap', { value: true });

  const TAG = '__plaudRec';
  const SAMPLE_RATE = 48000;
  const INACTIVE_GRACE_MS = 6000;
  const UI_GRACE_MS = 2500;

  // Some apps open their WebRTC connection already in the lobby (Meet does) and
  // keep it after you leave, so on those hosts the call counts as active only
  // while the in-call "leave" button is on screen. The icon ligature is
  // language-independent; the labels cover the UI languages we know of.
  const LEAVE_LABEL = /leave call|leave meeting|покинуть звонок|выйти из звонка|завершить звонок|вийти з дзвінка|залишити дзвінок|opuść połączenie|opuść spotkanie|anruf verlassen|salir de la llamada|quitter l'appel/i;
  function hasLeaveButton() {
    for (const b of document.querySelectorAll('button')) {
      const label = b.getAttribute('aria-label') || '';
      if (LEAVE_LABEL.test(label)) return true;
      const icon = b.querySelector('i, span[class*="icon"], span[class*="symbol"]');
      if (icon && icon.textContent.trim() === 'call_end') return true;
    }
    return false;
  }
  const UI_CHECKS = {
    'meet.google.com': hasLeaveButton,
  };
  const uiCheck = UI_CHECKS[location.hostname] || null;
  let uiInCall = !uiCheck;
  let uiOffSince = 0;

  const peers = new Set();
  const remoteTracks = new Set();
  const localTracks = new Set();
  // Audio of the user's own screen/tab share: the other participants hear it,
  // so it is recorded like their voices, whatever the microphone setting.
  const shareTracks = new Set();
  // What the page itself plays through Web Audio. Google Meet decodes the other
  // participants in its own audio graph and plays it to AudioContext.destination;
  // its WebRTC receiver tracks then carry silence, so this is the only place
  // their voices can be heard from inside the page.
  const playbackTracks = new Set();
  const ownContexts = new WeakSet();
  const playbackTaps = new WeakMap(); // AudioContext -> MediaStreamAudioDestinationNode
  let active = false;
  let inactiveTimer = null;
  let rec = null; // { ctx, mix, proc, sources: Map<track, node>, mic }

  const post = (data) => window.postMessage({ [TAG]: 'tap', ...data }, location.origin);

  // ------------------------------------------------------------------ call state
  function isLive(pc) {
    const s = pc.connectionState || pc.iceConnectionState;
    return s === 'connected' || s === 'completed' || s === 'disconnected';
  }

  function recompute() {
    const now = uiCheck ? uiInCall && [...peers].some(isLive) : [...peers].some(isLive);
    if (now) {
      clearTimeout(inactiveTimer);
      inactiveTimer = null;
      if (!active) {
        active = true;
        post({ type: 'call', active: true });
      }
    } else if (active && !inactiveTimer) {
      // Short grace period: ICE restarts and renegotiation close peers briefly.
      inactiveTimer = setTimeout(() => {
        inactiveTimer = null;
        const live = [...peers].some(isLive) && (!uiCheck || uiInCall);
        if (!live) {
          active = false;
          post({ type: 'call', active: false });
        }
      }, uiCheck && !uiInCall ? 0 : INACTIVE_GRACE_MS);
    }
  }

  function addTrack(track, set) {
    if (!track || track.kind !== 'audio' || set.has(track)) return;
    if (set === localTracks && shareTracks.has(track)) return;
    set.add(track);
    track.addEventListener('ended', () => {
      set.delete(track);
      detachTrack(track);
    });
    attachTrack(track);
  }

  function watch(pc) {
    peers.add(pc);
    const onState = () => {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') peers.delete(pc);
      recompute();
    };
    pc.addEventListener('connectionstatechange', onState);
    pc.addEventListener('iceconnectionstatechange', onState);
    pc.addEventListener('signalingstatechange', onState);
    pc.addEventListener('track', (ev) => addTrack(ev.track, remoteTracks));
    const close = pc.close;
    pc.close = function (...args) {
      try { return close.apply(this, args); } finally { peers.delete(pc); recompute(); }
    };
  }

  // ------------------------------------------------------------------ hooks
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    const Orig = window[name];
    if (typeof Orig !== 'function' || Orig.__plaudWrapped) continue;
    const Wrapped = new Proxy(Orig, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        try { watch(pc); } catch { /* never break the meeting */ }
        return pc;
      },
      get(target, prop, receiver) {
        if (prop === '__plaudWrapped') return true;
        return Reflect.get(target, prop, receiver);
      },
    });
    window[name] = Wrapped;
  }

  const md = navigator.mediaDevices;
  if (md && typeof md.getUserMedia === 'function') {
    const gum = md.getUserMedia.bind(md);
    md.getUserMedia = async function (constraints) {
      const stream = await gum(constraints);
      try { for (const t of stream.getAudioTracks()) addTrack(t, localTracks); } catch { /* ignore */ }
      return stream;
    };
  }

  if (md && typeof md.getDisplayMedia === 'function') {
    const gdm = md.getDisplayMedia.bind(md);
    md.getDisplayMedia = async function (constraints) {
      const stream = await gdm(constraints);
      try { for (const t of stream.getAudioTracks()) addTrack(t, shareTracks); } catch { /* ignore */ }
      return stream;
    };
  }

  if (window.RTCRtpSender && RTCRtpSender.prototype.replaceTrack) {
    const replace = RTCRtpSender.prototype.replaceTrack;
    RTCRtpSender.prototype.replaceTrack = function (track) {
      try { addTrack(track, localTracks); } catch { /* ignore */ }
      return replace.apply(this, arguments);
    };
  }

  // ------------------------------------------------------------------ playback tap
  // Every node the page connects to its AudioContext's speakers is also connected
  // to a MediaStreamAudioDestinationNode of the same context; that stream's track
  // goes into the recording. The page's own output is left as it was.
  function tapFor(ctx) {
    let tap = playbackTaps.get(ctx);
    if (!tap) {
      tap = ctx.createMediaStreamDestination();
      playbackTaps.set(ctx, tap);
      const track = tap.stream.getAudioTracks()[0];
      if (track) addTrack(track, playbackTracks);
    }
    return tap;
  }

  function patchAudio(win) {
    try {
      const AN = win.AudioNode;
      const Dest = win.AudioDestinationNode;
      const Ctx = win.AudioContext;
      if (!AN || !Dest || !Ctx || AN.prototype.connect.__plaud) return;
      const connect = AN.prototype.connect;
      const disconnect = AN.prototype.disconnect;
      const isSpeakers = (node, dest) => dest instanceof Dest && node.context instanceof Ctx
        && dest.context === node.context && !ownContexts.has(node.context);
      const wrappedConnect = function (dest, output, input) {
        const result = connect.apply(this, arguments);
        try {
          if (isSpeakers(this, dest)) connect.call(this, tapFor(this.context), output || 0);
        } catch { /* never break the meeting */ }
        return result;
      };
      const wrappedDisconnect = function (dest) {
        const result = disconnect.apply(this, arguments);
        try {
          if (arguments.length && isSpeakers(this, dest)) {
            const tap = playbackTaps.get(this.context);
            if (tap) disconnect.call(this, tap);
          }
        } catch { /* not connected to the tap */ }
        return result;
      };
      wrappedConnect.__plaud = true;
      AN.prototype.connect = wrappedConnect;
      AN.prototype.disconnect = wrappedDisconnect;
    } catch { /* ignore */ }
  }
  patchAudio(window);

  // Same-origin frames (Meet keeps an about:blank one) have their own AudioNode.
  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
    if (desc && desc.get) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
        ...desc,
        get() {
          const win = desc.get.call(this);
          try { if (win && win.location.origin === location.origin) patchAudio(win); } catch { /* cross-origin */ }
          return win;
        },
      });
    }
  } catch { /* ignore */ }

  // ------------------------------------------------------------------ recorder
  function attachTrack(track) {
    if (!rec || rec.sources.has(track) || track.readyState !== 'live') return;
    if (localTracks.has(track) && !rec.mic) return;
    try {
      const stream = new MediaStream([track]);
      // Chrome delivers silence from a remote WebRTC track to Web Audio unless
      // a media element is also consuming it; a muted element is enough.
      let sink = null;
      if (remoteTracks.has(track) || shareTracks.has(track)) {
        sink = new Audio();
        sink.muted = true;
        sink.srcObject = stream;
        sink.play().catch(() => {});
      }
      const node = rec.ctx.createMediaStreamSource(stream);
      node.__plaudSink = sink;
      // Bus "remote" = what the other side says or shares; "local" = own mic.
      node.connect(localTracks.has(track) ? rec.localBus
        : playbackTracks.has(track) ? rec.playBus
          : shareTracks.has(track) ? rec.remoteBus : rec.rtcBus);
      rec.sources.set(track, node);
    } catch { /* track not usable by Web Audio */ }
  }

  function detachTrack(track) {
    if (!rec) return;
    const node = rec.sources.get(track);
    if (!node) return;
    try { node.disconnect(); } catch { /* ignore */ }
    if (node.__plaudSink) { node.__plaudSink.srcObject = null; }
    rec.sources.delete(track);
  }

  function start({ mic }) {
    if (rec) return;
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    ownContexts.add(ctx);
    const mix = ctx.createGain();
    mix.channelCount = 1;
    mix.channelCountMode = 'explicit';
    mix.channelInterpretation = 'speakers';
    // Buses: "remote" = what the other side says or shares, "local" = own mic.
    // The other participants reach "remote" either from the page's playback
    // (playBus) or from the WebRTC receiver tracks (rtcBus); while playback
    // carries sound the WebRTC path is muted so voices are not recorded twice.
    const remoteBus = ctx.createGain();
    const localBus = ctx.createGain();
    const playBus = ctx.createGain();
    const rtcBus = ctx.createGain();
    playBus.connect(remoteBus);
    rtcBus.connect(remoteBus);
    const remoteMeter = ctx.createAnalyser();
    const localMeter = ctx.createAnalyser();
    const playMeter = ctx.createAnalyser();
    remoteMeter.fftSize = localMeter.fftSize = playMeter.fftSize = 4096;
    playBus.connect(playMeter);
    remoteBus.connect(mix); remoteBus.connect(remoteMeter);
    localBus.connect(mix); localBus.connect(localMeter);
    // Microphones arrive much hotter than the decoded voices (peaks of 3.0 were
    // seen). A compressor evens the two sides out and keeps peaks under 1.0.
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.knee.value = 12;
    comp.ratio.value = 8;
    comp.attack.value = 0.003;
    comp.release.value = 0.25;
    const makeup = ctx.createGain();
    makeup.gain.value = 1.6;
    mix.connect(comp); comp.connect(makeup);
    const meterBuf = new Float32Array(4096);
    const meterPeak = (an) => {
      an.getFloatTimeDomainData(meterBuf);
      let p = 0;
      for (let i = 0; i < meterBuf.length; i++) { const a = Math.abs(meterBuf[i]); if (a > p) p = a; }
      return p;
    };
    let playHeardAt = 0;
    // ScriptProcessor needs no module URL, so it works under any page CSP.
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (ev) => {
      const f32 = ev.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(f32.length);
      let peak = 0;
      for (let i = 0; i < f32.length; i++) {
        const v = Math.max(-1, Math.min(1, f32[i]));
        const a = v < 0 ? -v : v;
        if (a > peak) peak = a;
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      const playbackPeak = meterPeak(playMeter);
      const now = ctx.currentTime;
      if (playbackPeak > 0.001) playHeardAt = now;
      rtcBus.gain.setTargetAtTime(now - playHeardAt < 3 && playHeardAt ? 0 : 1, now, 0.05);
      const remotePeak = meterPeak(remoteMeter);
      const localPeak = meterPeak(localMeter);
      const remoteTracksLive = [...rec.sources.keys()].filter((t) => remoteTracks.has(t)).length;
      const playbackTracksLive = [...rec.sources.keys()].filter((t) => playbackTracks.has(t)).length;
      window.postMessage({ [TAG]: 'tap', type: 'pcm', pcm, peak, remotePeak, localPeak, playbackPeak,
        remoteTracksLive, playbackTracksLive }, location.origin, [pcm.buffer]);
    };
    makeup.connect(proc);
    proc.connect(ctx.destination); // output stays silent; needed for the callback to run
    rec = { ctx, mix, remoteBus, localBus, playBus, rtcBus, comp, makeup, proc, sources: new Map(), mic: !!mic };
    for (const t of remoteTracks) attachTrack(t);
    for (const t of localTracks) attachTrack(t);
    for (const t of shareTracks) attachTrack(t);
    for (const t of playbackTracks) attachTrack(t);
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    post({ type: 'started', sampleRate: ctx.sampleRate, remote: remoteTracks.size, playback: playbackTracks.size,
      local: rec.mic ? localTracks.size : 0 });
  }

  function stop() {
    const r = rec;
    rec = null;
    if (!r) { post({ type: 'stopped' }); return; }
    try { r.proc.onaudioprocess = null; r.proc.disconnect(); r.mix.disconnect(); r.remoteBus.disconnect(); r.localBus.disconnect(); r.playBus.disconnect(); r.rtcBus.disconnect(); r.comp.disconnect(); r.makeup.disconnect(); } catch { /* ignore */ }
    for (const node of r.sources.values()) {
      try { node.disconnect(); } catch { /* ignore */ }
      if (node.__plaudSink) node.__plaudSink.srcObject = null;
    }
    r.ctx.close().catch(() => {});
    post({ type: 'stopped' });
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data[TAG] !== 'ctl') return;
    const { type } = ev.data;
    if (type === 'hello') post({ type: 'call', active });
    else if (type === 'start') start(ev.data);
    else if (type === 'stop') stop();
  });

  if (uiCheck) {
    setInterval(() => {
      let on = false;
      try { on = uiCheck(); } catch { /* DOM in flux */ }
      if (on) {
        uiOffSince = 0;
        if (!uiInCall) { uiInCall = true; recompute(); }
      } else if (uiInCall) {
        // Short debounce: the controls bar re-renders when layouts change.
        if (!uiOffSince) uiOffSince = Date.now();
        else if (Date.now() - uiOffSince >= UI_GRACE_MS) { uiInCall = false; recompute(); }
      }
    }, 1000);
  }

  window.addEventListener('pagehide', () => { if (rec) stop(); });
})();
