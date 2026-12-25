// Minimal R2 client over its S3 API. Requests are signed with Web Crypto, so it
// runs unchanged in Edge Functions and Node without an SDK.
const REQUEST_TIMEOUT_MS = 15000;
const encoder = new TextEncoder();
const hex = (buffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const encode = (value) => encodeURIComponent(value)
  .replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

async function hmac(key, text) {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(text)));
}

/** AWS Signature V4 query signing. Every entry in `headers` must be sent verbatim. */
export async function presign({
  method, origin, path, query = {}, headers = {}, accessKeyId, secretAccessKey,
  region = 'auto', expiresIn, now = new Date(),
}) {
  const timestamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const scope = `${timestamp.slice(0, 8)}/${region}/s3/aws4_request`;
  const signed = Object.entries({ ...headers, host: new URL(origin).host })
    .map(([name, value]) => [name.toLowerCase(), String(value).trim()]).sort(([a], [b]) => byCodeUnit(a, b));
  const signedNames = signed.map(([name]) => name).join(';');
  const canonicalQuery = Object.entries({
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': timestamp,
    'X-Amz-Expires': expiresIn,
    'X-Amz-SignedHeaders': signedNames,
  }).map(([name, value]) => [encode(name), encode(value)]).sort(([a], [b]) => byCodeUnit(a, b))
    .map((pair) => pair.join('=')).join('&');
  const canonicalPath = path.split('/').map(encode).join('/');
  const canonicalRequest = [method, canonicalPath, canonicalQuery,
    ...signed.map((pair) => pair.join(':')), '', signedNames, 'UNSIGNED-PAYLOAD'].join('\n');
  const digest = hex(await crypto.subtle.digest('SHA-256', encoder.encode(canonicalRequest)));
  let key = encoder.encode(`AWS4${secretAccessKey}`);
  for (const part of scope.split('/')) key = await hmac(key, part);
  const signature = hex(await hmac(key, ['AWS4-HMAC-SHA256', timestamp, scope, digest].join('\n')));
  return `${origin}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

const CONTENT_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  // Without a charset, browsers show Vietnamese text as garbled characters.
  txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8', keep: 'text/plain',
};
/** Derived from the name, so a caller cannot store a document as active HTML. */
export const contentTypeFor = (path) =>
  CONTENT_TYPES[path.split('.').pop().toLowerCase()] || 'application/octet-stream';

const unescapeXml = (text) => text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hexCode, code, name) =>
  name ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[name.toLowerCase()]
    : String.fromCodePoint(hexCode ? parseInt(hexCode, 16) : Number(code)));
const tag = (xml, name) => {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return match ? unescapeXml(match[1]) : null;
};
const blocks = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map((match) => match[1]);

/**
 * list() and remove() mirror the Supabase bucket client ({ data, error }, null id
 * and metadata for folders), so existing folder and cleanup logic works on both.
 */
export function createR2Bucket({ endpoint, bucket, accessKeyId, secretAccessKey, fetch: send = fetch }) {
  const { origin } = new URL(endpoint);
  const sign = (method, key, { query, headers, expiresIn = 60 } = {}) => presign({
    method, origin, path: `/${bucket}${key ? `/${key}` : ''}`, query, headers, accessKeyId, secretAccessKey, expiresIn,
  });
  const request = async (method, key, { query, headers, body, timeout = REQUEST_TIMEOUT_MS } = {}) => {
    const url = await sign(method, key, { query, headers });
    const response = await send(url, { method, headers, body, signal: AbortSignal.timeout(timeout) });
    if (!response.ok) {
      const code = tag(await response.text(), 'Code');
      throw Object.assign(new Error(`R2 ${method} failed (${response.status}${code ? ` ${code}` : ''})`), { status: response.status });
    }
    return response;
  };

  return {
    signDownload: (key, expiresIn) => sign('GET', key, { expiresIn }),

    /** Never overwrites: R2 answers 412 when the key already exists. */
    async signUpload(key, size, expiresIn) {
      const headers = { 'content-type': contentTypeFor(key), 'if-none-match': '*' };
      const url = await sign('PUT', key, { headers: { ...headers, 'content-length': size }, expiresIn });
      // Browsers set Content-Length themselves; it is signed to pin the size.
      return { url, headers };
    },

    async put(key, body) {
      const response = await request('PUT', key, {
        headers: { 'content-type': contentTypeFor(key), 'if-none-match': '*' }, body, timeout: 120000,
      });
      return { eTag: response.headers.get('etag') };
    },

    async list(folder, { limit = Infinity, offset = 0 } = {}) {
      try {
        const prefix = `${folder}/`;
        const entries = [];
        let token;
        do {
          const response = await request('GET', '', { query: {
            'list-type': '2', delimiter: '/', prefix, ...(token ? { 'continuation-token': token } : {}),
          } });
          const xml = await response.text();
          for (const block of blocks(xml, 'CommonPrefixes')) {
            entries.push({ name: tag(block, 'Prefix').slice(prefix.length, -1), id: null, metadata: null });
          }
          for (const block of blocks(xml, 'Contents')) {
            const key = tag(block, 'Key');
            if (key === prefix) continue;
            const updated = tag(block, 'LastModified');
            entries.push({ name: key.slice(prefix.length), id: key, created_at: updated, updated_at: updated,
              metadata: { size: Number(tag(block, 'Size')), mimetype: contentTypeFor(key), eTag: tag(block, 'ETag') } });
          }
          token = tag(xml, 'IsTruncated') === 'true' ? tag(xml, 'NextContinuationToken') : null;
          if (!token && tag(xml, 'IsTruncated') !== 'false') throw new Error('R2 returned an incomplete listing');
        } while (token);
        entries.sort((a, b) => byCodeUnit(a.name, b.name));
        return { data: entries.slice(offset, offset + limit), error: null };
      } catch (error) {
        return { data: null, error };
      }
    },

    async remove(keys) {
      try {
        for (let i = 0; i < keys.length; i += 10) {
          await Promise.all(keys.slice(i, i + 10).map((key) => request('DELETE', key)));
        }
        return { data: [], error: null };
      } catch (error) {
        return { data: null, error };
      }
    },
  };
}

const SETTINGS = ['R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
/** Null when R2 is not set up; a partial setup is an error rather than a silent skip. */
export function r2FromEnv(env, fetcher) {
  const missing = SETTINGS.filter((name) => !env(name));
  if (missing.length === SETTINGS.length) return null;
  if (missing.length) throw new Error(`Incomplete R2 configuration: ${missing.join(', ')}`);
  const [endpoint, bucket, accessKeyId, secretAccessKey] = SETTINGS.map((name) => env(name));
  return createR2Bucket({ endpoint, bucket, accessKeyId, secretAccessKey, ...(fetcher ? { fetch: fetcher } : {}) });
}
