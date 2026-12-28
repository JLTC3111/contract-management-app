import assert from 'node:assert/strict';
import test from 'node:test';
import { harness, button, named, nodes, textOf } from './helpers/componentHarness.mjs';

const request = { id: 10, contract_id: 20, status: 'pending', contracts: { id: 20, title: 'Agreement', stage: 'in_review' } };
const approvalSeed = (row = request) => [[row], false, {}, null, '', false, null];

test('editor approval controls are disabled and their handlers reject direct invocation', async () => {
  let writes = 0;
  const app = harness({ seed: approvalSeed(), api: { approvalsApi: { decide: async () => { writes++; }, update: async () => { writes++; } } } });
  const Page = app.load('src/pages/ApprovalsBoard.jsx').default;
  const tree = app.render(Page);
  const approve = button(tree, 'approval_board_approve');
  const edit = button(tree, 'approval_board_edit');
  assert.equal(approve.props.disabled, true);
  assert.equal(edit.props.disabled, true);
  await approve.props.onClick();
  edit.props.onClick();
  assert.equal(writes, 0);
  assert.equal(app.state[3], null);
});

test('reopening a stored terminal request exposes no approval buttons', () => {
  const app = harness({ seed: approvalSeed({ ...request, status: 'approved' }), user: { id: 'approver', role: 'approver' } });
  const tree = app.render(app.load('src/pages/ApprovalsBoard.jsx').default);
  assert.equal(button(tree, 'approval_board_approve'), undefined);
  assert.equal(button(tree, 'approval_board_reject'), undefined);
});

test('a failed approval transaction leaves the request pending and retryable', async () => {
  const app = harness({ seed: approvalSeed(), user: { id: 'approver', role: 'approver' },
    api: { approvalsApi: { decide: async () => { throw new Error('Rejected transaction'); } } } });
  const Page = app.load('src/pages/ApprovalsBoard.jsx').default;
  await button(app.render(Page), 'approval_board_approve').props.onClick();
  assert.equal(app.state[2][request.id], undefined);
  assert.equal(button(app.render(Page), 'approval_board_approve').props.disabled, false);
});

test('a fast double click submits only one decision transaction', async () => {
  let calls = 0;
  let resolve;
  const app = harness({ seed: approvalSeed(), user: { id: 'approver', role: 'approver' }, api: {
    approvalsApi: { decide: () => { calls++; return new Promise((done) => { resolve = done; }); } },
    contractsApi: { getById: async () => ({ ...request.contracts, stage: 'negotiation' }) },
  } });
  const Page = app.load('src/pages/ApprovalsBoard.jsx').default;
  const approve = button(app.render(Page), 'approval_board_approve');
  const first = approve.props.onClick();
  await approve.props.onClick();
  assert.equal(calls, 1);
  resolve({ ...request, status: 'approved' });
  await first;
  assert.equal(button(app.render(Page), 'approval_board_approve'), undefined);
});

test('failed phase completion does not start the next phase or dismiss the dialog', async () => {
  const phases = [{ id: 1, phase_number: 1, status: 'active', tasks: [] }, { id: 2, phase_number: 2, status: 'pending', tasks: [] }];
  const updates = [];
  const app = harness({ seed: [phases, false, false, new Set(), {}, { type: 'complete', phaseId: 1 }], api: {
    phasesApi: { update: async (id) => { updates.push(id); throw new Error('Write failed'); } },
  } });
  const Page = app.load('src/components/PhaseManagement.jsx').default;
  await named(app.render(Page, { contractId: 10 }), 'PhaseConfirmModal').props.onConfirm();
  assert.deepEqual(updates, [1]);
  assert.equal(app.state[0][1].status, 'pending');
  assert.equal(app.state[5].phaseId, 1);
});

test('completing the last task submits one phase update and refreshes the committed state', async () => {
  const phase = { id: 1, phase_number: 1, status: 'active', tasks: [{ id: 'task', completed: false }] };
  const updates = [];
  const committed = [{ ...phase, status: 'completed' }, { id: 2, phase_number: 2, status: 'active' }];
  const app = harness({ seed: [[phase], false, false, new Set(), {}, null], api: {
    phasesApi: { update: async (id, change) => updates.push({ id, change }), getByContractId: async () => committed },
  } });
  const Page = app.load('src/components/PhaseManagement.jsx').default;
  await named(app.render(Page, { contractId: 10 }), 'PhaseCard').props.onToggleTask(1, 'task');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].id, 1);
  assert.equal(updates[0].change.status, 'completed');
  assert.equal(app.state[0], committed);
});

