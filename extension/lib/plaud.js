// Client for the Plaud web API (the same endpoints web.plaud.ai uses).
//
// Plaud has no public API for consumer accounts. Its developer platform
// ("Plaud Embedded", docs.plaud.ai) only serves partner apps and does not put
// files into a personal Plaud library. This module therefore follows the
// upload flow of the Plaud web app, as documented by the open-source clients
// arbuzmell/plaud-api and yannelli/plaud-api-laravel:
//
//   1. POST /file/get_upload_presigned_url   {filesize, file_type}
//   2. PUT  each presigned S3 part URL        (raw bytes, collect ETags)
//   3. POST /file/merge_multipart             {upload_id, object_name, parts}
//   4. POST /file/confirm_upload              {upload_id, object_name, filename, ...}
//
// These endpoints are unofficial and may change without notice.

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

export class PlaudClient {
  /**
   * @param {object} opts
   * @param {string} opts.token   Bearer token captured from web.plaud.ai.
   * @param {string} [opts.apiBase] Regional API host.
   * @param {typeof fetch} [opts.fetchImpl]
   */
  constructor({ token, apiBase, fetchImpl } = {}) {
    if (!token) throw new PlaudError('No Plaud session', { code: 'auth' });
    this.token = bareToken(token);
    this.apiBase = normalizeBase(apiBase || tokenRegionBase(this.token) || DEFAULT_API_BASE);
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  headers() {
    return {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/plain, */*',
      Authorization: `bearer ${this.token}`,
      'app-platform': 'web',
      'edit-from': 'web',
    };
  }

  async request(method, path, body, { retriedRegion = false } = {}) {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${this.apiBase}${path}${method === 'GET' ? `${sep}r=${Math.random()}` : ''}`;
    let resp;
    try {
      resp = await this.fetch(url, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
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
      return this.request(method, path, body, { retriedRegion: true });
    }
    if (!resp.ok) {
      throw new PlaudError(`Plaud API ${resp.status}: ${text.slice(0, 200)}`, {
        status: resp.status, body: text.slice(0, 300),
      });
    }
    if (json && typeof json.status === 'number' && json.status !== 0) {
      const msg = json.msg || json.message || `status ${json.status}`;
      const auth = /token|login|auth/i.test(msg);
      throw new PlaudError(`Plaud API: ${msg}`, {
        code: auth ? 'auth' : 'api', status: resp.status, body: text.slice(0, 300),
      });
    }
    return json;
  }

  /** Cheap authenticated call used to check that the captured session works. */
  async ping() {
    await this.request('GET', '/file/simple/web?skip=0&limit=1&is_trash=0&sort_by=start_time&is_desc=true');
    return true;
  }

  /**
   * Uploads an MP3 blob into the user's Plaud library.
   * @param {Blob} blob
   * @param {object} meta
   * @param {string} meta.filename   Title shown in Plaud.
   * @param {number} meta.startTime  Recording start, epoch ms.
   * @param {(p: {phase: string, done: number, total: number}) => void} [meta.onProgress]
   * @returns {Promise<{fileId: string|null, raw: any}>}
   */
  async uploadMp3(blob, { filename, startTime, onProgress = () => {} }) {
    const fileType = 'MP3';
    onProgress({ phase: 'presign', done: 0, total: blob.size });
    const presign = await this.request('POST', '/file/get_upload_presigned_url', {
      filesize: blob.size,
      file_type: fileType,
    });
    const data = (presign && presign.data) || presign || {};
    let partUrls = data.part_urls;
    if (typeof partUrls === 'string') partUrls = [partUrls];
    if ((!Array.isArray(partUrls) || !partUrls.length) && typeof data.url === 'string') {
      partUrls = [data.url];
    }
    const uploadId = data.upload_id;
    const objectName = data.object_name;
    if (!Array.isArray(partUrls) || !partUrls.length || !uploadId || !objectName) {
      throw new PlaudError('Plaud presign response is missing part_urls/upload_id/object_name', {
        code: 'upload', body: JSON.stringify(presign).slice(0, 300),
      });
    }

    const ranges = splitParts(blob.size, partUrls.length);
    const parts = [];
    let sent = 0;
    for (const range of ranges) {
      const chunk = blob.slice(range.start, range.end);
      let resp;
      try {
        resp = await this.fetch(partUrls[range.partNumber - 1], {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk,
          credentials: 'omit',
        });
      } catch (e) {
        throw new PlaudError(`Upload of part ${range.partNumber} failed: ${e.message}`, { code: 'network' });
      }
      if (!resp.ok) {
        const t = await resp.text().catch(() => '');
        throw new PlaudError(`Storage rejected part ${range.partNumber}: ${resp.status} ${t.slice(0, 200)}`, {
          code: 'upload', status: resp.status,
        });
      }
      const etag = (resp.headers.get('ETag') || '').replace(/"/g, '');
      if (!etag) {
        throw new PlaudError('Storage did not return an ETag for the uploaded part', { code: 'upload' });
      }
      parts.push({ Etag: etag, PartNumber: range.partNumber });
      sent += chunk.size;
      onProgress({ phase: 'upload', done: sent, total: blob.size });
    }

    onProgress({ phase: 'merge', done: blob.size, total: blob.size });
    await this.request('POST', '/file/merge_multipart', {
      upload_id: uploadId,
      object_name: objectName,
      parts,
    });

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
    const fileId = payload.id || payload.file_id || payload.fileId || null;
    onProgress({ phase: 'done', done: blob.size, total: blob.size });
    return { fileId, raw: payload };
  }
}
