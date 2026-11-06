-- Synthetic Auth fixtures; no email requests and no persistent records.
BEGIN;
INSERT INTO auth.users(id, email, deleted_at, banned_until, is_sso_user, is_anonymous) VALUES
  ('50000000-0000-0000-0000-000000000001', 'Registered@Example.test', NULL, NULL, false, false),
  ('50000000-0000-0000-0000-000000000002', 'deleted@example.test', now(), NULL, false, false),
  ('50000000-0000-0000-0000-000000000003', 'banned@example.test', NULL, now() + interval '1 day', false, false),
  ('50000000-0000-0000-0000-000000000004', 'sso@example.test', NULL, NULL, true, false),
  ('50000000-0000-0000-0000-000000000005', 'anonymous@example.test', NULL, NULL, false, true),
  ('50000000-0000-0000-0000-000000000006', 'expired-ban@example.test', NULL, now() - interval '1 day', false, false);
INSERT INTO public.users(id, email) VALUES
  ('50000000-0000-0000-0000-000000000001', 'profile-only@example.test');

SET LOCAL ROLE service_role;
DO $$
BEGIN
  IF public.password_recovery_email(' registered@example.TEST ') IS DISTINCT FROM 'Registered@Example.test' THEN
    RAISE EXCEPTION 'Exact Auth email match did not return the stored address';
  END IF;
  IF public.password_recovery_email('unknown@example.test') IS NOT NULL
    OR public.password_recovery_email('profile-only@example.test') IS NOT NULL
    OR public.password_recovery_email('registered+alias@example.test') IS NOT NULL
    OR public.password_recovery_email('%@example.test') IS NOT NULL THEN
    RAISE EXCEPTION 'Nonexistent, profile-only, alias or wildcard address was accepted';
  END IF;
  RAISE NOTICE 'PASS: exact normalized Auth email matching rejects non-Auth addresses';
  IF public.password_recovery_email('deleted@example.test') IS NOT NULL
    OR public.password_recovery_email('banned@example.test') IS NOT NULL
    OR public.password_recovery_email('sso@example.test') IS NOT NULL
    OR public.password_recovery_email('anonymous@example.test') IS NOT NULL THEN
    RAISE EXCEPTION 'Ineligible Auth account was accepted';
  END IF;
  IF public.password_recovery_email('expired-ban@example.test') IS DISTINCT FROM 'expired-ban@example.test' THEN
    RAISE EXCEPTION 'Expired ban incorrectly prevented recovery';
  END IF;
  RAISE NOTICE 'PASS: deleted, active-ban, SSO-only and anonymous accounts cannot request password mail';
END;
$$;
RESET ROLE;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.password_recovery_email(text)', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.password_recovery_email(text)', 'EXECUTE')
    OR NOT has_function_privilege('service_role', 'public.password_recovery_email(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Auth email lookup permissions expose account data';
  END IF;
  RAISE NOTICE 'PASS: only service_role can execute the Auth email lookup';
END;
$$;
ROLLBACK;
