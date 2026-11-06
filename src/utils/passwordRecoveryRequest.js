import { normalizeRecoveryEmail } from '../../supabase/functions/_shared/recoveryEmail.mjs';

const RECOVERY_ERROR_CODES = new Set([
  'email_address_invalid', 'user_not_found', 'over_email_send_rate_limit',
  'over_request_rate_limit', 'unexpected_failure', 'request_timeout', 'user_banned', 'email_not_confirmed',
]);

/** Only the backend may check Auth membership and request a recovery email. */
export async function requestPasswordRecovery(client, email) {
  const normalizedEmail = normalizeRecoveryEmail(email);
  if (!normalizedEmail) return { error: { code: 'email_address_invalid' } };
  try {
    const { data, error } = await client.functions.invoke('contract-password-recovery', {
      body: { email: normalizedEmail },
    });
    let result = data;
    if (error?.context) {
      try { result = await error.context.clone().json(); } catch { /* unavailable response */ }
    }
    if (!error && result?.success === true) return { error: null };
    const code = RECOVERY_ERROR_CODES.has(result?.code) ? result.code :
      error?.code === 'request_timeout' ? 'request_timeout' : 'unexpected_failure';
    return { error: { code } };
  } catch (error) {
    return { error: { code: error?.code === 'request_timeout' ? 'request_timeout' : 'unexpected_failure' } };
  }
}