test('folder navigation keeps empty folders visible and nested paths intact', async () => {
  const paths = [];
  const app = harness({ api: { storageApi: { listFiles: async (prefix) => {
    paths.push(prefix);
    return prefix.endsWith('/Legal') ? [{ name: '.keep', id: 'marker', metadata: {} }, { name: 'terms.pdf', id: 'file', metadata: {} }] :
      [{ name: 'Legal', id: null, metadata: null }];
  } } } });
  const { useStorageFolder, isStorageFolder } = app.load('src/hooks/useStorageFolder.js');
  const render = () => app.render(() => useStorageFolder('uploads/10'));
  let folder = render();
  await folder.reload();
  folder = render();
  assert.equal(isStorageFolder(folder.files[0]), true);
  folder.enter(folder.files[0].name);
  folder = render();
  await folder.reload();
  folder = render();
  assert.equal(folder.files.length, 1);
  assert.equal(folder.relativeName('terms.pdf'), 'Legal/terms.pdf');
  assert.equal(isStorageFolder(folder.files[0]), false);
  folder.goTo('');
  assert.equal(render().prefix, 'uploads/10');
  assert.deepEqual(paths, ['uploads/10', 'uploads/10/Legal']);
});

const dashboardRow = { id: 20, title: 'Agreement', status: 'rejected', stage: 'in_review', revision: 4 };
const dashboardSeed = (row = dashboardRow) => [[row], false, false, '', false, '', 'All', 'all', 'table', new Set(), row.id, row, null];

test('dashboard double submission makes one atomic request and no separate contract update', async () => {
  let calls = 0;
  let resolve;
  const app = harness({ seed: dashboardSeed({ ...dashboardRow, stage: 'draft', status: 'draft' }), api: {
    approvalsApi: { create: (payload) => {
      assert.equal(payload.expected_revision, 4);
      calls++;
      return new Promise((done) => { resolve = done; });
    } },
    contractsApi: { update: () => assert.fail('Submission must be one database transaction'), getAll: async () => [] },
  } });
  const Page = app.load('src/pages/Dashboard.jsx').default;
  const send = named(app.render(Page), 'DetailDrawer').props.onSendForApproval;
  const first = send({ ...dashboardRow, stage: 'draft', status: 'draft' });
  await send(dashboardRow);
  assert.equal(calls, 1);
  resolve({ status: 'pending' });
  await first;
  assert.equal(app.state[2], false);
  assert.equal(app.state[10], null);
});

test('failed dashboard submission remains retryable without a partial local transition', async () => {
  const row = { ...dashboardRow, stage: 'draft', status: 'draft' };
  const app = harness({ seed: dashboardSeed(row), api: {
    approvalsApi: { create: async () => { throw new Error('Transaction rolled back'); } },
    contractsApi: { update: () => assert.fail('Must not write separately') },
  } });
  const Page = app.load('src/pages/Dashboard.jsx').default;
  await named(app.render(Page), 'DetailDrawer').props.onSendForApproval(row);
  assert.equal(app.state[0][0].stage, 'draft');
  assert.equal(app.state[2], false);
  assert.equal(app.state[10], row.id);
});

test('renaming a rejected contract preserves status and sends the loaded revision', async () => {
  let saved;
  const app = harness({ seed: dashboardSeed(), api: { contractsApi: {
    update: async (...args) => { saved = args; }, getAll: async () => [],
  } } });
  const Page = app.load('src/pages/Dashboard.jsx').default;
  await named(app.render(Page), 'EditContractModal').props.onSave(dashboardRow, { title: 'Renamed', stage: 'in_review' });
  assert.equal(saved[0], 20);
  assert.equal(saved[1].title, 'Renamed');
  assert.equal('status' in saved[1], false);
  assert.equal('stage' in saved[1], false);
  assert.equal(saved[2].expectedRevision, 4);
});

test('dashboard approval counts come from pending requests, not contract stages', async () => {
  const rows = ['in_review', 'negotiation', 'awaiting_signature'].map((stage, id) => ({ ...dashboardRow, id, stage, status: 'draft' }));
  for (const pending of [[], [request]]) {
    const app = harness({ api: {
      contractsApi: { getAll: async () => rows }, approvalsApi: { getPending: async () => pending },
    } });
    const Page = app.load('src/pages/Dashboard.jsx').default;
    app.render(Page);
    await app.runEffects();
    const tree = app.render(Page);
    assert.equal(named(tree, 'DashboardHeader').props.approvalsCount, pending.length);
    assert.equal(named(tree, 'DashboardHeader').props.pendingCount, pending.length);
    assert.equal(named(tree, 'StatStrip').props.totals.pending, pending.length);
  }
});

