# Contract documents in Cloudflare R2

The browser never holds R2 credentials. The `contract-storage` Edge Function checks
the signed-in user's stored role and contract access, then returns a short-lived
signed link; file bytes travel directly between the browser and R2. Object keys are
unchanged (`uploads/<contract id>/...`), so no database migration is needed.

`VITE_CONTRACT_STORAGE=r2` selects R2 at build time. Without it the app keeps using
Supabase Storage.

## 1. Cloudflare

Create a **private** bucket (no public access or custom domain) and an R2 API token
with Object Read & Write limited to that bucket. Add this CORS policy, plus your
local dev origin if needed:

```json
[
  {
    "AllowedOrigins": ["https://contract.icue.vn"],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["content-type", "if-none-match"],
    "MaxAgeSeconds": 3600
  }
]
```

## 2. Backend

Set `R2_ENDPOINT`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` as Edge
Function secrets, then deploy `contract-storage`, `contract-delete` and
`contract-status-cron`. The last two remove a deleted contract's files from both
stores once the secrets exist. This is safe before the cutover.

## 3. Cutover

Add the same four values to the local `.env`, then:

1. `node scripts/copy-contracts-to-r2.mjs` lists what would be copied.
2. Add `--apply` to copy. Each file is checksum-verified; nothing is deleted or overwritten.
3. Test a local build with `VITE_CONTRACT_STORAGE=r2`: upload, open, delete, new folder.
4. Pause document edits, run the copy with `--apply` once more, and resolve anything
   reported as different, failed or only in R2.
5. Set `VITE_CONTRACT_STORAGE=r2` in the hosting environment and redeploy. Ask users to
   reload: tabs opened earlier still write to Supabase.

Do not rerun the copy after the cutover without checking its dry run: files since
deleted from R2 would be copied back.

**Rollback:** unset the variable and redeploy. Documents added to R2 in the meantime
are not copied back to Supabase automatically.

Keep the Supabase files until R2 has been in use long enough to trust.
