import { createPasswordRecoveryHandler } from '../_shared/passwordRecovery.mjs';
import { publishableKey, secretKey } from '../_shared/supabase-keys.mjs';

const env = (name: string) => Deno.env.get(name);

Deno.serve(createPasswordRecoveryHandler({
  supabaseUrl: env('SUPABASE_URL'),
  anonKey: publishableKey(env),
  serviceRoleKey: secretKey(env),
  redirectTo: 'https://contract.icue.vn/login',
}));
