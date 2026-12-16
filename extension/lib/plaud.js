// Client for the Plaud web API (the same endpoints web.plaud.ai uses).
//
// Plaud has no public API for consumer accounts. Its developer platform
// ("Plaud Embedded", docs.plaud.ai) only serves partner apps and does not put
// files into a personal Plaud library. This module follows the upload flow the
// Plaud web app (web.plaud.ai, build 4.48) was observed to use in Dec 2026:
//
//   1. POST /file-app/v4/upload/create
//        {file_name, file_size, file_type, file_extension}
//        -> data {upload_id, part_urls[], chunk_size?, total_chunks?}
//      The client picks the file id itself: "f_" + a UUIDv7 without dashes.
//   2. PUT  each part URL (S3 multipart), one `chunk_size` slice per URL,
//        collect the ETag of each part. Fallback when the bucket is not
//        reachable: PUT /file-app/v4/upload/part?upload_id&part_number&file_id
//        (application/octet-stream, answers data.etag).
//   3. POST /file-app/v4/upload/merge-part   {upload_id, parts:[{part_number, etag}]}
//   4. POST /file-app/v4/upload/confirm-audio-web
//        {file_id, upload_id, file_name, start_time, scene_source: 101}
//        -> data {file_id, node_id, folder_node_id, task_status, ...}
//
// Every call carries the session token plus the workspace scope headers
// (x-scope-type: workspace, x-scope-id: ws_...). The older /file/* flow
// (get_upload_presigned_url -> merge_multipart -> confirm_upload) is kept as a
// fallback for accounts that still answer 404 on the v4 endpoints.
//
// These endpoints are unofficial and may change without notice.

/** scene_source value web.plaud.ai sends to confirm-audio-web (observed in build 4.48). */
/**
 * File id the web app generates before uploading: "f_" + UUIDv7 hex (48-bit
 * millisecond timestamp, version 7, variant 10, random rest). The server
 * rejects confirm-audio-web without it ("file_id is required").
 */
