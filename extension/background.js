// Service worker: recording lifecycle, Plaud session capture, upload queue,
// notifications and badge.
import { detectPlatform, defaultTitle } from './lib/platforms.js';
import {
  PlaudClient, PlaudError, bareToken, normalizeBase, readPlaudSessionFromStorage,
} from './lib/plaud.js';
import {
  newId, putRecording, getRecording, updateRecording, listRecordings, getBlob, deleteRecording,
} from './lib/db.js';

const OFFSCREEN_URL = 'offscreen/offscreen.html';
const MAX_AUTO_RETRIES = 5;

export const DEFAULT_SETTINGS = {
  autoUpload: true,
  micDefault: true,
  saveLocalCopy: false,
  detectMeetings: true,
  apiBase: '',
  manualToken: '',
};

const msg = (key, subs) => chrome.i18n.getMessage(key, subs) || key;

async function getSettings() {
  return chrome.storage.local.get(DEFAULT_SETTINGS);
}

async function getState() {
  const { recording = null } = await chrome.storage.session.get('recording');
  return recording;
}

async function setState(recording) {
  await chrome.storage.session.set({ recording });
}

// ---------------------------------------------------------------------------
// Keep-alive while long work (uploads) runs in the service worker. Extension
// API calls reset the idle timer.
let keepAliveUsers = 0;
let keepAliveTimer = null;
function keepAlive(on) {
  keepAliveUsers += on ? 1 : -1;
  if (keepAliveUsers > 0 && !keepAliveTimer) {
    keepAliveTimer = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  } else if (keepAliveUsers <= 0 && keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
    keepAliveUsers = 0;
  }
}

// ---------------------------------------------------------------------------
// Offscreen document

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return contexts.length > 0;
}

let creatingOffscreen = null;
async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA', 'BLOBS'],
      justification: 'Capture meeting tab audio and microphone, encode MP3 and export recordings.',
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

const liveDownloads = new Map(); // downloadId -> blob URL

async function maybeCloseOffscreen() {
  if (await getState()) return;
  if (liveDownloads.size) return;
  if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
}

async function toOffscreen(message) {
  const res = await chrome.runtime.sendMessage({ target: 'offscreen', ...message });
  if (!res) throw new Error('No response from the recorder');
  return res;
}

// ---------------------------------------------------------------------------
// Feedback: system notification + in-page toast with its own sound.

async function toast(tabId, text, kind) {
  if (tabId == null) return;
  const payload = { type: 'toast', text, kind };
  try {
    await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    // Tab has no content script yet (not a known meeting site): inject it.
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['content/content.js'] });
      await chrome.tabs.sendMessage(tabId, payload);
    } catch { /* restricted page or no access: system notification only */ }
  }
}

async function notify(kind, title, message, tabId) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
    priority: kind === 'error' ? 2 : 0,
  });
  let target = tabId;
  if (target == null) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    target = active && active.id;
  }
  await toast(target, `${title}. ${message}`, kind);
}

async function refreshBadge() {
  const rec = await getState();
  if (rec) {
    await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
    await chrome.action.setBadgeText({ text: 'REC' });
    await chrome.action.setTitle({ title: msg('badgeRecording', [rec.title]) });
    return;
  }
  const all = await listRecordings();
  const attention = all.filter((r) => r.status === 'failed' || r.status === 'needs_login').length;
  await chrome.action.setBadgeBackgroundColor({ color: '#f29900' });
  await chrome.action.setBadgeText({ text: attention ? String(attention) : '' });
  await chrome.action.setTitle({ title: msg('actionTitle') });
}

// ---------------------------------------------------------------------------
// Recording

async function startRecording({ tabId, title, mic }) {
  if (await getState()) throw new Error(msg('errAlreadyRecording'));
  const tab = await chrome.tabs.get(tabId);
  const platform = detectPlatform(tab.url || '');
  let host = '';
  try { host = new URL(tab.url).hostname; } catch { /* chrome:// etc. */ }

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
  } catch (e) {
    throw new Error(`${msg('errCapture')} (${e.message})`);
  }

  const settings = await getSettings();
  const useMic = mic === undefined ? settings.micDefault : !!mic;
  const startedAt = Date.now();
  const rec = {
    id: newId(),
    title: (title && title.trim()) || defaultTitle(platform ? platform.name : host, new Date(startedAt), tab.title),
    platform: platform ? platform.id : 'other',
    platformName: platform ? platform.name : host,
    startedAt,
    durationMs: 0,
    size: 0,
    status: 'recording',
    mic: useMic,
    attempts: 0,
  };
  await putRecording(rec);

  await ensureOffscreen();
  let res;
  try {
    res = await toOffscreen({ type: 'start', recId: rec.id, streamId, mic: useMic });
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  if (!res.ok) {
    await deleteRecording(rec.id);
    await maybeCloseOffscreen();
    throw new Error(`${msg('errCapture')} (${res.error})`);
  }

  const state = { recId: rec.id, tabId, title: rec.title, startedAt, mic: useMic, micOk: res.micOk };
  await setState(state);
  await refreshBadge();
  await toast(tabId, msg('toastStarted'), 'start');
  if (useMic && !res.micOk) {
    await notify('warn', msg('micMissingTitle'), msg('micMissingBody'), tabId);
  }
  return state;
}

