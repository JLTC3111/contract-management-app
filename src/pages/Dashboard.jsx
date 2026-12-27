import { browserStorage } from '../utils/browserStorage';
import { canEditContracts, canViewApprovals } from '../utils/permissions';
// src/pages/Dashboard.jsx
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { approvalsApi, contractsApi, notificationsApi } from '../api/contracts';
import { useUser } from '../hooks/useUser';
import { getI18nOrFallback, normalizeContractStatus } from '../utils/formatters';
import { partialSearchMatch } from '../utils/searchUtils';
import { isContractExpiringSoon } from '../utils/contractMetrics';
import { saveContractEdit } from '../utils/contractRecovery';
import {
  getContractStage,
  getNextStage,
  getStageLabel,
  isInForce,
  stageUpdatePayload,
} from '../utils/stages';
import DashboardHeader from '../components/dashboard/DashboardHeader';
import StatStrip from '../components/dashboard/StatStrip';
import FilterRow from '../components/dashboard/FilterRow';
import BulkBar from '../components/dashboard/BulkBar';
import ContractsTable from '../components/dashboard/ContractsTable';
import KanbanBoard from '../components/dashboard/KanbanBoard';
import DetailDrawer from '../components/dashboard/DetailDrawer';
import EditContractModal from '../components/dashboard/EditContractModal';
import RetryNotice from '../components/common/RetryNotice';
import { useRevalidate } from '../hooks/useRevalidate';
import '../components/dashboard/dashboard.css';

/** Titles the database writes, and how the bell words them. */
const NOTICE_KEYS = {
  'Contract Expired': 'dashboard.noticeExpired',
  'Contract Approved': 'dashboard.noticeApproved',
  'Contract Rejected': 'dashboard.noticeRejected',
  'Approval Request Cancelled': 'dashboard.noticeSuperseded',
};

/** Filters survive reloads and navigation, not just tab switches. */
const FILTERS_KEY = 'ledger.filters';

const loadFilters = () => {
  try {
    return JSON.parse(browserStorage.getItem(FILTERS_KEY)) || {};
  } catch {
    return {};
  }
};

