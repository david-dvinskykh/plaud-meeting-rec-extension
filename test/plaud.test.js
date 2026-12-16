import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  newPlaudFileId,
  PlaudClient, PlaudError, splitParts, chunkRanges, stripExtension, regionRedirect, tokenRegionBase, bareToken,
  readPlaudSessionFromStorage, DEFAULT_API_BASE,
} from '../extension/lib/plaud.js';

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (payload) => `${b64url({ alg: 'HS256' })}.${b64url(payload)}.sig`;

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Fake fetch that answers by "METHOD url-prefix" and records every call. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ url, method, headers: init.headers || {}, body: init.body });
    for (const [key, handler] of routes) {
      const [m, prefix] = key.split(' ');
      if (m === method && url.startsWith(prefix)) return handler(url, init, calls);
    }
    throw new Error(`unexpected ${method} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test('splitParts covers the whole file with near-equal parts', () => {
  assert.deepEqual(splitParts(10, 3), [
    { partNumber: 1, start: 0, end: 4 },
    { partNumber: 2, start: 4, end: 7 },
    { partNumber: 3, start: 7, end: 10 },
  ]);
  assert.deepEqual(splitParts(5, 1), [{ partNumber: 1, start: 0, end: 5 }]);
  const big = splitParts(1_000_003, 7);
  assert.equal(big.at(-1).end, 1_000_003);
  for (let i = 1; i < big.length; i++) assert.equal(big[i].start, big[i - 1].end);
});

test('regionRedirect reads the regional host', () => {
  assert.equal(regionRedirect({ status: -302, data: { domains: { api: 'api-euc1.plaud.ai' } } }), 'https://api-euc1.plaud.ai');
  assert.equal(regionRedirect({ msg: 'user region mismatch', data: { domains: { api: 'https://api-apse1.plaud.ai/' } } }),
    'https://api-apse1.plaud.ai');
  assert.equal(regionRedirect({ status: 0 }), null);
  assert.equal(regionRedirect(null), null);
});

test('tokenRegionBase maps JWT region claims', () => {
  assert.equal(tokenRegionBase(jwt({ region: 'aws:eu-central-1' })), 'https://api-euc1.plaud.ai');
  assert.equal(tokenRegionBase(`bearer ${jwt({ region: 'aws:ap-southeast-1' })}`), 'https://api-apse1.plaud.ai');
  assert.equal(tokenRegionBase(jwt({ region: 'us-west-2' })), DEFAULT_API_BASE);
  assert.equal(tokenRegionBase(jwt({})), null);
  assert.equal(tokenRegionBase('garbage'), null);
});

test('bareToken strips the bearer prefix', () => {
  assert.equal(bareToken('Bearer abc'), 'abc');
  assert.equal(bareToken(' bearer  abc '), 'abc');
  assert.equal(bareToken('abc'), 'abc');
});

const EU = 'https://api-euc1.plaud.ai';
const S3 = 'https://euc1-bucket.s3-accelerate.amazonaws.com/obj';

test('uploadMp3 runs the v4 flow: create → PUT parts → merge-part → confirm-audio-web', async () => {
  const fetchImpl = fakeFetch([
    [`POST ${EU}/file-app/v4/upload/create`, () => jsonResp({
      status: 0,
      data: { upload_id: 'up-1', part_urls: [`${S3}?partNumber=1`, `${S3}?partNumber=2`],
        total_chunks: 2, chunk_size: 8 },
    })],
    [`PUT ${S3}`, (url) => new Response('', { status: 200, headers: { ETag: `"etag-${url.at(-1)}"` } })],
    [`POST ${EU}/file-app/v4/upload/merge-part`, () => jsonResp({ status: 0, data: { upload_id: 'up-1' } })],
    [`POST ${EU}/file-app/v4/upload/confirm-audio-web`, () => jsonResp({
      status: 0, data: { file_id: 'a_1', node_id: 'n_1', folder_node_id: 'n_imports', task_status: 0 },
    })],
  ]);
  const client = new PlaudClient({ token: 'Bearer tok', apiBase: EU, workspaceId: 'ws_abc', deviceId: 'dev1', fetchImpl });
  const phases = [];
  const res = await client.uploadMp3(new Blob([new Uint8Array(11)]), {
    filename: 'Weekly sync', startTime: 1765400000000, onProgress: (p) => phases.push(p.phase),
  });

  assert.deepEqual(res, { fileId: 'a_1', nodeId: 'n_1', raw: res.raw });
  const calls = fetchImpl.calls;
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), [
    'POST /file-app/v4/upload/create', 'PUT /obj', 'PUT /obj',
    'POST /file-app/v4/upload/merge-part', 'POST /file-app/v4/upload/confirm-audio-web',
  ]);
  const h = calls[0].headers;
  assert.equal(h.Authorization, 'Bearer tok');
  assert.equal(h['app-platform'], 'web');
  assert.equal(h['edit-from'], 'web');
  assert.equal(h['x-scope-type'], 'workspace');
  assert.equal(h['x-scope-id'], 'ws_abc');
  assert.equal(h['x-device-id'], 'dev1');
  assert.deepEqual(JSON.parse(calls[0].body), {
    file_name: 'Weekly sync.mp3', file_size: 11, file_type: 'audio/mpeg', file_extension: 'mp3',
  });
  assert.equal(calls[1].body.size, 8, 'parts follow the server chunk_size');
  assert.equal(calls[2].body.size, 3);
  assert.equal(calls[1].headers.Authorization, undefined, 'storage parts must not get the Plaud token');
  assert.deepEqual(JSON.parse(calls[3].body), {
    upload_id: 'up-1', parts: [{ part_number: 1, etag: 'etag-1' }, { part_number: 2, etag: 'etag-2' }],
  });
  const confirm = JSON.parse(calls[4].body);
  assert.match(confirm.file_id, /^f_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/, 'client-made f_ + UUIDv7 hex');
  assert.deepEqual(confirm, {
    file_id: confirm.file_id, upload_id: 'up-1', file_name: 'Weekly sync', start_time: 1765400000000, scene_source: 101,
  });
  assert.deepEqual(phases, ['presign', 'upload', 'upload', 'merge', 'done']);
});

test('confirm retries once with the suggested name on a name conflict', async () => {
  let confirms = 0;
  const fetchImpl = fakeFetch([
    [`POST ${EU}/file-app/v4/upload/create`, () => jsonResp({ status: 0, data: { upload_id: 'u', part_urls: [S3] } })],
    [`PUT ${S3}`, () => new Response('', { status: 200, headers: { ETag: '"e"' } })],
    [`POST ${EU}/file-app/v4/upload/merge-part`, () => jsonResp({ status: 0, data: { upload_id: 'u' } })],
    [`POST ${EU}/file-app/v4/upload/confirm-audio-web`, () => (++confirms === 1
      ? jsonResp({ status: 40901, msg: 'FILE_NAME_CONFLICT', data: { suggested_name: 'Sync (1)' } })
      : jsonResp({ status: 0, data: { file_id: 'a_2', node_id: 'n_2' } }))],
  ]);
  const client = new PlaudClient({ token: 'tok', apiBase: EU, fetchImpl });
  const res = await client.uploadMp3(new Blob([new Uint8Array(4)]), { filename: 'Sync', startTime: 5 });
  assert.equal(res.fileId, 'a_2');
  assert.equal(JSON.parse(fetchImpl.calls.at(-1).body).file_name, 'Sync (1)');
});

test('a part PUT that cannot reach storage goes through the Plaud upload proxy', async () => {
  const fetchImpl = fakeFetch([
    [`POST ${EU}/file-app/v4/upload/create`, () => jsonResp({
      status: 0, data: { upload_id: 'u', part_urls: [S3] } })],
    [`PUT ${S3}`, () => { throw new TypeError('Failed to fetch'); }],
    [`PUT ${EU}/file-app/v4/upload/part`, () => jsonResp({ status: 0, data: { etag: '"px"' } })],
    [`POST ${EU}/file-app/v4/upload/merge-part`, () => jsonResp({ status: 0 })],
    [`POST ${EU}/file-app/v4/upload/confirm-audio-web`, () => jsonResp({ status: 0, data: { file_id: 'a_9' } })],
  ]);
  const client = new PlaudClient({ token: 'tok', apiBase: EU, fetchImpl });
  await client.uploadMp3(new Blob([new Uint8Array(4)]), { filename: 'x', startTime: 1 });
  const proxy = fetchImpl.calls.find((c) => c.url.includes('/upload/part?'));
  const q = new URL(proxy.url).searchParams;
  assert.equal(q.get('upload_id'), 'u');
  assert.equal(q.get('part_number'), '1');
  assert.match(q.get('file_id'), /^f_[0-9a-f]{32}$/);
  assert.equal(JSON.parse(fetchImpl.calls.at(-1).body).file_id, q.get('file_id'), 'same id for proxy and confirm');
  assert.equal(proxy.headers['Content-Type'], 'application/octet-stream');
  assert.deepEqual(JSON.parse(fetchImpl.calls.at(-2).body).parts, [{ part_number: 1, etag: 'px' }]);
});

test('falls back to the legacy /file flow when v4 answers 404', async () => {
  const API = 'https://api.plaud.ai';
  const fetchImpl = fakeFetch([
    [`POST ${API}/file-app/v4/upload/create`, () => new Response('not found', { status: 404 })],
    [`POST ${API}/file/get_upload_presigned_url`, () => jsonResp({
      status: 0, data: { part_urls: ['https://bucket.s3.amazonaws.com/p1'], upload_id: 'up-1', object_name: 'obj/1.mp3' },
    })],
    ['PUT https://bucket.s3.amazonaws.com/p', () => new Response('', { status: 200, headers: { ETag: '"e1"' } })],
    [`POST ${API}/file/merge_multipart`, () => jsonResp({ status: 0 })],
    [`POST ${API}/file/confirm_upload`, () => jsonResp({ status: 0, data: { id: 'file-42' } })],
  ]);
  const client = new PlaudClient({ token: 'tok', fetchImpl });
  const res = await client.uploadMp3(new Blob([new Uint8Array(5)]), { filename: 'Weekly sync', startTime: 1765400000000 });
  assert.equal(res.fileId, 'file-42');
  assert.deepEqual(JSON.parse(fetchImpl.calls[3].body).parts, [{ Etag: 'e1', PartNumber: 1 }]);
  const confirm = JSON.parse(fetchImpl.calls[4].body);
  assert.equal(confirm.filename, 'Weekly sync');
  assert.equal(confirm.session_id, 1765400000);
});

test('chunkRanges slices by the server chunk size and checks coverage', () => {
  assert.deepEqual(chunkRanges(11, 2, 8), [{ partNumber: 1, start: 0, end: 8 }, { partNumber: 2, start: 8, end: 11 }]);
  assert.deepEqual(chunkRanges(10, 2, 0), splitParts(10, 2));
  assert.throws(() => chunkRanges(30, 2, 8), (e) => e.code === 'upload');
});

test('stripExtension drops audio extensions only', () => {
  assert.equal(stripExtension('Sync.mp3'), 'Sync');
  assert.equal(stripExtension('Q3 v1.2'), 'Q3 v1.2');
});

test('readPlaudSessionFromStorage picks the current workspace token', () => {
  const store = {
    'pld_session.tokens': JSON.stringify({ epoch: 'e', byWsId: {
      ws_a: { token: 'tok-a', expiresAt: Date.now() + 1e6 },
      ws_b: { token: 'tok-b', expiresAt: Date.now() + 1e6 },
    } }),
    'pld_session.workspace': JSON.stringify({ currentId: 'ws_b', list: [] }),
    'pld_plaud_user_api_domain': JSON.stringify({ domain: 'https://api-euc1.plaud.ai/', timestamp: 1 }),
    pld_DEVICE_ID: '"dev123"',
  };
  assert.deepEqual(readPlaudSessionFromStorage((k) => store[k] ?? null), {
    token: 'tok-b', workspaceId: 'ws_b', apiBase: 'https://api-euc1.plaud.ai', deviceId: 'dev123',
  });
  const expired = { ...store, 'pld_session.tokens': JSON.stringify({ byWsId: { ws_b: { token: 't', expiresAt: 1 } } }) };
  assert.equal(readPlaudSessionFromStorage((k) => expired[k] ?? null), null);
  assert.equal(readPlaudSessionFromStorage(() => null), null);
});

test('follows a region redirect once', async () => {
  const fetchImpl = fakeFetch([
    ['GET https://api.plaud.ai/', () => jsonResp({ status: -302, msg: 'user region mismatch',
      data: { domains: { api: 'api-euc1.plaud.ai' } } })],
    ['GET https://api-euc1.plaud.ai/', () => jsonResp({ status: 0, data_file_list: [] })],
  ]);
  const client = new PlaudClient({ token: 'tok', fetchImpl });
  assert.equal(await client.ping(), true);
  assert.equal(client.apiBase, 'https://api-euc1.plaud.ai');
  assert.equal(fetchImpl.calls.length, 2);
});

test('401 becomes an auth error', async () => {
  const fetchImpl = fakeFetch([['GET https://api.plaud.ai/', () => jsonResp({ msg: 'unauthorized' }, 401)]]);
  const client = new PlaudClient({ token: 'tok', fetchImpl });
  await assert.rejects(client.ping(), (e) => e instanceof PlaudError && e.code === 'auth');
});

test('non-zero status with a token message becomes an auth error', async () => {
  const fetchImpl = fakeFetch([['GET https://api.plaud.ai/', () => jsonResp({ status: 401, msg: 'token expired' })]]);
  const client = new PlaudClient({ token: 'tok', fetchImpl });
  await assert.rejects(client.ping(), (e) => e.code === 'auth');
});

test('missing ETag from storage fails the upload clearly', async () => {
  const fetchImpl = fakeFetch([
    ['POST https://api.plaud.ai/file-app/v4/upload/create', () => jsonResp({
      status: 0, data: { part_urls: ['https://bucket.s3.amazonaws.com/p1'], upload_id: 'u' },
    })],
    ['PUT https://bucket.s3.amazonaws.com/', () => new Response('', { status: 200 })],
  ]);
  const client = new PlaudClient({ token: 'tok', fetchImpl });
  await assert.rejects(client.uploadMp3(new Blob([new Uint8Array(3)]), { filename: 'x', startTime: 1 }),
    (e) => e.code === 'upload' && /ETag/.test(e.message));
});

test('no token is an auth error', () => {
  assert.throws(() => new PlaudClient({ token: '' }), (e) => e.code === 'auth');
});

test('newPlaudFileId matches the web app format (f_ + UUIDv7 hex, timestamp first)', () => {
  const id = newPlaudFileId(1796999459642, () => new Uint8Array(16).fill(0xff));
  assert.equal(id, 'f_01a26583b33a7fffbfffffffffffffff');
  assert.equal(parseInt(id.slice(2, 14), 16), 1796999459642);
});

test('chunkRanges uses 5 MiB parts when Plaud sends only total_chunks', () => {
  // Real case: 55,780,992 bytes, create returned 11 part URLs and no chunk_size.
  const size = 55_780_992;
  const r = chunkRanges(size, 11, 0);
  assert.equal(r.length, 11);
  for (const p of r.slice(0, -1)) assert.equal(p.end - p.start, 5 * 1024 * 1024);
  assert.equal(r[10].end, size);
  assert.ok(r[10].end - r[10].start > 0);
});