async function stopRecording(reason = 'user') {
  const state = await getState();
  if (!state) return null;
  let res;
  try {
    res = await toOffscreen({ type: 'stop' });
  } catch (e) {
    res = { ok: false, error: e.message };
  }
  await setState(null);

  const durationMs = res.ok ? res.durationMs : Date.now() - state.startedAt;
  const size = res.ok ? res.size : (await getBlob(state.recId)).size;
  let rec;
  if (!size) {
    rec = await updateRecording(state.recId, {
      status: 'failed', durationMs, size, error: res.error || msg('errEmpty'), errorCode: 'empty',
    });
  } else {
    rec = await updateRecording(state.recId, { status: 'pending', durationMs, size });
  }
  await refreshBadge();
  const why = reason === 'tab-closed' ? msg('stopReasonTabClosed') : '';
  await toast(state.tabId, `${msg('toastStopped')} ${why}`.trim(), 'stop');

  const settings = await getSettings();
  if (size && settings.saveLocalCopy) {
    await downloadRecording(state.recId).catch((e) => console.warn('local copy failed', e));
  }
  if (size && settings.autoUpload) {
    uploadRecording(state.recId).catch((e) => console.error(e));
  } else {
    await maybeCloseOffscreen();
  }
  return rec;
}

/** Recovers a recording interrupted by a browser crash or extension reload. */
async function recoverInterrupted() {
  const state = await getState();
  if (!state || await hasOffscreen()) return;
  await setState(null);
  const blob = await getBlob(state.recId);
  await updateRecording(state.recId, blob.size
    ? { status: 'pending', size: blob.size, durationMs: Date.now() - state.startedAt, recovered: true }
    : { status: 'failed', size: 0, error: msg('errEmpty'), errorCode: 'empty' });
  await refreshBadge();
}

// ---------------------------------------------------------------------------
// Plaud session capture

async function getCapturedAuth() {
  const { plaudAuth = null } = await chrome.storage.session.get('plaudAuth');
  return plaudAuth;
}

let lastCaptured = '';
async function onPlaudToken(token, apiBase, path, scope = {}) {
  const fromFileApi = path.startsWith('/file');
  const current = await getCapturedAuth();
  // Prefer tokens the web app sends to /file* (those are the ones that can upload).
  if (current && current.fromFileApi && !fromFileApi && Date.now() - current.capturedAt < 3600e3) return;
  const workspaceId = scope.workspaceId || (current && current.workspaceId) || null;
  const deviceId = scope.deviceId || (current && current.deviceId) || null;
  if (current && current.token === token && current.workspaceId === workspaceId) {
    if (Date.now() - current.capturedAt > 60e3) {
      await chrome.storage.session.set({ plaudAuth: { ...current, capturedAt: Date.now() } });
    }
    return;
  }
  await chrome.storage.session.set({
    plaudAuth: { token, apiBase, workspaceId, deviceId, fromFileApi, capturedAt: Date.now(), source: 'web' },
  });
  if (lastCaptured !== token) {
    lastCaptured = token;
    retryWaiting({ onlyLogin: true }).catch(() => {});
  }
}

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return; // our own requests
    let url;
    try { url = new URL(details.url); } catch { return; }
    if (!/^api[\w-]*\.plaud\.ai$/i.test(url.hostname)) return;
    const headers = details.requestHeaders || [];
    const get = (name) => (headers.find((h) => h.name.toLowerCase() === name) || {}).value || '';
    const auth = get('authorization');
    if (!/^bearer\s+\S+/i.test(auth)) return;
    const scope = {
      workspaceId: get('x-scope-type') === 'workspace' ? get('x-scope-id') || null : null,
      deviceId: get('x-device-id') || null,
    };
    onPlaudToken(bareToken(auth), url.origin, url.pathname, scope).catch(() => {});
  },
  { urls: ['https://*.plaud.ai/*'] },
  ['requestHeaders', 'extraHeaders'],
);