export function newPlaudFileId(now = Date.now(), random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  const b = random(16);
  let ts = BigInt(now);
  for (let i = 5; i >= 0; i--) { b[i] = Number(ts & 0xffn); ts >>= 8n; }
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  return 'f_' + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export const SCENE_SOURCE_WEB = 101;

export const DEFAULT_API_BASE = 'https://api.plaud.ai';

export class PlaudError extends Error {
  constructor(message, { code = 'api', status = 0, body = null } = {}) {
    super(message);
    this.name = 'PlaudError';
    this.code = code; // 'auth' | 'api' | 'network' | 'upload'
    this.status = status;
    this.body = body;
  }
}

/** True when a Plaud JSON envelope asks the client to use another regional host. */
export function regionRedirect(body) {
  if (!body || typeof body !== 'object') return null;
  const mismatch = body.status === -302 || body.msg === 'user region mismatch';
  if (!mismatch) return null;
  const domains = body.data && body.data.domains;
  const host = domains && (domains.api || domains.host);
  if (!host) return null;
  return normalizeBase(host.startsWith('http') ? host : `https://${host}`);
}

export function normalizeBase(base) {
  return String(base || DEFAULT_API_BASE).replace(/\/+$/, '');
}

/** Accepts "bearer xxx", "Bearer xxx" or a bare JWT and returns the bare token. */
export function bareToken(token) {
  return String(token || '').trim().replace(/^bearer\s+/i, '');
}

/** Reads the region claim of a Plaud JWT, used to pick the regional API host. */
export function tokenRegionBase(token) {
  try {
    const payload = bareToken(token).split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    const region = json.region || json.rg;
    if (!region || typeof region !== 'string') return null;
    if (/^us|^default$/i.test(region)) return DEFAULT_API_BASE;
    const short = region
      .toLowerCase()
      .replace(/^aws:/, '')
      .replace(/^eu-central-1$/, 'euc1')
      .replace(/^ap-southeast-1$/, 'apse1');
    return /^[a-z0-9]+$/.test(short) ? `https://api-${short}.plaud.ai` : null;
  } catch {
    return null;
  }
}

/**
 * Splits `size` bytes into `count` contiguous ranges of near-equal length,
 * the same way the reference clients cut a file across presigned part URLs.
 */
export function splitParts(size, count) {
  if (count < 1) throw new Error('count must be >= 1');
  const ranges = [];
  let start = 0;
  let remaining = size;
  for (let i = 0; i < count; i++) {
    const left = count - i;
    const len = left === 1 ? remaining : Math.ceil(remaining / left);
    ranges.push({ partNumber: i + 1, start, end: start + len });
    start += len;
    remaining -= len;
  }
  return ranges;
}

/** S3 multipart minimum for every part except the last (5 MiB). */
export const PLAUD_CHUNK_SIZE = 5 * 1024 * 1024;

/**
 * Splits a file into fixed-size chunks, one per presigned URL. Without a
 * chunk_size from the server, Plaud counts parts in 5 MiB chunks
 * (total_chunks = ceil(size / 5 MiB)); splitting evenly instead makes parts
 * smaller than S3's 5 MiB minimum and merge-part fails with "internal error".
 */
export function chunkRanges(size, count, chunkSize) {
  if (!chunkSize || chunkSize <= 0) {
    if (count === 1) return splitParts(size, 1);
    if (Math.ceil(size / PLAUD_CHUNK_SIZE) === count) chunkSize = PLAUD_CHUNK_SIZE;
    else return splitParts(size, count);
  }
  const ranges = [];
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    const end = i === count - 1 ? size : Math.min(size, start + chunkSize);
    ranges.push({ partNumber: i + 1, start, end });
  }
  if (size > count * chunkSize || ranges.some((r) => r.end <= r.start)) {
    throw new PlaudError(`Chunk plan does not cover the file (${count} parts of ${chunkSize} for ${size} bytes)`,
      { code: 'upload' });
  }
  return ranges;
}

/** "Weekly sync.mp3" -> "Weekly sync"; the library shows titles without extension. */
export function stripExtension(name) {
  return String(name || '').replace(/\.(mp3|m4a|wav|ogg|opus|webm)$/i, '');
}

