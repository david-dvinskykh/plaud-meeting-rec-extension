import { t, localize } from '../lib/i18n.js';

const $ = (id) => document.getElementById(id);
const DEFAULTS = {
  autoUpload: true, micDefault: true, saveLocalCopy: false, detectMeetings: true, autoRecord: true, apiBase: '', manualToken: '',
};
const CHECKS = ['autoUpload', 'micDefault', 'saveLocalCopy', 'detectMeetings', 'autoRecord'];
const TEXTS = ['apiBase', 'manualToken'];

let savedTimer = null;
function flashSaved() {
  $('saved').textContent = t('optSaved');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => { $('saved').textContent = ''; }, 1500);
}

function renderPlaud(plaud) {
  const el = $('plaudStatus');
  if (plaud && plaud.connected) {
    el.className = plaud.verified === false ? '' : 'ok';
    el.textContent = plaud.verified === false
      ? `${t('plaudUnverified')} ${plaud.error || ''}`
      : t(plaud.source === 'manual' ? 'plaudConnectedManual' : 'plaudConnected');
  } else {
    el.className = 'error';
    el.textContent = `${t('plaudNotConnected')} ${(plaud && plaud.error) || ''}`;
  }
}

async function renderMic() {
  try {
    const status = await navigator.permissions.query({ name: 'microphone' });
    const draw = () => {
      $('micStatus').textContent = status.state === 'granted' ? t('micGranted') : t('micNotGranted');
      $('grantMic').hidden = status.state === 'granted';
    };
    status.onchange = draw;
    draw();
  } catch {
    $('micStatus').textContent = '';
  }
}

async function init() {
  localize();
  const settings = await chrome.storage.local.get(DEFAULTS);
  for (const k of CHECKS) {
    $(k).checked = !!settings[k];
    $(k).addEventListener('change', async () => {
      await chrome.storage.local.set({ [k]: $(k).checked });
      flashSaved();
    });
  }
  for (const k of TEXTS) {
    $(k).value = settings[k] || '';
    $(k).addEventListener('change', async () => {
      await chrome.storage.local.set({ [k]: $(k).value.trim() });
      flashSaved();
    });
  }
  $('grantMic').addEventListener('click', () =>
    chrome.tabs.create({ url: chrome.runtime.getURL('permission/permission.html') }));
  $('shortcuts').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
  $('openPlaud').addEventListener('click', () => chrome.tabs.create({ url: 'https://web.plaud.ai/' }));
  $('checkPlaud').addEventListener('click', async () => {
    $('checkPlaud').disabled = true;
    const res = await chrome.runtime.sendMessage({ type: 'check-plaud' });
    $('checkPlaud').disabled = false;
    renderPlaud(res && res.plaud);
  });
  await renderMic();
  const state = await chrome.runtime.sendMessage({ type: 'get-state' });
  renderPlaud(state && state.plaud);
}

init();
