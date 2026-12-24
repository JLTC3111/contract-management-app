import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.4';
import { contractStorageHandler } from '../_shared/contract-storage.mjs';

// Sessions, stored roles and contract access are checked by the shared handler.
Deno.serve(contractStorageHandler({ createClient, env: (name: string) => Deno.env.get(name) }));
