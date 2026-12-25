import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { harness } from './helpers/componentHarness.mjs';
import { copyDocuments } from './copy-contracts-to-r2.mjs';
import { cleanupContractDocuments } from '../supabase/functions/_shared/contract-maintenance.mjs';
import { contractStorageHandler } from '../supabase/functions/_shared/contract-storage.mjs';
import { presign, r2FromEnv } from '../supabase/functions/_shared/r2-storage.mjs';

const settings = {
  SUPABASE_URL: 'https://example.test', SUPABASE_ANON_KEY: 'anon-key', SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com', R2_BUCKET: 'contracts',
  R2_ACCESS_KEY_ID: 'access-id', R2_SECRET_ACCESS_KEY: 'very-secret',
};
const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/** In-memory R2 answering the S3 calls the client makes, two entries per page. */
function fakeR2(initial = {}, { failDelete = false } = {}) {
  const files = new Map(Object.entries(initial));
  const requests = [];
  const etag = (body) => `"${createHash('md5').update(body).digest('hex')}"`;
  const send = async (input, { method, headers = {}, body }) => {
    const url = new URL(input);
    requests.push({ method, url, headers });
    const key = decodeURIComponent(url.pathname).replace(/^\/contracts\/?/, '');
    if (method === 'PUT') {
      if (files.has(key)) return new Response('<Error><Code>PreconditionFailed</Code></Error>', { status: 412 });
      const bytes = Buffer.from(await new Response(body).arrayBuffer());
      files.set(key, bytes);
      return new Response(null, { headers: { etag: etag(bytes) } });
    }
    if (method === 'DELETE') {
      if (failDelete) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500 });
      files.delete(key);
      return new Response(null, { status: 204 });
    }
    if (key) return new Response(files.get(key));
    const prefix = url.searchParams.get('prefix');
    const entries = new Map();
    for (const [name, content] of files) {
      if (!name.startsWith(prefix)) continue;
      const [first, ...rest] = name.slice(prefix.length).split('/');
      entries.set(first, rest.length ? `<CommonPrefixes><Prefix>${escapeXml(prefix + first)}/</Prefix></CommonPrefixes>`
        : `<Contents><Key>${escapeXml(name)}</Key><LastModified>2026-12-24T00:00:00.000Z</LastModified><ETag>${etag(content).replaceAll('"', '&quot;')}</ETag><Size>${content.length}</Size></Contents>`);
    }
    const all = [...entries.values()];
    const start = Number(url.searchParams.get('continuation-token') || 0);
    const more = start + 2 < all.length;
    return new Response(`<ListBucketResult><Name>contracts</Name><IsTruncated>${more}</IsTruncated>${
      more ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ''}${all.slice(start, start + 2).join('')}</ListBucketResult>`);
  };
  return { files, requests, send, bucket: r2FromEnv((name) => settings[name], send) };
}

function call({ role = 'editor', contracts = [7], method = 'GET', query = '', body, token = 'session-token', r2 = fakeR2(), env = settings } = {}) {
  const lookup = (result) => ({ select() { return this; }, eq(_, value) { this.value = value; return this; },
    async single() { return result(this.value); }, async maybeSingle() { return result(this.value); } });
  const handler = contractStorageHandler({
    env: (name) => env[name], fetch: r2.send,
    createClient: (_url, key) => key === 'service-key' ? { from: () => lookup(() => ({ data: { role } })) } : {
      auth: { getUser: async () => token === 'session-token' ? { data: { user: { id: 'u' } } } : { error: new Error('bad') } },
      from: () => lookup((id) => ({ data: contracts.includes(id) ? { id } : null })),
    },
  });
  return handler(new Request(`https://example.test/contract-storage${query}`, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {}, ...(body ? { body: JSON.stringify(body) } : {}),
  }));
}
const at = (path, action = 'download') => `?${new URLSearchParams({ action, path })}`;