const SESSION_KEYS = [
  'pld_session.tokens', 'pld_session.workspace', 'pld_plaud_user_api_domain', 'pld_DEVICE_ID', 'pld_tokenstr',
];

async function readSessionFromPlaudTab() {
  const tabs = await chrome.tabs.query({ url: 'https://web.plaud.ai/*' });
  for (const tab of tabs) {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: (keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])),
        args: [SESSION_KEYS],
      });
      const values = (res && res.result) || {};
      const session = readPlaudSessionFromStorage((k) => values[k]);
      if (session) return session;
    } catch { /* tab not ready */ }
  }
  return null;
}

/** Returns {token, apiBase, workspaceId, deviceId, source} or null when no Plaud session is available. */
async function resolveAuth() {
  const settings = await getSettings();
  const override = settings.apiBase ? normalizeBase(settings.apiBase) : null;
  const captured = await getCapturedAuth();
  if (captured && captured.workspaceId) {
    return { ...captured, apiBase: override || captured.apiBase, source: 'web' };
  }
  const fromTab = await readSessionFromPlaudTab();
  if (fromTab) {
    return {
      token: fromTab.token,
      apiBase: override || fromTab.apiBase || (captured && captured.apiBase),
      workspaceId: fromTab.workspaceId,
      deviceId: fromTab.deviceId,
      source: 'tab',
    };
  }
  if (captured) return { ...captured, apiBase: override || captured.apiBase, source: 'web' };
  if (settings.manualToken) {
    return {
      token: bareToken(settings.manualToken), apiBase: override,
      workspaceId: settings.workspaceId || null, source: 'manual',
    };
  }
  return null;
}

async function plaudStatus({ check = false } = {}) {
  const auth = await resolveAuth();
  if (!auth) return { connected: false };
  if (!check) return { connected: true, source: auth.source };
  try {
    const client = new PlaudClient(auth);
    await client.ping();
    return { connected: true, verified: true, source: auth.source, apiBase: client.apiBase };
  } catch (e) {
    if (e instanceof PlaudError && e.code === 'auth') {
      if (auth.source === 'web') await chrome.storage.session.remove('plaudAuth');
      return { connected: false, error: e.message };
    }
    return { connected: true, verified: false, source: auth.source, error: e.message };
  }
}

// ---------------------------------------------------------------------------
// Upload

const uploading = new Set();

async function uploadRecording(id, { silent = false } = {}) {
  if (uploading.has(id)) return getRecording(id);
  const rec = await getRecording(id);
  if (!rec || rec.status === 'recording' || rec.status === 'uploaded') return rec;

  const auth = await resolveAuth();
  if (!auth) {
    const r = await updateRecording(id, { status: 'needs_login', error: msg('errNeedLogin'), errorCode: 'auth' });
    await refreshBadge();
    await maybeCloseOffscreen();
    if (!silent) await notify('error', msg('uploadNeedsLoginTitle'), msg('uploadNeedsLoginBody'));
    return r;
  }

  uploading.add(id);
  keepAlive(true);
  try {
    await updateRecording(id, { status: 'uploading', progress: 0, error: null, errorCode: null });
    const blob = await getBlob(id);
    const client = new PlaudClient(auth);
    let lastPct = -1;
    const { fileId } = await client.uploadMp3(blob, {
      filename: rec.title,
      startTime: rec.startedAt,
      onProgress: ({ done, total }) => {
        const pct = total ? Math.floor((done / total) * 100) : 0;
        if (pct - lastPct >= 5 || pct === 100) {
          lastPct = pct;
          updateRecording(id, { progress: pct }).catch(() => {});
        }
      },
    });
    const done = await updateRecording(id, {
      status: 'uploaded', progress: 100, plaudFileId: fileId, uploadedAt: Date.now(),
    });
    if (!silent) await notify('ok', msg('uploadOkTitle'), msg('uploadOkBody', [rec.title]));
    return done;
  } catch (e) {
    const isAuth = e instanceof PlaudError && e.code === 'auth';
    if (isAuth && auth.source === 'web') await chrome.storage.session.remove('plaudAuth');
    const r = await updateRecording(id, {
      status: isAuth ? 'needs_login' : 'failed',
      error: e.message,
      errorCode: e instanceof PlaudError ? e.code : 'unknown',
      attempts: (rec.attempts || 0) + 1,
      progress: 0,
    });
    if (!silent) {
      await notify('error',
        isAuth ? msg('uploadNeedsLoginTitle') : msg('uploadFailTitle'),
        isAuth ? msg('uploadNeedsLoginBody') : msg('uploadFailBody', [e.message]));
    }
    return r;
  } finally {
    uploading.delete(id);
    keepAlive(false);
    await refreshBadge();
    await maybeCloseOffscreen();
  }
}

