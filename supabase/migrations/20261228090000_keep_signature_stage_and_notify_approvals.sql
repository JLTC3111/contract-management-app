-- Contract application only: replaces one contract trigger function and adds one.
BEGIN;

-- Finishing a phase never walks a contract back from Awaiting Signature, and never
-- moves one whose approval request is still open (that would cancel the request).
CREATE OR REPLACE FUNCTION public.update_contract_status_from_phases()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE total integer; completed integer; base_status text;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE status = 'completed') INTO total, completed
    FROM public.contract_phases WHERE contract_id = NEW.contract_id;
  SELECT lifecycle_status INTO base_status FROM public.contracts WHERE id = NEW.contract_id FOR UPDATE;
  IF total > 0 AND completed = total THEN
    UPDATE public.contracts SET stage = 'executed', status = 'completed', updated_at = now()
      WHERE id = NEW.contract_id AND lifecycle_status <> 'completed';
  ELSIF completed > 0 AND base_status = 'pending' AND NOT EXISTS (
    SELECT 1 FROM public.contract_approval_requests r
    WHERE r.contract_id = NEW.contract_id AND r.status = 'pending') THEN
    UPDATE public.contracts SET stage = 'negotiation', status = 'in_progress', updated_at = now()
      WHERE id = NEW.contract_id;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.update_contract_status_from_phases() FROM PUBLIC, anon, authenticated;

-- Tell the requester what happened, unless they did it themselves. The bell on the
-- dashboard words these from the title, so keep the titles in step with it.
CREATE FUNCTION private.notify_approval_outcome()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE contract_title text;
BEGIN
  SELECT title INTO contract_title FROM public.contracts WHERE id = NEW.contract_id;
  -- clock_timestamp(): the table is unique on (user, contract, type, created_at), and
  -- an expiry notice for the same contract can be written in this transaction.
  INSERT INTO public.notifications(user_id, title, message, type, contract_id, created_at)
  SELECT u.id,
    CASE NEW.status WHEN 'approved' THEN 'Contract Approved' WHEN 'rejected' THEN 'Contract Rejected'
      ELSE 'Approval Request Cancelled' END,
    'Your approval request for "' || COALESCE(contract_title, '') || '" ' || CASE NEW.status
      WHEN 'approved' THEN 'was approved.' WHEN 'rejected' THEN 'was rejected.'
      ELSE 'was cancelled because the contract changed.' END,
    CASE NEW.status WHEN 'approved' THEN 'success' WHEN 'rejected' THEN 'error' ELSE 'info' END,
    NEW.contract_id, clock_timestamp()
  FROM auth.users u WHERE u.id = NEW.requester_id
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.notify_approval_outcome() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER notify_approval_outcome AFTER UPDATE OF status ON public.contract_approval_requests
FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status IN ('approved','rejected','superseded')
  AND NEW.requester_id IS DISTINCT FROM (auth.uid()))
EXECUTE FUNCTION private.notify_approval_outcome();

COMMIT;
