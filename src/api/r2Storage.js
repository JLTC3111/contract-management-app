import { fetchWithDeadline, UPLOAD_TIMEOUT_MS } from '../utils/network';

const FUNCTION = 'contract-storage';

/** Documents in Cloudflare R2. The Edge Function authorizes; bytes go directly to R2. */
export function createR2Storage(supabase) {
  const call = async (method, params, body) => {
    const query = params ? `?${new URLSearchParams(params)}` : '';
    const { data, error } = await supabase.functions.invoke(`${FUNCTION}${query}`, { method, body });
    if (!error) return data;
    // Keep the status and code: retry decisions depend on them.
    const { status, code } = error.context || {};
    let message;
    try { message = (await error.context.clone().json()).message; } catch { /* network error */ }
    throw Object.assign(new Error(message || error.context?.message || error.message), { status, code });
  };
  const transfer = async (url, options) => {
    const response = await fetchWithDeadline(url, options, UPLOAD_TIMEOUT_MS);
    if (response.ok) return response;
    // R2 answers 412 when the key exists; callers already handle that as 409.
    const status = response.status === 412 ? 409 : response.status;
    throw Object.assign(new Error(status === 409 ? 'The file already exists' : `File transfer failed (${status})`), { status });
  };
  const getSignedUrl = async (path, expiresIn = 3600) =>
    (await call('GET', { action: 'download', path, expires_in: String(expiresIn) })).url;

  return {
    getSignedUrl,
    async download(path) {
      return (await transfer(await getSignedUrl(path, 300), { method: 'GET' })).blob();
    },
    async upload(path, file) {
      const { url, headers } = await call('POST', null, { path, size: file.size });
      await transfer(url, { method: 'PUT', headers, body: file });
      return { path };
    },
    async delete(path) {
      await call('DELETE', { path });
    },
    async listFiles(folder) {
      return (await call('GET', { action: 'list', path: folder })).files;
    },
  };
}