test('a failed approval count reads as unknown and leaves the contract list usable', async () => {
  const app = harness({ api: {
    contractsApi: { getAll: async () => [dashboardRow] },
    approvalsApi: { getPending: async () => { throw new Error('Connection lost'); } },
  } });
  const Page = app.load('src/pages/Dashboard.jsx').default;
  app.render(Page);
  await app.runEffects();
  const tree = app.render(Page);
  assert.equal(named(tree, 'DashboardHeader').props.approvalsCount, '—');
  assert.equal(named(tree, 'StatStrip').props.totals.pending, '—');
  assert.ok(named(tree, 'ContractsTable'));
});

test('a failed dashboard load shows an error and retry instead of zero totals', async () => {
  let attempts = 0;
  const app = harness({ api: { contractsApi: { getAll: async () => {
    if (++attempts === 1) throw new Error('Connection lost');
    return [dashboardRow];
  } } } });
  const Page = app.load('src/pages/Dashboard.jsx').default;
  app.render(Page);
  await app.runEffects();
  let tree = app.render(Page);
  assert.ok(nodes(tree).some((node) => node.props?.role === 'alert'));
  assert.equal(named(tree, 'StatStrip'), undefined);
  assert.equal(named(tree, 'ContractsTable'), undefined);
  assert.match(textOf(tree), /Could not load contracts/);
  await button(tree, 'Retry').props.onClick();
  tree = app.render(Page);
  assert.equal(nodes(tree).some((node) => node.props?.role === 'alert'), false);
  assert.equal(named(tree, 'StatStrip').props.totals.total, 1);
});

test('superseded approval details explain the required resubmission', () => {
  const app = harness({ seed: approvalSeed({ ...request, status: 'superseded' }), user: { id: 'approver', role: 'approver' } });
  const tree = app.render(app.load('src/pages/ApprovalsBoard.jsx').default);
  assert.equal(button(tree, 'approval_board_approve'), undefined);
  assert.match(textOf(tree), /contract changed.*new approval/i);
});

test('the shared request form also commits through one transaction without overwriting a later stage', async () => {
  let submitted = 0;
  const app = harness({ seed: [true, 'Review these terms', false], api: {
    approvalsApi: { create: async (payload) => { submitted++; assert.equal(payload.expected_revision, 4); return { status: 'pending' }; } },
    contractsApi: { update: () => assert.fail('No second lifecycle write is allowed') },
  } });
  const Form = app.load('src/components/ApprovalRequestForm.jsx').default;
  await button(app.render(Form, { contractId: 20, contract: dashboardRow }), 'send_request').props.onClick();
  assert.equal(submitted, 1);
  assert.equal(app.state[0], false);
});

const loadDashboard = async (rows, { pending = [], notices = [], ...api } = {}, options = {}) => {
  const app = harness({ ...options, api: {
    contractsApi: { getAll: async () => rows, ...api.contractsApi },
    approvalsApi: { getPending: async () => pending, ...api.approvalsApi },
    notificationsApi: { getUnread: async () => notices, ...api.notificationsApi },
  } });
  const Page = app.load('src/pages/Dashboard.jsx').default;
  app.render(Page);
  await app.runEffects();
  return { app, render: () => app.render(Page) };
};

test('the bell shows unread notifications that still apply and clears them once read', async () => {
  const read = [];
  const expired = { ...dashboardRow, status: 'expired', stage: 'executed' };
  const notice = (id, contract_id) => ({ id, contract_id, title: 'Contract Expired', message: `Notice ${id}` });
  const { app, render } = await loadDashboard([expired, { ...dashboardRow, id: 21 }], {
    notices: [notice(1, 20), notice(2, 21), notice(3, 999)],
    notificationsApi: { markRead: async (id) => { read.push(id); } },
  });
  let header = named(render(), 'DashboardHeader').props;
  assert.equal(header.notices.map((n) => n.id).join(), '1');
  header.onNotificationClick({ type: 'notice', notice: header.notices[0] });
  await new Promise((done) => setTimeout(done, 0));
  header = named(render(), 'DashboardHeader').props;
  assert.equal(read.join(), '1');
  assert.equal(header.notices.length, 0);
  assert.equal(app.state[10], 20);
});