const Dashboard = () => {
  const { t } = useTranslation();
  const { user } = useUser() ?? {};
  const navigate = useNavigate();
  const canEdit = canEditContracts(user);
  const seesApprovals = canViewApprovals(user);

  const [contracts, setContracts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const approvalInFlight = useRef(false);

  const saved = useMemo(loadFilters, []);

  // Header
  const [query, setQuery] = useState(saved.query ?? '');
  const [bellOpen, setBellOpen] = useState(false);

  // Filter row
  const [fileQuery, setFileQuery] = useState(saved.fileQuery ?? '');
  const [category, setCategory] = useState(saved.category ?? 'All');
  const [stageFilter, setStageFilter] = useState(saved.stageFilter ?? 'all');
  const [view, setView] = useState(saved.view ?? 'table');

  // Selection / overlays
  const [selected, setSelected] = useState(() => new Set());
  const [drawerId, setDrawerId] = useState(null);
  const [editing, setEditing] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const loadGeneration = useRef(0);
  /** Open approval requests, the same records /approvals lists. Not derived from
      contract stage: a contract can be in flight with no request filed.
      undefined until loaded, null when the read failed. */
  const [pendingRequests, setPendingRequests] = useState();
  const pendingCount = pendingRequests?.length;
  /** Unread notifications; undefined and null as above. */
  const [notices, setNotices] = useState();

  useEffect(() => {
    browserStorage.setItem(FILTERS_KEY, JSON.stringify({
      query, fileQuery, category, stageFilter, view,
    }));
  }, [query, fileQuery, category, stageFilter, view]);

  const load = useCallback(async () => {
    const request = ++loadGeneration.current;
    const loadPending = async () => {
      // Their empty answer would read as "none waiting".
      if (!seesApprovals) { setPendingRequests(undefined); return; }
      try {
        const pending = await approvalsApi.getPending();
        if (request === loadGeneration.current) setPendingRequests(pending);
      } catch (err) {
        if (request !== loadGeneration.current) return;
        console.error('Error fetching approval requests:', err);
        setPendingRequests(null);
      }
    };
    const loadNotices = async () => {
      try {
        const unread = await notificationsApi.getUnread(user?.id);
        if (request === loadGeneration.current) setNotices(unread);
      } catch (err) {
        if (request !== loadGeneration.current) return;
        console.error('Error fetching notifications:', err);
        setNotices(null);
      }
    };
    // These handle their own errors and never hold up the contract list.
    loadPending();
    loadNotices();
    try {
      const data = await contractsApi.getAll({ orderBy: 'updated_at', ascending: false });
      if (request !== loadGeneration.current) return;
      if (!Array.isArray(data)) throw new Error('Invalid contract response');
      setContracts(data.map((c) => ({
        ...c,
        status: normalizeContractStatus(c.status) || c.status || 'draft',
      })));
      setLoadError(null);
    } catch (err) {
      if (request !== loadGeneration.current) return;
      console.error('Error fetching contracts:', err.message);
      setLoadError(err.message || 'Could not load contracts');
    }
  }, [user?.id, seesApprovals]);
  useRevalidate(() => { if (!busy) return load(); });

  useEffect(() => {
    (async () => {
      setLoading(true);
      await load();
      setLoading(false);
    })();
    return () => { loadGeneration.current += 1; };
  }, [load]);

  const expiring = useMemo(() => contracts.filter(isContractExpiringSoon), [contracts]);

  const totals = useMemo(() => ({
    total: contracts.length,
    // Signed contracts still in force, not everything in the pipeline.
    activeValue: contracts
      .filter(isInForce)
      .reduce((sum, c) => sum + (Number(c.contract_value) || 0), 0),
    expiring: expiring.length,
    pending: pendingCount ?? '—',
  }), [contracts, expiring, pendingCount]);

  /** What the row actually shows: the translated title where one exists. */
  const titleOf = useCallback(
    (c) => getI18nOrFallback(t, c, 'title_i18n', 'title'),
    [t]
  );

  const visible = useMemo(() => contracts.filter((c) => {
    // Match what is on screen as well as what is stored - a seeded contract reads
    // as its translated title, so searching for that has to find it.
    const matchesTitle = (needle) => (
      partialSearchMatch(titleOf(c), needle) || partialSearchMatch(c.title, needle)
    );

    if (query && !matchesTitle(query) && !partialSearchMatch(c.client_name, query)
      && !partialSearchMatch(c.author, query)) {
      return false;
    }
    // The filter-row search matches on name only, per spec.
    if (fileQuery && !matchesTitle(fileQuery)) return false;
    if (category !== 'All' && c.category !== category) return false;
    if (stageFilter !== 'all' && getContractStage(c) !== stageFilter) return false;
    return true;
  }), [contracts, query, fileQuery, category, stageFilter, titleOf]);

  const drawerContract = useMemo(
    () => contracts.find((c) => c.id === drawerId) || null,
    [contracts, drawerId]
  );

  const hasPendingApproval = useCallback(
    (c) => !!c && !!pendingRequests?.some((r) => String(r.contract_id) === String(c.id)),
    [pendingRequests]
  );

  /** Expiry notices for contracts since renewed or removed no longer apply. */
  const visibleNotices = useMemo(() => notices && notices.flatMap((notice) => {
    const contract = contracts.find((c) => c.id === notice.contract_id);
    if (!contract || (notice.title === 'Contract Expired' && contract.status !== 'expired')) return [];
    const key = NOTICE_KEYS[notice.title];
    return [{ ...notice, label: key ? t(key, notice.message, { name: titleOf(contract) }) : notice.message }];
  }), [notices, contracts, t, titleOf]);

  /** The bell may only say "nothing" once everything it draws on has loaded. */
  const bellSources = [notices, seesApprovals ? pendingRequests : [], loadError ? null : contracts];
  const bellStatus = bellSources.includes(null) ? 'failed'
    : loading || bellSources.includes(undefined) ? 'loading' : 'ready';

  const toggleRow = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const toggleAll = () => setSelected((prev) => (
    visible.every((c) => prev.has(c.id)) ? new Set() : new Set(visible.map((c) => c.id))
  ));

  /** Moves each contract one stage along, writing stage + status together. */
  const advance = async (targets) => {
    if (!canEdit || busy) return;
    const movable = targets
      .map((c) => ({ contract: c, next: getNextStage(getContractStage(c)) }))
      .filter((x) => x.next);
    if (movable.length === 0) return;
    const question = movable.map(({ contract, next }) => t('dashboard.confirmAdvance', 'Move "{{name}}" to {{stage}}?', {
      name: titleOf(contract), stage: getStageLabel(t, next),
    }));
    if (movable.some(({ contract }) => hasPendingApproval(contract))) question.push(t('dashboard.pendingEditNotice',
      'An approval request is pending. Changing the contract cancels it, and you will need to send a new one.'));
    if (!window.confirm(question.join('\n\n'))) return;

    setBusy(true);
    try {
      await Promise.all(
        movable.map(({ contract, next }) =>
          contractsApi.update(contract.id, stageUpdatePayload(next), { expectedRevision: contract.revision })
        )
      );
      await load();
    } catch (err) {
      console.error('Advance stage failed:', err);
      window.alert(t('dashboard.advanceFailed', 'Could not advance stage: {{msg}}', { msg: err.message }));
    } finally {
      setBusy(false);
    }
  };


  const handleSave = async (target, updates, attachments = [], removedFiles = [], attachmentFolder = '') => {
    if (!canEdit || busy) throw new Error('Verify your access before saving changes.');
    setBusy(true);
    try {
      const result = await saveContractEdit(target, updates, attachments, removedFiles, attachmentFolder);
      await load();
      return result;
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (target) => {
    if (!canEdit || busy) return;
    const confirmed = window.confirm(
      t('dashboard.confirmDelete', 'Delete "{{name}}"? This cannot be undone.', {
        name: titleOf(target),
      })
    );
    if (!confirmed) return;

    setBusy(true);
    try {
      const result = await contractsApi.delete(target.id, { expectedRevision: target.revision });
      if (result?.cleanup_pending) window.alert(t('dashboard.cleanupPending',
        'Contract deleted. Document cleanup is pending and will be retried automatically.'));
      setDrawerId(null);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(target.id);
        return next;
      });
      await load();
    } catch (err) {
      console.error('Delete failed:', err);
      window.alert(t('dashboard.deleteFailed', 'Could not delete contract: {{msg}}', { msg: err.message }));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Files an approval request. A Draft also moves to In Review; a contract that
   * is already further along keeps its stage, since asking for sign-off should
   * never walk a contract backwards.
   *
   * Filing is the end of the interaction whatever stage the contract was in, so a
   * successful send closes the overlays - the edit panel first, then the drawer -
   * rather than only doing so for the Draft -> In Review case.
   */
  const handleSendForApproval = async (target) => {
    if (!canEdit || busy || approvalInFlight.current) return;
    approvalInFlight.current = true;
    setBusy(true);
    try {
      await approvalsApi.create({
        contract_id: target.id,
        expected_revision: target.revision,
        requester_id: user?.id,
        requester_email: user?.email,
        message: t('dashboard.approvalRequestMessage', 'Approval requested for "{{name}}".', {
          name: titleOf(target) || '',
        }),
        status: 'pending',
      });
      setEditing(null);
      setDrawerId(null);
      await load();
    } catch (err) {
      console.error('Send for approval failed:', err);
      window.alert(t('dashboard.approvalFailed', 'Could not send for approval: {{msg}}', { msg: err.message }));
    } finally {
      approvalInFlight.current = false;
      setBusy(false);
    }
  };

  /** Leaves the dashboard for the full record. The drawer closes on the way out
      so returning with Back doesn't land on a stale overlay. */
  const openRecord = useCallback((target) => {
    setDrawerId(null);
    navigate(`/contracts/${target.id}`);
  }, [navigate]);

  const handleNotification = (event) => {
    setBellOpen(false);
    if (event.type === 'approvals') {
      navigate('/approvals');
      return;
    }
    if (event.type === 'notice') {
      const { notice } = event;
      setDrawerId(notice.contract_id);
      notificationsApi.markRead(notice.id)
        .then(() => setNotices((rows) => rows && rows.filter((row) => row.id !== notice.id)))
        .catch((err) => console.error('Could not mark notification as read:', err));
      return;
    }
    setDrawerId(event.contract.id);
  };

  return (
    <div className="ledger">
      <DashboardHeader
        query={query}
        onQueryChange={setQuery}
        expiring={expiring}
        notices={visibleNotices}
        pendingCount={pendingCount}
        bellStatus={bellStatus}
        bellOpen={bellOpen}
        onBellToggle={setBellOpen}
        onNotificationClick={handleNotification}
        approvalsCount={pendingCount ?? '—'}
        onApprovals={() => navigate('/approvals')}
        onNew={canEdit ? () => navigate('/new') : undefined}
      />

      {loading ? (
        <p className="ledger-empty">{t('dashboard.loading', 'Loading...')}</p>
      ) : loadError && contracts.length === 0 ? (
        <div className="ledger-empty" role="alert">
          <p>{t('dashboard.loadFailed', 'Could not load contracts. Please retry.')}</p>
          <button type="button" className="btn-secondary" onClick={async () => {
            setLoading(true);
            await load();
            setLoading(false);
          }}>{t('buttons.retry', 'Retry')}</button>
        </div>
      ) : (
        <>
          {loadError && <RetryNotice onRetry={load} />}
          <StatStrip totals={totals} />

          <FilterRow
            fileQuery={fileQuery}
            onFileQueryChange={setFileQuery}
            category={category}
            onCategoryChange={setCategory}
            stage={stageFilter}
            onStageChange={setStageFilter}
            view={view}
            onViewChange={setView}
          />

          <AnimatePresence>
            {selected.size > 0 && (
              <BulkBar
                count={selected.size}
                onClear={() => setSelected(new Set())}
              />
            )}
          </AnimatePresence>

          {view === 'table' ? (
            <ContractsTable
              contracts={visible}
              selected={selected}
              onToggle={toggleRow}
              onToggleAll={toggleAll}
              onOpen={(c) => setDrawerId(c.id)}
              onOpenRecord={openRecord}
            />
          ) : (
            <KanbanBoard contracts={visible} onOpen={(c) => setDrawerId(c.id)} />
          )}
        </>
      )}

      <AnimatePresence>
        {drawerContract && (
          <DetailDrawer
            key="drawer"
            contract={drawerContract}
            busy={busy}
            approvalPending={hasPendingApproval(drawerContract)}
            onClose={() => setDrawerId(null)}
            onAdvance={(c) => advance([c])}
            onEdit={(c) => { if (canEdit) setEditing(c); }}
            onDelete={handleDelete}
            onSendForApproval={handleSendForApproval}
            onOpenRecord={openRecord}
            suppressDismiss={Boolean(editing)}
          />
        )}
        {editing && (
          <EditContractModal
            key="edit"
            contract={editing}
            busy={busy}
            approvalPending={hasPendingApproval(editing)}
            onCancel={() => setEditing(null)}
            onSave={handleSave}
          />
        )}
      </AnimatePresence>
    </div>
  );
};

export default Dashboard;
