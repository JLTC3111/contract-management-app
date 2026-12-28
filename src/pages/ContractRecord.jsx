import { saveContractEdit } from '../utils/contractRecovery';
import { browserStorage } from '../utils/browserStorage';
import { useStorageFolder, isStorageFolder } from '../hooks/useStorageFolder';
import DocumentBreadcrumbs from '../components/dashboard/DocumentBreadcrumbs';
import { canEditContracts } from '../utils/permissions';
// src/pages/ContractRecord.jsx
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AnimatePresence } from 'framer-motion';
import { ArrowLeft, FileText, Folder, FolderPlus, Pencil, Trash2, Workflow } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  approvalsApi,
  commentsApi,
  contractsApi,
  phasesApi,
  storageApi,
} from '../api/contracts';
import { useUser } from '../hooks/useUser';
import {
  CONTRACT_CURRENCY,
  formatCurrency,
  formatDate,
  formatFileSize,
  getI18nOrFallback,
} from '../utils/formatters';
import {
  APPROVAL_REQUESTABLE_STAGES,
  getContractStage,
  isRejected,
} from '../utils/stages';
import { contractActivity } from '../utils/activity';
import { getCategoryLabel } from '../utils/constants';
import { sanitizeFileName } from '../utils/uploads';
import { StageTag } from '../components/dashboard/StageTag';
import EditContractModal from '../components/dashboard/EditContractModal';
import DraftNotice from '../components/common/DraftNotice';
import RetryNotice from '../components/common/RetryNotice';
import HeaderAppSwitcher from '../components/layout/HeaderAppSwitcher';
import { useDraftRecovery } from '../hooks/useDraftRecovery';
import { useRevalidate } from '../hooks/useRevalidate';
import '../components/dashboard/dashboard.css';

/** The sidebar's "Full record" row reopens whatever was last read here. */
export const LAST_RECORD_KEY = 'ledger.lastRecordId';