export class PlaudClient {
  /**
   * @param {object} opts
   * @param {string} opts.token        Bearer token of the web.plaud.ai session.
   * @param {string} [opts.apiBase]    Regional API host, e.g. https://api-euc1.plaud.ai.
   * @param {string} [opts.workspaceId] Current workspace (ws_...), sent as x-scope-id.
   * @param {string} [opts.deviceId]   Optional x-device-id of the web session.
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ token, apiBase, workspaceId, deviceId, fetchImpl } = {}) {
    if (!token) throw new PlaudError('No Plaud session', { code: 'auth' });
    this.token = bareToken(token);
    this.apiBase = normalizeBase(apiBase || tokenRegionBase(this.token) || DEFAULT_API_BASE);
    this.workspaceId = workspaceId || null;
    this.deviceId = deviceId || null;
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  headers(extra = {}) {
    const h = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      Authorization: `Bearer ${this.token}`,
      'app-platform': 'web',
      'edit-from': 'web',
      'app-language': 'en',
    };
    if (this.workspaceId) {
      h['x-scope-type'] = 'workspace';
      h['x-scope-id'] = this.workspaceId;
    }
    if (this.deviceId) h['x-device-id'] = this.deviceId;
    try {
      h['x-timezone-iana'] = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch { /* ignore */ }
    return { ...h, ...extra };
  }

  async request(method, path, body, { retriedRegion = false, raw = false, headers, okStatuses = [0] } = {}) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${this.apiBase}${path}${method === 'GET' ? `${sep}r=${Math.random()}` : ''}`;
    let resp;
    try {
      resp = await this.fetch(url, {
        method,
        headers: this.headers(headers),
        body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
        credentials: 'omit',
      });
    } catch (e) {
      throw new PlaudError(`Network error calling Plaud: ${e.message}`, { code: 'network' });
    }
    const text = await resp.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new PlaudError('Plaud session expired — open web.plaud.ai and sign in', {
        code: 'auth', status: resp.status, body: text.slice(0, 300),
      });
    }
    const redirect = regionRedirect(json);
    if (redirect && !retriedRegion && redirect !== this.apiBase) {
      this.apiBase = redirect;
      return this.request(method, path, body, { retriedRegion: true, raw, headers, okStatuses });
    }
    if (!resp.ok) {
      throw new PlaudError(`Plaud API ${resp.status}: ${text.slice(0, 200)}`, {
        status: resp.status, body: text.slice(0, 300),
      });
    }
    if (okStatuses && json && typeof json.status === 'number' && !okStatuses.includes(json.status)) {
      const msg = json.msg || json.message || `status ${json.status}`;
      const auth = /token|login|auth/i.test(msg);
      throw new PlaudError(`Plaud API: ${msg}`, {
        code: auth ? 'auth' : 'api', status: resp.status, body: text.slice(0, 300),
      });
    }
    return json;
  }

  /** Cheap authenticated call used to check that the session works. */
  async ping() {
    await this.request('GET', '/mem-app/v4/workspace/bootstrap');
    return true;
  }

  /**
   * Uploads an MP3 blob into the user's Plaud library ("Imports" folder).
   * @param {Blob} blob
   * @param {object} meta
   * @param {string} meta.filename   Title shown in Plaud.
   * @param {number} meta.startTime  Recording start, epoch ms.
   * @param {(p: {phase: string, done: number, total: number}) => void} [meta.onProgress]
   * @returns {Promise<{fileId: string|null, nodeId: string|null, raw: any}>}
   */
  async uploadMp3(blob, { filename, startTime, onProgress = () => {} }) {
    try {
      return await this.uploadV4(blob, { filename, startTime, onProgress });
    } catch (e) {
      if (e instanceof PlaudError && e.status === 404) {
        return this.uploadLegacy(blob, { filename, startTime, onProgress });
      }
      throw e;
    }
  }

  async uploadV4(blob, { filename, startTime, onProgress }) {
    // Label every failure with the step it came from, so an opaque server
    // message such as "internal error" still says where the upload broke.
    let step = 'create';
    try {
      return await this.uploadV4Steps(blob, { filename, startTime, onProgress }, (s) => { step = s; });
    } catch (e) {
      if (e instanceof PlaudError && !e.step) {
        e.step = step;
        e.message = `${e.message} [${step}]`;
      }
      throw e;
    }
  }

  async uploadV4Steps(blob, { filename, startTime, onProgress }, setStep) {
    const title = stripExtension(filename) || 'Meeting';
    const start = Number.isFinite(startTime) ? Math.round(startTime) : Date.now();
    onProgress({ phase: 'presign', done: 0, total: blob.size });
    setStep('create');
    const created = await this.request('POST', '/file-app/v4/upload/create', {
      file_name: `${title}.mp3`,
      file_size: blob.size,
      file_type: 'audio/mpeg',
      file_extension: 'mp3',
    });
    const data = (created && created.data) || {};
    let partUrls = data.part_urls;
    if (typeof partUrls === 'string') partUrls = [partUrls];
    const uploadId = data.upload_id;
    // web.plaud.ai derives the id's timestamp from the recording start.
    const fileId = data.file_id || newPlaudFileId(start);
    if (!Array.isArray(partUrls) || !partUrls.length || !uploadId) {
      throw new PlaudError('Plaud upload/create response is missing part_urls/upload_id', {
        code: 'upload', body: JSON.stringify(created).slice(0, 300),
      });
    }
    if (data.total_chunks && Number(data.total_chunks) !== partUrls.length) {
      throw new PlaudError('Plaud returned a different number of part URLs than chunks', { code: 'upload' });
    }
    const ranges = chunkRanges(blob.size, partUrls.length, Number(data.chunk_size) || 0);

    const parts = [];
    let sent = 0;
    for (const range of ranges) {
      setStep(`part ${range.partNumber}/${ranges.length}`);
      const chunk = blob.slice(range.start, range.end);
      const etag = await this.putPart(partUrls[range.partNumber - 1], chunk, {
        uploadId, fileId, partNumber: range.partNumber,
      });
      parts.push({ part_number: range.partNumber, etag });
      sent += chunk.size;
      onProgress({ phase: 'upload', done: sent, total: blob.size });
    }

    onProgress({ phase: 'merge', done: blob.size, total: blob.size });
    setStep('merge');
    await this.request('POST', '/file-app/v4/upload/merge-part', { upload_id: uploadId, parts });

    setStep('confirm');
    // web.plaud.ai 4.48 always sends scene_source 101 (its web-import constant);
    // the server rejects the confirm with status -1800406 when it is missing.
    const confirmBody = {
      file_id: fileId, upload_id: uploadId, file_name: title, start_time: start, scene_source: SCENE_SOURCE_WEB,
    };
    let confirmed = await this.request('POST', '/file-app/v4/upload/confirm-audio-web', confirmBody,
      { okStatuses: null });
    if (confirmed && typeof confirmed.status === 'number' && confirmed.status !== 0) {
      // FILE_NAME_CONFLICT: the web app retries with the name the server suggests.
      const suggested = confirmed.data && confirmed.data.suggested_name;
      if (!suggested || suggested === title) {
        throw new PlaudError(`Plaud API: ${confirmed.msg || 'confirm failed'}`, {
          code: 'api', body: JSON.stringify(confirmed).slice(0, 300),
        });
      }
      confirmed = await this.request('POST', '/file-app/v4/upload/confirm-audio-web',
        { ...confirmBody, file_name: suggested });
    }
    const payload = (confirmed && confirmed.data) || {};
    onProgress({ phase: 'done', done: blob.size, total: blob.size });
    return { fileId: payload.file_id || fileId, nodeId: payload.node_id || null, raw: payload };
  }

  /** PUTs one part straight to storage; falls back to Plaud's upload proxy on network errors. */
  async putPart(url, chunk, { uploadId, fileId, partNumber }) {
    let resp;
    try {
      resp = await this.fetch(url, { method: 'PUT', body: chunk, credentials: 'omit' });
    } catch (e) {
      const q = new URLSearchParams({ upload_id: uploadId, part_number: String(partNumber) });
      if (fileId) q.set('file_id', fileId);
      const proxied = await this.request('PUT', `/file-app/v4/upload/part?${q}`, chunk, {
        raw: true, headers: { 'Content-Type': 'application/octet-stream' },
      }).catch((err) => {
        throw new PlaudError(`Upload of part ${partNumber} failed: ${e.message}; proxy: ${err.message}`,
          { code: 'network' });
      });
      const etag = proxied && proxied.data && proxied.data.etag;
      if (!etag) throw new PlaudError('Plaud upload proxy did not return an ETag', { code: 'upload' });
      return String(etag).replace(/"/g, '');
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => '');
      throw new PlaudError(`Storage rejected part ${partNumber}: ${resp.status} ${t.slice(0, 200)}`, {
        code: 'upload', status: resp.status === 404 ? 0 : resp.status,
      });
    }
    const etag = (resp.headers.get('ETag') || '').replace(/"/g, '');
    if (!etag) throw new PlaudError('Storage did not return an ETag for the uploaded part', { code: 'upload' });
    return etag;
  }

  /** Pre-v4 flow (/file/*), kept for accounts that do not serve the v4 endpoints. */
  async uploadLegacy(blob, { filename, startTime, onProgress }) {
    const fileType = 'MP3';
    onProgress({ phase: 'presign', done: 0, total: blob.size });
    const presign = await this.request('POST', '/file/get_upload_presigned_url', {
      filesize: blob.size,
      file_type: fileType,
    });
    const data = (presign && presign.data) || presign || {};
    let partUrls = data.part_urls;
    if (typeof partUrls === 'string') partUrls = [partUrls];
    if ((!Array.isArray(partUrls) || !partUrls.length) && typeof data.url === 'string') partUrls = [data.url];
    const uploadId = data.upload_id;
    const objectName = data.object_name;
    if (!Array.isArray(partUrls) || !partUrls.length || !uploadId || !objectName) {
      throw new PlaudError('Plaud presign response is missing part_urls/upload_id/object_name', {
        code: 'upload', body: JSON.stringify(presign).slice(0, 300),
      });
    }
    const parts = [];
    let sent = 0;
    for (const range of splitParts(blob.size, partUrls.length)) {
      const chunk = blob.slice(range.start, range.end);
      const resp = await this.fetch(partUrls[range.partNumber - 1], {
        method: 'PUT', body: chunk, credentials: 'omit',
      }).catch((e) => {
        throw new PlaudError(`Upload of part ${range.partNumber} failed: ${e.message}`, { code: 'network' });
      });
      if (!resp.ok) {
        throw new PlaudError(`Storage rejected part ${range.partNumber}: ${resp.status}`, { code: 'upload' });
      }
      const etag = (resp.headers.get('ETag') || '').replace(/"/g, '');
      if (!etag) throw new PlaudError('Storage did not return an ETag for the uploaded part', { code: 'upload' });
      parts.push({ Etag: etag, PartNumber: range.partNumber });
      sent += chunk.size;
      onProgress({ phase: 'upload', done: sent, total: blob.size });
    }
    onProgress({ phase: 'merge', done: blob.size, total: blob.size });
    await this.request('POST', '/file/merge_multipart', { upload_id: uploadId, object_name: objectName, parts });
    const start = Number.isFinite(startTime) ? Math.round(startTime) : Date.now();
    const confirmed = await this.request('POST', '/file/confirm_upload', {
      upload_id: uploadId,
      object_name: objectName,
      scene: 101,
      is_tmp: 0,
      support_mul_summ: true,
      file_type: fileType,
      filename,
      start_time: start,
      session_id: Math.floor(start / 1000),
      serial_number: crypto.randomUUID(),
    });
    const payload = (confirmed && confirmed.data) || confirmed || {};
    onProgress({ phase: 'done', done: blob.size, total: blob.size });
    return { fileId: payload.id || payload.file_id || null, nodeId: null, raw: payload };
  }
}

/**
 * Reads the web app's session out of web.plaud.ai localStorage values.
 * Runs in the page (via chrome.scripting) and must stay self-contained.
 * @returns {{token: string, workspaceId: string|null, apiBase: string|null, deviceId: string|null} | null}
 */
export function readPlaudSessionFromStorage(get) {
  const parse = (v) => { try { return JSON.parse(v); } catch { return null; } };
  const tokens = parse(get('pld_session.tokens'));
  const ws = parse(get('pld_session.workspace'));
  const domain = parse(get('pld_plaud_user_api_domain'));
  const byWs = (tokens && tokens.byWsId) || {};
  const wsId = (ws && ws.currentId) || Object.keys(byWs)[0] || null;
  let token = wsId && byWs[wsId] && byWs[wsId].token;
  if (token && byWs[wsId].expiresAt && byWs[wsId].expiresAt < Date.now()) token = null;
  if (!token) {
    const legacy = get('pld_tokenstr');
    if (legacy) token = legacy;
  }
  if (!token) return null;
  const rawDev = get('pld_DEVICE_ID');
  const dev = rawDev ? String(parse(rawDev) ?? rawDev) : null;
  return {
    token: String(token).replace(/^bearer\s+/i, ''),
    workspaceId: wsId,
    apiBase: domain && typeof domain.domain === 'string' ? domain.domain.replace(/\/+$/, '') : null,
    deviceId: dev,
  };
}
