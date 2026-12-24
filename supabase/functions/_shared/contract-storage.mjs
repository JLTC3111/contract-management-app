import { authorize, cors, HttpError, reply } from './contract-maintenance.mjs';
import { r2FromEnv } from './r2-storage.mjs';

const MAX_SIZE = 50 * 1024 * 1024;
const UPLOAD_EXPIRY = 300;
const DOWNLOAD_EXPIRY = 3600;
const READERS = ['admin', 'editor', 'approver', 'viewer'];
const EDITORS = ['admin', 'editor'];
const WRITABLE = /\/([^/]+\.(pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|txt|csv)|[.]keep)$/i;

/** Same path rules as private.contract_storage_access, which guards Supabase Storage. */
function contractIdFor(path, { folder = false, write = false } = {}) {
  const segments = typeof path === 'string' ? path.split('/') : [];
  const id = Number(segments[1]);
  if (segments[0] !== 'uploads' || !Number.isSafeInteger(id) || id < 1 || String(id) !== segments[1] ||
      segments.length < (folder ? 2 : 3) || segments.some((part) => !part || part === '.' || part === '..') ||
      path.length > 900 || (write && !WRITABLE.test(path))) {
    throw new HttpError(400, 'Invalid document path');
  }
  return id;
}

/** GET lists or signs a download, POST signs an upload, DELETE removes a document. */
export function contractStorageHandler(dependencies) {
  return async (req) => {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!['GET', 'POST', 'DELETE'].includes(req.method)) return reply({ message: 'Method not allowed' }, 405);
    try {
      const write = req.method !== 'GET';
      const { caller } = await authorize(req, dependencies, { roles: write ? EDITORS : READERS });
      const params = new URL(req.url).searchParams;
      let input = { path: params.get('path') };
      if (req.method === 'POST') {
        try { input = await req.json(); } catch { throw new HttpError(400, 'Invalid request'); }
      }
      const path = input?.path;
      const folder = req.method === 'GET' && params.get('action') === 'list';
      const contractId = contractIdFor(path, { folder, write });
      // The caller's JWT decides which contracts exist for them.
      const contract = await caller.from('contracts').select('id').eq('id', contractId).maybeSingle();
      if (contract.error) throw contract.error;
      if (!contract.data) throw new HttpError(404, 'Contract is unavailable');

      const bucket = r2FromEnv(dependencies.env, dependencies.fetch);
      if (!bucket) throw new HttpError(503, 'Document storage is not configured');
      if (req.method === 'POST') {
        if (!Number.isSafeInteger(input.size) || input.size < 0) throw new HttpError(400, 'Invalid file size');
        if (input.size > MAX_SIZE) throw new HttpError(413, 'File size exceeds 50MB limit');
        return reply(await bucket.signUpload(path, input.size, UPLOAD_EXPIRY));
      }
      if (req.method === 'DELETE') {
        const { error } = await bucket.remove([path]);
        if (error) throw error;
        return reply({ deleted: true });
      }
      if (folder) {
        const { data, error } = await bucket.list(path);
        if (error) throw error;
        return reply({ files: data });
      }
      const requested = Number(params.get('expires_in')) || DOWNLOAD_EXPIRY;
      return reply({ url: await bucket.signDownload(path, Math.min(Math.max(Math.trunc(requested), 1), DOWNLOAD_EXPIRY)) });
    } catch (error) {
      if (error instanceof HttpError) return reply({ message: error.message }, error.status);
      console.error('Document storage request failed:', error?.message);
      return reply({ message: 'Document storage is unavailable' }, 502);
    }
  };
}
