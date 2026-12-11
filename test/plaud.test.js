import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PlaudClient, PlaudError, splitParts, regionRedirect, tokenRegionBase, bareToken, DEFAULT_API_BASE,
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

test('uploadMp3 runs presign → PUT parts → merge → confirm', async () => {
  const API = 'https://api.plaud.ai';
  const fetchImpl = fakeFetch([
    [`POST ${API}/file/get_upload_presigned_url`, () => jsonResp({
      status: 0,
      data: {
        part_urls: ['https://bucket.s3.amazonaws.com/p1', 'https://bucket.s3.amazonaws.com/p2'],
        upload_id: 'up-1', object_name: 'obj/1.mp3',
      },
    })],
    ['PUT https://bucket.s3.amazonaws.com/p', (url) =>
      new Response('', { status: 200, headers: { ETag: `"etag-${url.at(-1)}"` } })],
    [`POST ${API}/file/merge_multipart`, () => jsonResp({ status: 0 })],
    [`POST ${API}/file/confirm_upload`, () => jsonResp({ status: 0, data: { id: 'file-42' } })],
  ]);
  const client = new PlaudClient({ token: 'bearer tok', fetchImpl });
  const blob = new Blob([new Uint8Array(11)]);
  const phases = [];
  const res = await client.uploadMp3(blob, {
    filename: 'Weekly sync', startTime: 1765400000000, onProgress: (p) => phases.push(p.phase),
  });

  assert.equal(res.fileId, 'file-42');
  const calls = fetchImpl.calls;
  assert.deepEqual(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`), [
    'POST /file/get_upload_presigned_url', 'PUT /p1', 'PUT /p2', 'POST /file/merge_multipart', 'POST /file/confirm_upload',
  ]);
  assert.equal(calls[0].headers.Authorization, 'bearer tok');
  assert.equal(calls[0].headers['app-platform'], 'web');
  assert.deepEqual(JSON.parse(calls[0].body), { filesize: 11, file_type: 'MP3' });
  assert.equal(calls[1].body.size, 6);
  assert.equal(calls[2].body.size, 5);
  assert.equal(calls[1].headers.Authorization, undefined, 'S3 parts must not get the Plaud token');
  assert.deepEqual(JSON.parse(calls[3].body), {
    upload_id: 'up-1', object_name: 'obj/1.mp3',
    parts: [{ Etag: 'etag-1', PartNumber: 1 }, { Etag: 'etag-2', PartNumber: 2 }],
  });
  const confirm = JSON.parse(calls[4].body);
  assert.equal(confirm.filename, 'Weekly sync');
  assert.equal(confirm.start_time, 1765400000000);
  assert.equal(confirm.session_id, 1765400000);
  assert.equal(confirm.file_type, 'MP3');
  assert.equal(confirm.scene, 101);
  assert.match(confirm.serial_number, /^[0-9a-f-]{36}$/);
  assert.deepEqual(phases, ['presign', 'upload', 'upload', 'merge', 'done']);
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
    ['POST https://api.plaud.ai/file/get_upload_presigned_url', () => jsonResp({
      status: 0, data: { part_urls: ['https://bucket.s3.amazonaws.com/p1'], upload_id: 'u', object_name: 'o' },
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
