// Chrome cannot show a microphone prompt from the offscreen recorder, so the
// permission is granted once here, on a visible extension page.
import { t, localize } from '../lib/i18n.js';

localize();
const result = document.getElementById('result');

document.getElementById('grant').addEventListener('click', async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    await chrome.storage.local.set({ micWorked: true });
    result.className = 'ok';
    result.textContent = t('permGranted');
    setTimeout(() => window.close(), 1500);
  } catch (e) {
    result.className = 'error';
    result.textContent = `${t('permDenied')} (${e.name})`;
  }
});