test('the bell says all is clear only once everything it draws on has loaded', async () => {
  const offline = async () => { throw new Error('Offline'); };
  const status = async (api, options) => named((await loadDashboard([], api, options)).render(), 'DashboardHeader').props.bellStatus;
  assert.equal(await status({}), 'ready');
  assert.equal(await status({ notificationsApi: { getUnread: offline } }), 'failed');
  assert.equal(await status({ contractsApi: { getAll: offline } }), 'failed');
  assert.equal(await status({ contractsApi: { getAll: () => new Promise(() => {}) } }), 'loading');

  for (const [bellStatus, text] of [['ready', 'Nothing needs attention.'], ['loading', 'Loading...'], ['failed', 'Could not load']]) {
    const app = harness({ mocks: {
      '../../hooks/useTheme': { useTheme: () => ({}) }, '../../lib/navigationPreferences.js': { withNavigationPreferences: () => '' },
      '../../i18n/languages': { LANGUAGES: [], languageFor: () => ({}) },
    } });
    const Header = app.load('src/components/dashboard/DashboardHeader.jsx').default;
    const tree = app.render(Header, { expiring: [], notices: [], pendingCount: 0, bellOpen: true, bellStatus });
    assert.ok(textOf(tree).includes(text), bellStatus);
  }
});

test('a viewer, who cannot read approval requests, is not told there are none', async () => {
  let asked = 0;
  const { render } = await loadDashboard([dashboardRow], { approvalsApi: { getPending: async () => { asked++; return []; } } },
    { user: { id: 'viewer', role: 'viewer' } });
  assert.equal(named(render(), 'DashboardHeader').props.approvalsCount, '—');
  assert.equal(named(render(), 'StatStrip').props.totals.pending, '—');
  assert.equal(named(render(), 'DashboardHeader').props.bellStatus, 'ready');
  assert.equal(asked, 0);
});

test('dashboard search matches owners', async () => {
  const { app, render } = await loadDashboard([{ ...dashboardRow, author: 'Linh' }, { ...dashboardRow, id: 21, author: 'Quang' }]);
  app.state[3] = 'Linh';
  assert.equal(named(render(), 'ContractsTable').props.contracts.map((c) => c.id).join(), '20');
});

test('active value counts signed contracts in force only', async () => {
  const row = (id, stage, status) => ({ ...dashboardRow, id, stage, status, contract_value: 10 ** id });
  const { render } = await loadDashboard([row(0, 'executed', 'completed'), row(1, 'executed', 'expiring'),
    row(2, 'executed', 'expired'), row(3, 'draft', 'draft'), row(4, 'in_review', 'rejected'), row(5, 'draft', 'expiring')]);
  assert.equal(named(render(), 'StatStrip').props.totals.activeValue, 11);
});

test('advancing a stage asks first and warns about an open request', async () => {
  const asked = [];
  let writes = 0;
  const { app, render } = await loadDashboard([{ ...dashboardRow, status: 'pending' }], {
    pending: [request], contractsApi: { update: async () => { writes++; } },
  }, { globals: { window: { confirm: (text) => { asked.push(text); return false; }, alert() {}, addEventListener() {}, removeEventListener() {} } } });
  app.state[10] = 20;
  const drawer = named(render(), 'DetailDrawer').props;
  assert.equal(drawer.approvalPending, true);
  await drawer.onAdvance(drawer.contract);
  assert.equal(writes, 0);
  assert.match(asked[0], /approval request is pending/);
});

test('activity lists recorded events with their own dates, never the last edit', () => {
  const { contractActivity } = harness().load('src/utils/activity.js');
  const t = (key, fallback, values = {}) => fallback.replace(/\{\{(\w+)\}\}/g, (_, name) => values[name]);
  const events = contractActivity(t, { status: 'expired', created_at: '2024-01-01', updated_at: '2026-12-25', expiry_date: '2025-01-17' }, [
    { id: 1, name: 'Tender', status: 'completed', end_date: '2024-02-01', phase_number: 1 },
    { id: 2, name: 'Legal', status: 'pending', created_at: '2024-01-01', phase_number: 2 },
  ]);
  assert.equal(events.map((e) => `${e.name} ${e.date}`).join('; '),
    'Contract expired 2025-01-17; Tender: completed 2024-02-01; Created 2024-01-01');

  // As on live: stamped hours late, with each phase starting the instant the last one ended.
  const old = contractActivity(t, { status: 'in_progress', created_at: '2026-03-20T15:09:02Z' }, [
    { id: 1, name: 'Tender', status: 'completed', start_date: '2026-03-20T08:08:32Z', end_date: '2026-03-20T08:09:01Z', phase_number: 1 },
    { id: 2, name: 'Legal', status: 'active', start_date: '2026-03-20T08:09:01Z', phase_number: 2 },
  ]);
  assert.equal(old.map((e) => e.name).join('; '), 'Legal: started; Tender: completed; Created');
});