test('request signing matches the published AWS Signature V4 example', async () => {
  const url = await presign({
    method: 'GET', origin: 'https://examplebucket.s3.amazonaws.com', path: '/test.txt', region: 'us-east-1', expiresIn: 86400,
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(new URL(url).searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});

test('document access follows the stored role and contract visibility', async () => {
  const upload = { method: 'POST', body: { path: 'uploads/7/a.pdf', size: 4 } };
  assert.equal((await call({ token: null, query: at('uploads/7/a.pdf') })).status, 401);
  assert.equal((await call({ token: 'forged', query: at('uploads/7/a.pdf') })).status, 401);
  assert.equal((await call({ role: 'staff', query: at('uploads/7/a.pdf') })).status, 403);
  for (const role of ['viewer', 'approver']) {
    assert.equal((await call({ role, query: at('uploads/7/a.pdf') })).status, 200);
    assert.equal((await call({ role, ...upload })).status, 403);
    assert.equal((await call({ role, method: 'DELETE', query: at('uploads/7/a.pdf') })).status, 403);
  }
  for (const role of ['editor', 'admin']) assert.equal((await call({ role, ...upload })).status, 200);
  assert.equal((await call({ query: at('uploads/999/a.pdf') })).status, 404);
});

test('unsafe paths, unsupported types and oversized files are never signed', async () => {
  for (const path of ['', 'other/7/a.pdf', 'uploads/7', 'uploads/007/a.pdf', 'uploads/x/a.pdf', 'uploads/7/../8/a.pdf', 'uploads/7//a.pdf']) {
    assert.equal((await call({ query: at(path) })).status, 400, path);
  }
  for (const path of ['uploads', 'uploads/', 'uploads/7/']) assert.equal((await call({ query: at(path, 'list') })).status, 400, path);
  for (const name of ['a.html', 'a.svg', 'pdf']) {
    assert.equal((await call({ method: 'POST', body: { path: `uploads/7/${name}`, size: 4 } })).status, 400, name);
  }
  assert.equal((await call({ method: 'POST', body: { path: 'uploads/7/a.pdf', size: 52428801 } })).status, 413);
  assert.equal((await call({ method: 'POST', body: { path: 'uploads/7/a.pdf' } })).status, 400);
});

test('upload links pin size and type, forbid overwriting, and expose no secret', async () => {
  const text = await (await call({ method: 'POST', body: { path: 'uploads/7/Legal/a.pdf', size: 1234 } })).text();
  const { url, headers } = JSON.parse(text);
  const params = new URL(url).searchParams;
  assert.equal(params.get('X-Amz-SignedHeaders'), 'content-length;content-type;host;if-none-match');
  assert.equal(params.get('X-Amz-Expires'), '300');
  assert.deepEqual(headers, { 'content-type': 'application/pdf', 'if-none-match': '*' });
  assert.equal(text.includes('very-secret'), false);
});

test('text uploads declare UTF-8 so Vietnamese is readable in the browser', async () => {
  for (const [name, type] of [['a.txt', 'text/plain'], ['a.csv', 'text/csv']]) {
    const { headers } = await (await call({ method: 'POST', body: { path: `uploads/7/${name}`, size: 4 } })).json();
    assert.equal(headers['content-type'], `${type}; charset=utf-8`);
  }
});

test('listing reads every page and keeps the folder shape the interface expects', async () => {
  const r2 = fakeR2({ 'uploads/7/b & c.pdf': 'four', 'uploads/7/a.pdf': 'one', 'uploads/7/Legal/.keep': 'keep', 'uploads/7/z.txt': 'zz', 'uploads/70/no.pdf': 'x' });
  const { files } = await (await call({ role: 'viewer', r2, query: at('uploads/7', 'list') })).json();
  assert.deepEqual(files.map((file) => file.name), ['Legal', 'a.pdf', 'b & c.pdf', 'z.txt']);
  assert.deepEqual(files[0], { name: 'Legal', id: null, metadata: null });
  assert.equal(files[2].metadata.size, 4);
});

test('missing or partial R2 settings fail clearly instead of falling back', async () => {
  const { R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, ...supabaseOnly } = settings;
  assert.equal((await call({ env: supabaseOnly, query: at('uploads/7/a.pdf') })).status, 503);
  assert.equal(r2FromEnv((name) => supabaseOnly[name]), null);
  assert.throws(() => r2FromEnv((name) => ({ R2_BUCKET }[name])), /R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
});

test('deleting a contract clears R2 as well, and an R2 failure stays queued', async () => {
  const run = async (r2) => {
    const finished = [];
    const service = {
      from: () => ({ select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: null }) }),
      storage: { from: () => ({ list: async () => ({ data: [] }), remove: async () => ({}) }) },
      rpc: async (name, body) => { if (name.startsWith('finish')) finished.push(body); return { data: [{ contract_id: 7 }] }; },
    };
    return { result: await cleanupContractDocuments(service, 7, r2.bucket), finished };
  };
  const r2 = fakeR2({ 'uploads/7/a.pdf': 'a', 'uploads/7/Legal/b.pdf': 'b', 'uploads/70/keep.pdf': 'c' });
  assert.deepEqual((await run(r2)).result, { cleaned: 1, pending: 0 });
  assert.deepEqual([...r2.files.keys()], ['uploads/70/keep.pdf']);
  const failed = await run(fakeR2({ 'uploads/7/a.pdf': 'a' }, { failDelete: true }));
  assert.deepEqual(failed.result, { cleaned: 0, pending: 1 });
  assert.match(failed.finished[0].p_error, /R2 DELETE failed \(500 InternalError\)/);
});

test('the browser adapter round-trips documents and reports an existing file as a conflict', async () => {
  const r2 = fakeR2();
  const send = async (input, options = {}) => {
    const url = new URL(input);
    if (url.hostname !== 'app.example.test') return r2.send(input, options);
    return call({ r2, method: options.method, query: url.search, body: options.body && JSON.parse(options.body) });
  };
  const supabase = createClient('http://app.example.test', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }, global: { fetch: send },
  });
  const app = harness({ supabase, globals: { fetch: send, URLSearchParams } });
  app.load('src/utils/network.js').setSessionVerified(true);
  const storage = app.load('src/api/r2Storage.js').createR2Storage(supabase);
  await storage.upload('uploads/7/a.pdf', new Blob(['hello']));
  assert.equal(await (await storage.download('uploads/7/a.pdf')).text(), 'hello');
  await assert.rejects(storage.upload('uploads/7/a.pdf', new Blob(['other'])), { status: 409 });
  await assert.rejects(storage.getSignedUrl('uploads/8/a.pdf'), { status: 404, message: 'Contract is unavailable' });
  assert.equal((await storage.listFiles('uploads/7')).length, 1);
  await storage.delete('uploads/7/a.pdf');
  assert.equal(r2.files.size, 0);
});

test('the copy is a dry run by default, verifies content and never overwrites R2', async () => {
  const originals = fakeR2({ 'uploads/7/a.pdf': 'a', 'uploads/7/Legal/.keep': 'keep', 'uploads/8/changed.pdf': 'old' });
  const source = { list: originals.bucket.list, download: async (path) => ({ data: new Blob([originals.files.get(path)]) }) };
  const r2 = fakeR2({ 'uploads/8/changed.pdf': 'new', 'uploads/9/only.pdf': 'x' });
  const run = (apply) => copyDocuments({ source, target: r2.bucket, apply, log() {} });
  assert.equal((await run(false)).pending, 2);
  assert.equal(r2.files.size, 2);
  const applied = await run(true);
  assert.equal(applied.copied, 2);
  assert.deepEqual(applied.conflicts, ['uploads/8/changed.pdf']);
  assert.deepEqual(applied.extra, ['uploads/9/only.pdf']);
  assert.equal(String(r2.files.get('uploads/8/changed.pdf')), 'new');
  assert.equal((await run(true)).present, 2);
  assert.equal(originals.files.size, 3);
});
