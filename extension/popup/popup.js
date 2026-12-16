import { t, localize, formatDuration, formatSize } from '../lib/i18n.js';

const $ = (id) => document.getElementById(id);
const send = (message) => chrome.runtime.sendMessage(message);

let activeTab = null;
let pollTimer = null;
let micPermission = 'prompt';
let titleTouched = false;

function showError(text) {
  $('error').textContent = text || '';
  $('error').hidden = !text;
}

async function call(message) {
  showError('');
  const res = await send(message);
  if (!res || res.ok === false) {
    showError((res && res.error) || t('errGeneric'));
    return null;
  }
  return res;
}

async function readMicPermission() {
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    const { micWorked = false } = await chrome.storage.local.get('micWorked');
    // The popup's own permission state is not reliable: "Allow while visiting"
    // grants and the meeting page's microphone (used by auto-recording) both
    // leave it at 'prompt' or 'denied' here. A recording that already captured
    // the microphone is the real evidence.
    micPermission = micWorked ? 'granted' : status.state;
    status.onchange = () => { micPermission = micWorked ? 'granted' : status.state; renderMicBar(); };
  } catch {
    micPermission = 'prompt';
  }
}

function renderMicBar() {
  $('micBar').hidden = !($('mic').checked && micPermission !== 'granted');
}

function renderPlaud(plaud) {
  const bar = $('plaudBar');
  bar.hidden = false;
  const action = $('plaudAction');
  if (plaud && plaud.connected) {
    $('plaudText').textContent = plaud.verified === false
      ? t('plaudUnverified')
      : t(plaud.source === 'manual' ? 'plaudConnectedManual' : 'plaudConnected');
    $('plaudText').className = plaud.verified === false ? '' : 'ok';
    action.textContent = t('plaudCheck');
    action.onclick = async () => {
      action.disabled = true;
      const res = await call({ type: 'check-plaud' });
      action.disabled = false;
      if (res) renderPlaud(res.plaud);
    };
  } else {
    $('plaudText').textContent = t('plaudNotConnected');
    $('plaudText').className = 'error';
    action.textContent = t('plaudOpen');
    action.onclick = () => chrome.tabs.create({ url: 'https://web.plaud.ai/' });
  }
}

const STATUS_KEYS = {
  recording: 'stRecording',
  pending: 'stPending',
  uploading: 'stUploading',
  uploaded: 'stUploaded',
  failed: 'stFailed',
  needs_login: 'stNeedsLogin',
};

function button(label, onClick) {
  const b = document.createElement('button');
  b.className = 'link';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

function renderList(recordings) {
  const list = $('list');
  list.textContent = '';
  $('empty').hidden = recordings.length > 0;
  $('retryAll').hidden = !recordings.some((r) => ['failed', 'needs_login', 'pending'].includes(r.status));
  for (const r of recordings.slice(0, 30)) {
    const li = document.createElement('li');
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = r.title;
    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.textContent = [
      new Date(r.startedAt).toLocaleString(),
      formatDuration(r.durationMs),
      formatSize(r.size),
      r.recovered ? t('recovered') : '',
    ].filter(Boolean).join(' · ');
    const status = document.createElement('div');
    status.className = `status ${r.status}`;
    let st = t(STATUS_KEYS[r.status] || 'stPending');
    if (r.status === 'uploading' && r.progress) st += ` ${r.progress}%`;
    if ((r.status === 'failed' || r.status === 'needs_login') && r.error) st += ` — ${r.error}`;
    status.textContent = st;

    const actions = document.createElement('div');
    actions.className = 'actions';
    if (['pending', 'failed', 'needs_login'].includes(r.status) && r.size) {
      actions.append(button(t(r.status === 'pending' ? 'actUpload' : 'actRetry'), async () => {
        await call({ type: 'upload', id: r.id });
        refresh();
      }));
    }
    if (r.status === 'uploaded') {
      actions.append(button(t('actOpenPlaud'), () => chrome.tabs.create({ url: 'https://web.plaud.ai/' })));
    }
    if (r.size && r.status !== 'recording') {
      actions.append(button(t('actDownload'), () => call({ type: 'download', id: r.id })));
    }
    if (r.status !== 'recording' && r.status !== 'uploading') {
      const del = button(t('actDelete'), async () => {
        if (del.dataset.armed !== '1') {
          del.dataset.armed = '1';
          del.textContent = t('actDeleteConfirm');
          setTimeout(() => { del.dataset.armed = ''; del.textContent = t('actDelete'); }, 4000);
          return;
        }
        await call({ type: 'delete', id: r.id });
        refresh();
      });
      actions.append(del);
    }
    li.append(name, meta, status, actions);
    list.append(li);
  }
}

function renderActive(state, live) {
  $('idle').hidden = true;
  $('active').hidden = false;
  $('liveTitle').textContent = state.title;
  const ms = live && live.recording ? live.durationMs : Date.now() - state.startedAt;
  $('timer').textContent = formatDuration(ms);
  const level = live && live.level ? Math.min(1, live.level) : 0;
  $('level').style.width = `${Math.round(Math.sqrt(level) * 100)}%`;
  $('micState').textContent = state.mic
    ? (state.micOk ? t('micOn') : t('micFailed'))
    : t('micOff');
  if (!pollTimer) pollTimer = setInterval(refresh, 1000);
}

function renderIdle(settings) {
  $('active').hidden = true;
  $('idle').hidden = false;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  const recordable = activeTab && /^https?:/.test(activeTab.url || '');
  $('start').disabled = !recordable;
  $('tabInfo').textContent = recordable
    ? t('tabInfo', [activeTab.title || activeTab.url])
    : t('tabNotRecordable');
  if (!$('mic').dataset.init) {
    $('mic').checked = settings.micDefault;
    $('mic').dataset.init = '1';
  }
  renderMicBar();
}

async function refresh() {
  const state = await send({ type: 'get-state' });
  if (!state || state.ok === false) {
    showError((state && state.error) || t('errGeneric'));
    return;
  }
  renderPlaud(state.plaud);
  if (state.recording) renderActive(state.recording, state.live);
  else renderIdle(state.settings);
  renderList(state.recordings || []);
}

async function init() {
  localize();
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await readMicPermission();

  $('title').addEventListener('input', () => { titleTouched = true; });
  $('mic').addEventListener('change', renderMicBar);
  $('grantMic').addEventListener('click', () =>
    chrome.tabs.create({ url: chrome.runtime.getURL('permission/permission.html') }));
  $('openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
  $('retryAll').addEventListener('click', async () => { await call({ type: 'retry-all' }); refresh(); });

  $('start').addEventListener('click', async () => {
    $('start').disabled = true;
    const res = await call({
      type: 'start',
      tabId: activeTab.id,
      title: titleTouched ? $('title').value : '',
      mic: $('mic').checked,
    });
    $('start').disabled = false;
    if (res) refresh();
  });
  $('stop').addEventListener('click', async () => {
    $('stop').disabled = true;
    await call({ type: 'stop' });
    $('stop').disabled = false;
    refresh();
  });

  await refresh();
}

init();
