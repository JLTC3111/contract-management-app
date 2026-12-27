import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Clock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useUser } from '../hooks/useUser';
import { contractsApi } from '../api/contracts';
import ContractAnalytics from '../components/ContractAnalytics';
import RetryNotice from '../components/common/RetryNotice';
import HeaderAppSwitcher from '../components/layout/HeaderAppSwitcher';
import '../components/dashboard/dashboard.css';

/**
 * Page shell for Analytics & History: header row, then the analytics blocks.
 * `.ledger` is what carries the design tokens, so it has to stay on the root.
 */
const ContractLifecycleManager = () => {
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { user } = useUser();
  const [allContracts, setAllContracts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);

  const fetchAllContracts = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    try {
      const data = await contractsApi.getAll({ orderBy: 'updated_at', ascending: false });
      setAllContracts(data || []);
      setLoadError(null);
    } catch (error) {
      console.error('Error fetching contracts:', error);
      setLoadError(error);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => { fetchAllContracts(); }, [fetchAllContracts]);

  return (
    <div className="ledger ledger-analytics">
      <header className="ledger-analytics__head">
        <button
          type="button"
          className="btn-icon"
          onClick={() => navigate(-1)}
          aria-label={t('buttons.back', 'Back')}
          title={t('buttons.back', 'Back')}
        >
          <ArrowLeft size={19} />
        </button>
        <h1 className="ledger-analytics__title">
          {t('analytics.contractAnalyticsHistory', 'Contract Analytics & History')}
        </h1>
        <button type="button" className="btn-secondary" onClick={() => navigate('/phases')}>
          <Clock size={15} aria-hidden="true" />
          {t('phaseManagement.title', 'Phase Management')}
        </button>
        <HeaderAppSwitcher />
      </header>

      {loadError && <RetryNotice onRetry={fetchAllContracts} />}
      {/* Zeros would read as "no contracts" when nothing could be loaded. */}
      {(!loadError || allContracts.length > 0) && (
        <ContractAnalytics
          contracts={allContracts}
          loading={loading}
          onRefresh={fetchAllContracts}
        />
      )}
    </div>
  );
};

export default ContractLifecycleManager;