async function retryWaiting({ onlyLogin = false } = {}) {
  const all = await listRecordings();
  const todo = all.filter((r) => r.status === 'needs_login' ||
    (!onlyLogin && (r.status === 'pending' || r.status === 'uploading' ||
      (r.status === 'failed' && r.errorCode !== 'empty' && (r.attempts || 0) < MAX_AUTO_RETRIES))));
  if (!todo.length) return;
  const settings = await getSettings();
  if (!settings.autoUpload) return;
  if (!(await resolveAuth())) return;
  for (const r of todo) {
    if (r.status === 'uploading' && uploading.has(r.id)) continue;
    await uploadRecording(r.id, { silent: true });
  }
  const after = await listRecordings();
  const ok = after.filter((r) => todo.some((x) => x.id === r.id) && r.status === 'uploaded').length;
  if (ok) await notify('ok', msg('uploadOkTitle'), msg('retryOkBody', [String(ok)]));
}

// ---------------------------------------------------------------------------
// Local copy

function safeFilename(title) {
  return (title || 'recording').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
}

async function downloadRecording(id) {
  const rec = await getRecording(id);
  if (!rec) throw new Error('Recording not found');
  await ensureOffscreen();
  const { url, error } = await toOffscreen({ type: 'blob-url', recId: id });
  if (!url) throw new Error(error || 'Could not prepare the file');
  const downloadId = await chrome.downloads.download({
    url,
    filename: `Plaud Meeting Recorder/${safeFilename(rec.title)}.mp3`,
    conflictAction: 'uniquify',
  });
  liveDownloads.set(downloadId, url);
  return downloadId;
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!liveDownloads.has(delta.id) || !delta.state) return;
  if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
    const url = liveDownloads.get(delta.id);
    liveDownloads.delete(delta.id);
    await toOffscreen({ type: 'revoke', url }).catch(() => {});
    await maybeCloseOffscreen();
  }
});

// ---------------------------------------------------------------------------
// Events

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-recording') return;
  try {
    if (await getState()) {
      await stopRecording('shortcut');
    } else {
      const target = tab || (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
      await startRecording({ tabId: target.id });
    }
  } catch (e) {
    await notify('error', msg('errTitle'), e.message);
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  if (state && state.tabId === tabId) await stopRecording('tab-closed');
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'retry-uploads') retryWaiting().catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.alarms.create('retry-uploads', { periodInMinutes: 15 });
  const current = await chrome.storage.local.get(null);
  await chrome.storage.local.set({ ...DEFAULT_SETTINGS, ...current });
  await recoverInterrupted();
  await refreshBadge();
});

chrome.runtime.onStartup.addListener(async () => {
  await recoverInterrupted();
  await refreshBadge();
  retryWaiting().catch(() => {});
});

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'capture-ended': {
      const state = await getState();
      if (state && state.recId === message.recId) await stopRecording('capture-ended');
      return { ok: true };
    }
    case 'get-state': {
      const recording = await getState();
      let live = null;
      if (recording && await hasOffscreen()) live = await toOffscreen({ type: 'status' }).catch(() => null);
      return {
        recording, live,
        plaud: await plaudStatus(),
        settings: await getSettings(),
        recordings: await listRecordings(),
      };
    }
    case 'start':
      return { ok: true, state: await startRecording(message) };
    case 'stop':
      return { ok: true, recording: await stopRecording('user') };
    case 'upload':
      return { ok: true, recording: await uploadRecording(message.id) };
    case 'download':
      return { ok: true, downloadId: await downloadRecording(message.id) };
    case 'delete': {
      const state = await getState();
      if (state && state.recId === message.id) throw new Error(msg('errDeleteWhileRecording'));
      await deleteRecording(message.id);
      await refreshBadge();
      return { ok: true };
    }
    case 'rename':
      return { ok: true, recording: await updateRecording(message.id, { title: String(message.title || '').slice(0, 200) }) };
    case 'check-plaud':
      return { ok: true, plaud: await plaudStatus({ check: true }) };
    case 'retry-all':
      await retryWaiting();
      return { ok: true };
    case 'meeting-detected': {
      const settings = await getSettings();
      const recording = await getState();
      const platform = detectPlatform((sender.tab && sender.tab.url) || message.url || '');
      return {
        show: !!platform && settings.detectMeetings && !recording,
        platform: platform && platform.name,
        text: platform ? msg('toastMeetingDetected', [platform.name]) : '',
      };
    }
    default:
      return { ok: false, error: `Unknown message ${message.type}` };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;
  handleMessage(message, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: e.message }));
  return true;
});

recoverInterrupted().then(refreshBadge).catch(() => {});