const ContractRecord = () => {
  const { contractId } = useParams();
  const navigate = useNavigate();
  const { t, i18n } = useTranslation();
  const { user } = useUser() ?? {};

  const [contract, setContract] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const approvalInFlight = useRef(false);

  const folder = useStorageFolder(`uploads/${contractId}`);
  const documents = folder.files;
  const loadDocuments = folder.reload;
  const [comments, setComments] = useState([]);
  const [commentText, setCommentText] = useState('');
  const [posting, setPosting] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [commentsError, setCommentsError] = useState(null);
  const loadGeneration = useRef(0);
  const commentsGeneration = useRef(0);
  const [phases, setPhases] = useState([]);
  const [phasesError, setPhasesError] = useState(null);
  /** The open approval request: null when there is none, undefined when unknown. */
  const [pendingRequest, setPendingRequest] = useState(undefined);
  const contextGeneration = useRef(0);
  const commentRecovery = useDraftRecovery({
    accountId: user?.id, scope: `comment:${contractId}`, value: commentText,
    dirty: !!commentText.trim(), onRestore: (text) => { if (typeof text === 'string') setCommentText(text); },
  });

  const canEdit = canEditContracts(user);

  const loadContract = useCallback(async () => {
    if (!contractId) return;
    const request = ++loadGeneration.current;
    try {
      const data = await contractsApi.getById(contractId);
      if (request !== loadGeneration.current) return;
      setContract(data || null);
      setLoadError(null);
    } catch (err) {
      if (request !== loadGeneration.current) return;
      console.error('Could not load contract:', err);
      if (err.code === 'PGRST116' && /0 rows/.test(err.details || '')) {
        setContract(null); setLoadError(null);
      } else setLoadError(err);
    } finally {
      if (request === loadGeneration.current) setLoading(false);
    }
  }, [contractId]);

  const loadComments = useCallback(async () => {
    const request = ++commentsGeneration.current;
    try {
      const notes = await commentsApi.getByContractId(contractId);
      if (request === commentsGeneration.current) { setComments(notes || []); setCommentsError(null); }
    } catch (error) { if (request === commentsGeneration.current) setCommentsError(error); }
  }, [contractId]);

  /** Phases feed Activity; the open request decides what can be sent. */
  const loadContext = useCallback(async () => {
    const request = ++contextGeneration.current;
    const [phaseRows, open] = await Promise.allSettled([
      phasesApi.getByContractId(contractId),
      approvalsApi.getPendingByContractId(contractId),
    ]);
    if (request !== contextGeneration.current) return;
    setPhasesError(phaseRows.status === 'rejected' ? phaseRows.reason : null);
    if (phaseRows.status === 'fulfilled') setPhases(phaseRows.value || []);
    setPendingRequest(open.status === 'fulfilled' ? open.value : undefined);
  }, [contractId]);

  useEffect(() => { loadContext(); return () => { contextGeneration.current += 1; }; }, [loadContext]);
  useEffect(() => { loadContract(); return () => { loadGeneration.current += 1; }; }, [loadContract]);
  useEffect(() => { loadComments(); return () => { commentsGeneration.current += 1; }; }, [loadComments]);
  useRevalidate(() => { if (!busy) return Promise.all([loadContract(), loadComments(), loadContext()]); });

  useEffect(() => {
    if (contractId) browserStorage.setItem(LAST_RECORD_KEY, String(contractId));
  }, [contractId]);

  const stage = getContractStage(contract);
  const title = contract ? getI18nOrFallback(t, contract, 'title_i18n', 'title') : '';
  const canSendForApproval = canEdit && !pendingRequest && APPROVAL_REQUESTABLE_STAGES.includes(stage);

  const activity = useMemo(() => contractActivity(t, contract, phases), [t, contract, phases]);

  const facts = useMemo(() => {
    if (!contract) return [];
    const money = contract.contract_value
      ? formatCurrency(contract.contract_value, CONTRACT_CURRENCY, i18n.language)
      : '—';
    return [
      { key: 'status', label: t('status_label', 'Status'), node: <StageTag stage={stage} rejected={isRejected(contract)} /> },
      { key: 'version', label: t('approvalRequests.version', 'Version'), value: contract.version || '—' },
      { key: 'owner', label: t('dashboard.col.owner', 'Owner'), value: contract.author || '—' },
      {
        key: 'category',
        label: t('dashboard.col.category', 'Category'),
        value: contract.category ? getCategoryLabel(t, contract.category) : '—',
      },
      { key: 'counterparty', label: t('dashboard.counterparty', 'Counterparty'), value: contract.client_name || '—' },
      { key: 'value', label: t('record.contractValue', 'Contract value'), value: money },
      {
        key: 'expires',
        label: t('dashboard.col.expires', 'Expires'),
        value: contract.expiry_date ? formatDate(contract.expiry_date, {}, i18n.language) : '—',
      },
      {
        key: 'created',
        label: t('record.created', 'Created'),
        value: contract.created_at ? formatDate(contract.created_at, {}, i18n.language) : '—',
      },
      {
        key: 'updated',
        label: t('table.lastUpdated', 'Last Updated'),
        value: contract.updated_at ? formatDate(contract.updated_at, {}, i18n.language) : '—',
      },
    ];
  }, [contract, stage, t, i18n.language]);

  const openDocument = async (name) => {
    try {
      const url = await storageApi.getSignedUrl(`${folder.prefix}/${name}`);
      if (url) window.open(url, '_blank', 'noopener');
    } catch (err) {
      console.error('Could not open document:', err);
    }
  };

  const handleSave = async (target, updates, attachments = [], removedFiles = [], attachmentFolder = '') => {
    if (!canEdit || busy) throw new Error('Verify your access before saving changes.');
    setBusy(true);
    try {
      const result = await saveContractEdit(target, updates, attachments, removedFiles, attachmentFolder);
      await Promise.all([loadContract(), loadDocuments(), loadContext()]);
      return result;
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!canEdit || busy) return;
    const confirmed = window.confirm(
      t('dashboard.confirmDelete', 'Delete "{{name}}"? This cannot be undone.', { name: title })
    );
    if (!confirmed) return;

    setBusy(true);
    try {
      const result = await contractsApi.delete(contract.id, { expectedRevision: contract.revision });
      if (result?.cleanup_pending) toast.error(t('dashboard.cleanupPending',
        'Contract deleted. Document cleanup is pending and will be retried automatically.'));
      browserStorage.removeItem(LAST_RECORD_KEY);
      navigate('/');
    } catch (err) {
      console.error('Delete failed:', err);
      toast.error(t('dashboard.deleteFailed', 'Could not delete contract: {{msg}}', { msg: err.message }));
    } finally {
      setBusy(false);
    }
  };

  /** A folder exists in storage only as long as something is in it, so a new one
      is held open by a `.keep` marker - the same convention FileBrowser used. */
  const handleNewFolder = async () => {
    if (!canEdit || busy) return;
    const raw = window.prompt(t('record.newFolderPrompt', 'Folder name'));
    if (raw === null) return;
    const name = sanitizeFileName(raw.trim());
    if (!name || name === '.' || name === '..') {
      toast.error(t('record.folderNameInvalid', 'Folder name must contain letters or numbers.'));
      return;
    }

    setBusy(true);
    try {
      await storageApi.upload(
        `${folder.prefix}/${name}/.keep`,
        new Blob(['keep'], { type: 'text/plain' })
      );
      toast.success(t('record.folderCreated', 'Folder "{{name}}" created.', { name }));
      await loadDocuments();
    } catch (err) {
      console.error('Could not create folder:', err);
      toast.error(t('record.folderFailed', 'Could not create folder: {{msg}}', { msg: err.message }));
    } finally {
      setBusy(false);
    }
  };

  /**
   * The database commits the request and initial transition together.
   */
  const handleSendForApproval = async () => {
    if (!canSendForApproval || busy || approvalInFlight.current) return;
    approvalInFlight.current = true;
    setBusy(true);
    try {
      await approvalsApi.create({
        contract_id: contract.id,
        expected_revision: contract.revision,
        requester_id: user?.id,
        requester_email: user?.email,
        message: t('dashboard.approvalRequestMessage', 'Approval requested for "{{name}}".', {
          name: title || '',
        }),
        status: 'pending',
      });
      // The server returns an existing open request instead of filing a second one,
      // so only claim it was sent when we knew there was none.
      toast.success(pendingRequest === null
        ? t('success.approvalRequestSent', 'Approval request sent successfully!')
        : t('dashboard.approvalPending', 'Awaiting approval'));
      await Promise.all([loadContract(), loadContext()]);
    } catch (err) {
      console.error('Send for approval failed:', err);
      toast.error(t('dashboard.approvalFailed', 'Could not send for approval: {{msg}}', { msg: err.message }));
    } finally {
      approvalInFlight.current = false;
      setBusy(false);
    }
  };

  const postComment = async () => {
    const body = commentText.trim();
    if (!body || posting || user?.recoveryPending || commentRecovery.pending) return;
    setPosting(true);
    try {
      // contract_comments RLS is WITH CHECK (auth.uid() = user_id), so the row
      // must carry the author's id or the insert is rejected.
      await commentsApi.create({
        contract_id: contract.id,
        user_id: user?.id,
        user_email: user?.email,
        comment: body,
      });
      commentRecovery.clear();
      setCommentText('');
      await loadComments();
    } catch (err) {
      console.error('Could not post comment:', err);
      toast.error(t('dashboard.commentFailed', 'Could not post comment: {{msg}}', { msg: err.message }));
    } finally {
      setPosting(false);
    }
  };

  if (loading) {
    return (
      <div className="ledger ledger-record">
        <header className="ledger-record__head">
          <HeaderAppSwitcher />
        </header>
        <p className="ledger-state">{t('dashboard.loading', 'Loading...')}</p>
      </div>
    );
  }

  if (!contract && loadError) {
    return (
      <div className="ledger">
        <header className="ledger-record__head">
          <HeaderAppSwitcher />
        </header>
        <RetryNotice onRetry={loadContract} />
      </div>
    );
  }

  if (!contract) {
    return (
      <div className="ledger ledger-record">
        <header className="ledger-record__head">
          <button
            type="button"
            className="btn-icon"
            onClick={() => navigate('/')}
            aria-label={t('buttons.back', 'Back')}
          >
            <ArrowLeft size={19} />
          </button>
          <h1 className="ledger-record__brand">
            {t('lifecycle.contractNotFound', 'Contract not found')}
          </h1>
          <HeaderAppSwitcher />
        </header>
        <p className="ledger-state">
          {t('lifecycle.contractNotFoundMessage',
            'The requested contract could not be found or you may not have access to it.')}
        </p>
      </div>
    );
  }

  return (
    <div className="ledger ledger-record">
      {loadError && <RetryNotice onRetry={loadContract} />}
      <header className="ledger-record__head">
        <button
          type="button"
          className="btn-icon"
          onClick={() => navigate('/')}
          aria-label={t('buttons.back', 'Back')}
          title={t('buttons.back', 'Back')}
        >
          <ArrowLeft size={19} />
        </button>
        <h1 className="ledger-record__brand" title={title}>{title || '—'}</h1>
        <StageTag stage={stage} rejected={isRejected(contract)} />
        <HeaderAppSwitcher />
      </header>

      <div className="ledger-record__body">
        <div>
          <p className="ledger-record__eyebrow">
            {contract.category
              ? getCategoryLabel(t, contract.category)
              : t('dashboard.uncategorized', 'Uncategorized')}
          </p>
          <h2 className="ledger-record__title">{title || '—'}</h2>
        </div>

        <div className="ledger-record__actions">
          <button
            type="button"
            className="btn-accent"
            onClick={() => navigate(`/phases/${contract.id}`)}
          >
            <Workflow size={15} aria-hidden="true" />
            {t('phaseManagement.title', 'Phase management')}
          </button>
          {canEdit && (
            <>
              <button type="button" className="btn-secondary" onClick={() => setEditing(true)}>
                <Pencil size={15} aria-hidden="true" />
                {t('buttons.edit', 'Edit')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={handleNewFolder}
                disabled={busy}
              >
                <FolderPlus size={15} aria-hidden="true" />
                {t('buttons.newFolder', 'New Folder')}
              </button>
              <button
                type="button"
                className="btn-secondary"
                onClick={handleDelete}
                disabled={busy}
              >
                <Trash2 size={15} aria-hidden="true" />
                {t('buttons.deleteContract', 'Delete')}
              </button>
            </>
          )}
        </div>

        <section className="ledger-panel">
          <div className="ledger-panel__head">
            <span className="ledger-panel__label">{t('contractDetails', 'Contract Details')}</span>
          </div>
          <div className="ledger-panel__body">
            <dl className="ledger-record__facts">
              {facts.map((f) => (
                <div key={f.key} className="ledger-record__fact">
                  <dt>{f.label}</dt>
                  <dd>{f.node ?? f.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section className="ledger-panel">
          <div className="ledger-panel__head">
            <span className="ledger-panel__label">{t('record.description', 'Description')}</span>
          </div>
          <div className="ledger-panel__body">
            <p className="ledger-record__text">
              {contract.description || contract.content
                || t('record.noDescription', 'No description provided.')}
            </p>
          </div>
        </section>

        <section className="ledger-panel">
          <div className="ledger-panel__head">
            <span className="ledger-panel__label">{t('dashboard.documents', 'Documents')}</span>
            <button
              type="button"
              className="ledger-panel__action"
              onClick={handleSendForApproval}
              disabled={!canSendForApproval || busy}
              title={canSendForApproval || pendingRequest
                ? undefined
                : t('record.approvalUnavailable', 'This contract cannot be sent for approval.')}
            >
              {pendingRequest
                ? t('dashboard.approvalPending', 'Awaiting approval')
                : t('dashboard.sendForApproval', 'Send for approval')}
            </button>
          </div>
          <div className="ledger-panel__body">
            <DocumentBreadcrumbs folder={folder} />
            {documents.length === 0 && !folder.loading && !folder.error ? (
              <p className="ledger-record__empty">{t('dashboard.noDocuments', 'No documents yet.')}</p>
            ) : (
              documents.map((doc) => (
                <button
                  key={doc.name}
                  type="button"
                  className="ledger-record__row"
                  onClick={() => isStorageFolder(doc) ? folder.enter(doc.name) : openDocument(doc.name)}
                >
                  {isStorageFolder(doc) ? <Folder size={16} aria-hidden="true" /> : <FileText size={16} aria-hidden="true" style={{ flexShrink: 0 }} />}
                  <span className="ledger-record__row-name">{doc.name}</span>
                  <span className="ledger-record__row-meta">
                    {isStorageFolder(doc) ? '→' : formatFileSize(doc.metadata?.size ?? 0)}
                  </span>
                </button>
              ))
            )}
          </div>
        </section>

        <section className="ledger-panel">
          <div className="ledger-panel__head">
            <span className="ledger-panel__label">{t('dashboard.activity', 'Activity')}</span>
          </div>
          <div className="ledger-panel__body">
            {phasesError && <RetryNotice onRetry={loadContext} />}
            {activity.map((entry) => (
              <div key={entry.id} className="ledger-record__row">
                <span className="ledger-record__row-name">
                  {entry.name}
                </span>
                <span className="ledger-record__row-meta">
                  {entry.date ? formatDate(entry.date, {}, i18n.language) : '—'}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="ledger-panel">
          <div className="ledger-panel__head">
            <span className="ledger-panel__label">{t('dashboard.comments', 'Comments')}</span>
          </div>
          <div className="ledger-panel__body">
            {commentsError && <RetryNotice onRetry={loadComments} />}
            {comments.length === 0 && !commentsError ? (
              <p className="ledger-record__empty">{t('dashboard.noComments', 'No comments yet.')}</p>
            ) : (
              comments.map((c) => (
                <div key={c.id} className="ledger-record__comment">
                  <span className="ledger-record__comment-author">
                    {c.user_name || c.user_email || t('dashboard.unknownAuthor', 'Unknown')}
                  </span>
                  <span className="ledger-record__comment-body">{c.comment || c.content || ''}</span>
                </div>
              ))
            )}

            <div className="ledger-record__compose">
              <DraftNotice recovery={commentRecovery} />
              <textarea
                value={commentText}
                disabled={posting || commentRecovery.pending}
                onChange={(e) => setCommentText(e.target.value)}
                placeholder={t('dashboard.addComment', 'Add a comment...')}
                aria-label={t('dashboard.addComment', 'Add a comment...')}
              />
              <button
                type="button"
                className="btn-accent"
                onClick={postComment}
                disabled={posting || user?.recoveryPending || commentRecovery.pending || !commentText.trim()}
              >
                {t('dashboard.postComment', 'Post comment')}
              </button>
            </div>
          </div>
        </section>
      </div>

      <AnimatePresence>
        {editing && (
          <EditContractModal
            key="edit"
            contract={contract}
            busy={busy}
            approvalPending={!!pendingRequest}
            onCancel={() => setEditing(false)}
            onSave={handleSave}
          />
        )}
      </AnimatePresence>
    </div>
  );
};

export default ContractRecord;
