// Offscreen document: owns the MediaStreams, mixes tab audio with the microphone,
// encodes MP3 on the fly (lamejs) and persists the encoded data to IndexedDB.
import { addChunk, getBlob } from '../lib/db.js';

/* global lamejs */

const SAMPLE_RATE = 48000;
const KBPS = 64;
const FLUSH_MS = 5000;

let session = null;

function floatToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function concatBytes(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(new Uint8Array(p.buffer, p.byteOffset, p.length), off);
    off += p.length;
  }
  return out;
}

async function flush(s) {
  if (!s.pending.length) return;
  const bytes = concatBytes(s.pending);
  s.pending = [];
  s.size += bytes.length;
  await addChunk(s.recId, s.seq++, bytes.buffer);
}

async function start({ recId, streamId, mic }) {
  if (session) throw new Error('Already recording');

  const tabStream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
    video: false,
  });

  let micStream = null;
  let micError = null;
  if (mic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (e) {
      micError = e && e.name ? `${e.name}: ${e.message}` : String(e);
    }
  }

  const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
  await ctx.audioWorklet.addModule('recorder-worklet.js');

  const tabSource = ctx.createMediaStreamSource(tabStream);
  // Capturing a tab mutes it for the user; route it back to the speakers.
  tabSource.connect(ctx.destination);

  const mix = ctx.createGain();
  mix.channelCount = 1;
  mix.channelCountMode = 'explicit';
  mix.channelInterpretation = 'speakers';
  tabSource.connect(mix);

  let micSource = null;
  if (micStream) {
    micSource = ctx.createMediaStreamSource(micStream);
    micSource.connect(mix);
  }

  const worklet = new AudioWorkletNode(ctx, 'pcm-collector', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  mix.connect(worklet);
  // Keep the worklet in the rendered graph without making it audible.
  const sink = ctx.createGain();
  sink.gain.value = 0;
  worklet.connect(sink);
  sink.connect(ctx.destination);

  const encoder = new lamejs.Mp3Encoder(1, ctx.sampleRate, KBPS);

  const s = {
    recId, ctx, tabStream, micStream, worklet, encoder,
    pending: [], seq: 0, size: 0, samples: 0, level: 0,
    startedAt: Date.now(), flushTimer: null, writing: Promise.resolve(),
  };

  worklet.port.onmessage = (ev) => {
    const { pcm, peak } = ev.data;
    s.samples += pcm.length;
    s.level = peak;
    const mp3 = encoder.encodeBuffer(floatToInt16(pcm));
    if (mp3.length) s.pending.push(mp3);
  };

  s.flushTimer = setInterval(() => {
    s.writing = s.writing.then(() => flush(s)).catch((e) => console.error('flush failed', e));
  }, FLUSH_MS);

  for (const track of tabStream.getAudioTracks()) {
    track.addEventListener('ended', () => {
      chrome.runtime.sendMessage({ type: 'capture-ended', recId }).catch(() => {});
    });
  }

  session = s;
  return { ok: true, micOk: !!micStream, micError };
}

async function stop() {
  const s = session;
  if (!s) return { ok: false, error: 'Not recording' };
  session = null;
  clearInterval(s.flushTimer);
  try { s.worklet.port.onmessage = null; s.worklet.disconnect(); } catch (_) { /* ignore */ }
  const tail = s.encoder.flush();
  if (tail.length) s.pending.push(tail);
  await s.writing;
  await flush(s);
  for (const t of s.tabStream.getTracks()) t.stop();
  if (s.micStream) for (const t of s.micStream.getTracks()) t.stop();
  await s.ctx.close().catch(() => {});
  const durationMs = Math.round((s.samples / s.ctx.sampleRate) * 1000);
  return { ok: true, durationMs, size: s.size };
}

const objectUrls = new Set();

async function handle(msg) {
  switch (msg.type) {
    case 'start':
      return start(msg);
    case 'stop':
      return stop();
    case 'status':
      return session
        ? { recording: true, recId: session.recId, level: session.level,
            durationMs: Math.round((session.samples / session.ctx.sampleRate) * 1000) }
        : { recording: false };
    case 'blob-url': {
      const blob = await getBlob(msg.recId);
      const url = URL.createObjectURL(blob);
      objectUrls.add(url);
      return { url, size: blob.size };
    }
    case 'revoke':
      if (objectUrls.delete(msg.url)) URL.revokeObjectURL(msg.url);
      return { ok: true, remaining: objectUrls.size };
    default:
      return { ok: false, error: `Unknown offscreen message ${msg.type}` };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  handle(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: e && e.message ? e.message : String(e) }));
  return true;
});