test('a phase reads as completed only when it is closed with nothing left', () => {
  const { phaseState } = harness().load('src/components/phase-management/constants.js');
  assert.equal(phaseState({ status: 'completed', progress: 100 }), 'done');
  assert.equal(phaseState({ status: 'completed' }), 'done');
  assert.equal(phaseState({ status: 'active', progress: 100 }), 'active');
  assert.equal(phaseState({ status: 'completed', progress: 50 }), 'active');
});

test('rejected contracts carry a Rejected tag, including beneath an expiry override', () => {
  const { isRejected } = harness().load('src/utils/stages.js');
  assert.equal(isRejected({ status: 'rejected' }), true);
  assert.equal(isRejected({ status: 'expiring', lifecycle_status: 'rejected' }), true);
  assert.equal(isRejected({ status: 'pending', lifecycle_status: 'pending' }), false);
  const { StageTag } = harness().load('src/components/dashboard/StageTag.jsx');
  assert.match(textOf(StageTag({ stage: 'in_review', rejected: true })), /Rejected/);
});

test('the analytics export marks rejected contracts like the screen does', async () => {
  let file;
  const app = harness({ globals: {
    URL: { createObjectURL: (blob) => { file = blob; }, revokeObjectURL() {} }, document: { createElement: () => ({ click() {} }) },
  } });
  const Analytics = app.load('src/components/ContractAnalytics.jsx').default;
  const contracts = [{ ...dashboardRow, status: 'rejected' }, { ...dashboardRow, id: 21, title: 'Fine', status: 'pending' }];
  button(app.render(Analytics, { contracts }), 'Export to CSV').props.onClick();
  const lines = (await file.text()).split(/\r?\n/);
  assert.match(lines.find((line) => line.includes(dashboardRow.title)), /In Review \(Rejected\)/);
  assert.doesNotMatch(lines.find((line) => line.includes('Fine')), /Rejected/);
});

test('failed analytics and phase loads offer a retry instead of empty results', async () => {
  const offline = async () => { throw new Error('Offline'); };
  let app = harness({ api: { contractsApi: { getAll: offline } } });
  let Page = app.load('src/pages/ContractLifecycleManager.jsx').default;
  app.render(Page);
  await app.runEffects();
  assert.ok(named(app.render(Page), 'RetryNotice'));
  assert.equal(named(app.render(Page), 'ContractAnalytics'), undefined);

  for (const [error, retry] of [[new Error('Offline'), true], [Object.assign(new Error('None'), { code: 'PGRST116', details: 'The result contains 0 rows' }), false]]) {
    app = harness({ api: { contractsApi: { getAll: async () => [], getById: async () => { throw error; } } },
      mocks: { 'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ contractId: '20' }) } } });
    Page = app.load('src/pages/PhaseManagementPage.jsx').default;
    app.render(Page);
    await app.runEffects();
    const tree = app.render(Page);
    assert.equal(!!named(tree, 'RetryNotice'), retry);
    assert.equal(/could not be found/.test(textOf(tree)), !retry);
  }
});

test('the full record blocks a second request while one is open', async () => {
  const app = harness({ api: {
    contractsApi: { getById: async () => ({ ...dashboardRow, status: 'pending' }) }, commentsApi: { getByContractId: async () => [] },
    phasesApi: { getByContractId: async () => [] }, approvalsApi: { getPendingByContractId: async () => request },
    storageApi: { listFiles: async () => [] },
  }, mocks: { 'react-router-dom': { useNavigate: () => () => {}, useParams: () => ({ contractId: '20' }) } } });
  const Page = app.load('src/pages/ContractRecord.jsx').default;
  app.render(Page);
  await app.runEffects();
  assert.equal(button(app.render(Page), 'Awaiting approval').props.disabled, true);
});
