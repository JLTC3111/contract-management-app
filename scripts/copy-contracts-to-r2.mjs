// Copies contract documents from Supabase Storage to R2. It never deletes or
// overwrites anything in either store. Dry run unless --apply is given.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { listFolderTree } from '../supabase/functions/_shared/contract-maintenance.mjs';
import { r2FromEnv } from '../supabase/functions/_shared/r2-storage.mjs';

const md5 = (bytes) => createHash('md5').update(bytes).digest('hex');
const tagOf = (value) => String(value || '').replace(/^W\/|"/g, '').toLowerCase();

export async function copyDocuments({ source, target, apply = false, log = console.log }) {
  const [originals, copies] = [await listFolderTree(source, 'uploads'), await listFolderTree(target, 'uploads')];
  const existing = new Map(copies.map((file) => [file.path, file]));
  const result = { total: originals.length, copied: 0, pending: 0, present: 0, conflicts: [], failed: [], extra: [] };
  for (const file of originals) {
    const copy = existing.get(file.path);
    existing.delete(file.path);
    try {
      if (copy && copy.metadata.size === file.metadata?.size && tagOf(copy.metadata.eTag) === tagOf(file.metadata?.eTag)) {
        result.present++;
        continue;
      }
      if (!copy && !apply) { result.pending++; log(`would copy ${file.path}`); continue; }
      const { data, error } = await source.download(file.path);
      if (error) throw error;
      const bytes = new Uint8Array(await data.arrayBuffer());
      const digest = md5(bytes);
      // Supabase ETags are not always a plain MD5, so compare the content itself.
      if (copy) {
        if (tagOf(copy.metadata.eTag) === digest) result.present++;
        else { result.conflicts.push(file.path); log(`DIFFERENT in R2, left alone: ${file.path}`); }
        continue;
      }
      const stored = await target.put(file.path, bytes);
      if (tagOf(stored.eTag) !== digest) throw new Error('checksum mismatch after copy');
      result.copied++;
      log(`copied ${file.path}`);
    } catch (error) {
      result.failed.push(file.path);
      log(`FAILED ${file.path}: ${error.message}`);
    }
  }
  result.extra = [...existing.keys()];
  result.extra.forEach((path) => log(`only in R2: ${path}`));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { default: dotenv } = await import('dotenv');
  const { createClient } = await import('@supabase/supabase-js');
  dotenv.config({ quiet: true });
  const { VITE_SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  const target = r2FromEnv((name) => process.env[name]);
  if (!url || !key) throw new Error('Missing VITE_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  if (!target) throw new Error('Missing R2 settings. See R2_SETUP.md.');
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const apply = process.argv.includes('--apply');
  const result = await copyDocuments({ source: client.storage.from('contracts'), target, apply });
  console.log(`${apply ? 'Copy' : 'Dry run'}: ${result.total} in Supabase, ${result.present} already in R2, ` +
    `${result.copied} copied, ${result.pending} to copy, ${result.conflicts.length} different, ` +
    `${result.failed.length} failed, ${result.extra.length} only in R2`);
  if (result.failed.length || result.conflicts.length) process.exitCode = 1;
}
