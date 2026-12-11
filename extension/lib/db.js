// IndexedDB storage shared by the service worker, the offscreen recorder and the popup.
// Encoded MP3 data is written in chunks while recording, so a crash or a closed
// browser never loses more than a few seconds of audio.

const DB_NAME = 'plaud-meeting-rec';
const DB_VERSION = 1;

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('recordings')) {
        const s = db.createObjectStore('recordings', { keyPath: 'id' });
        s.createIndex('startedAt', 'startedAt');
      }
      if (!db.objectStoreNames.contains('chunks')) {
        const c = db.createObjectStore('chunks', { autoIncrement: true });
        c.createIndex('recId', 'recId');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function tx(storeNames, mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    let result;
    Promise.resolve(fn(t)).then((r) => { result = r; }, reject);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
  }));
}

function reqP(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function newId() {
  return `rec_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function putRecording(rec) {
  return tx(['recordings'], 'readwrite', (t) => reqP(t.objectStore('recordings').put(rec)));
}

export function getRecording(id) {
  return tx(['recordings'], 'readonly', (t) => reqP(t.objectStore('recordings').get(id)));
}

export async function updateRecording(id, patch) {
  return tx(['recordings'], 'readwrite', async (t) => {
    const store = t.objectStore('recordings');
    const cur = await reqP(store.get(id));
    if (!cur) return null;
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    await reqP(store.put(next));
    return next;
  });
}

export async function listRecordings() {
  const all = await tx(['recordings'], 'readonly', (t) => reqP(t.objectStore('recordings').getAll()));
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export function addChunk(recId, seq, data) {
  return tx(['chunks'], 'readwrite', (t) => reqP(t.objectStore('chunks').add({ recId, seq, data })));
}

export async function getBlob(recId) {
  const chunks = await tx(['chunks'], 'readonly', (t) =>
    reqP(t.objectStore('chunks').index('recId').getAll(IDBKeyRange.only(recId))));
  chunks.sort((a, b) => a.seq - b.seq);
  return new Blob(chunks.map((c) => c.data), { type: 'audio/mpeg' });
}

export function deleteRecording(id) {
  return tx(['recordings', 'chunks'], 'readwrite', async (t) => {
    t.objectStore('recordings').delete(id);
    const idx = t.objectStore('chunks').index('recId');
    const keys = await reqP(idx.getAllKeys(IDBKeyRange.only(id)));
    for (const k of keys) t.objectStore('chunks').delete(k);
  });
}
