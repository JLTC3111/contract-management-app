import assert from 'node:assert/strict';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { requestPasswordRecovery } from '../src/utils/passwordRecoveryRequest.js';
import { fetchWithDeadline, setSessionVerified } from '../src/utils/network.js';
import { harness, button, nodes, textOf } from './helpers/componentHarness.mjs';
import { normalizeRecoveryEmail } from '../supabase/functions/_shared/recoveryEmail.mjs';

test('recovery uses the server endpoint with a normalized email and no caller-controlled redirect', async () => {
  const calls = [];
  const client = { functions: { invoke: async (...args) => {
    calls.push(args);
    return { data: { success: true }, error: null };
  } } };
  assert.deepEqual(await requestPasswordRecovery(client, '  Person@Example.com  '), { error: null });
  assert.deepEqual(calls, [['contract-password-recovery', { body: { email: 'person@example.com' } }]]);
});

for (const code of ['email_address_invalid', 'user_not_found', 'over_email_send_rate_limit', 'over_request_rate_limit']) {
  test(`server rejection ${code} does not display a sent notice`, async () => {
    const client = { functions: { invoke: async () => ({
      data: null,
      error: { context: new Response(JSON.stringify({ success: false, code, error: 'Private diagnostics' }), { status: 400 }) },
    }) } };
    assert.deepEqual(await requestPasswordRecovery(client, 'person@example.com'), { error: { code } });
  });
}

test('missing success, server failures and unrecognized error codes fail closed', async () => {
  for (const result of [{ data: {} }, { data: { success: false, code: 'internal_database_detail' } },
    { error: new Error('Private diagnostics') }, { error: { context: new Response('Not JSON', { status: 502 }) } }]) {
    const client = { functions: { invoke: async () => result } };
    assert.deepEqual(await requestPasswordRecovery(client, 'person@example.com'), { error: { code: 'unexpected_failure' } });
  }
});

test('network errors preserve the translated timeout code and cannot imply delivery', async () => {
  for (const code of ['request_timeout', 'private_transport_detail']) {
    const client = { functions: { invoke: async () => { throw Object.assign(new Error('Private diagnostics'), { code }); } } };
    assert.deepEqual(await requestPasswordRecovery(client, 'person@example.com'), {
      error: { code: code === 'request_timeout' ? 'request_timeout' : 'unexpected_failure' },
    });
  }
});

test('the installed SDK can call recovery before sign-in while other privileged writes remain blocked', async (t) => {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, options) => {
    calls.push({ url: String(input), method: options.method, body: JSON.parse(options.body) });
    return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
  };
  t.after(() => { globalThis.fetch = previousFetch; setSessionVerified(false); });
  setSessionVerified(false);
  const client = createClient('https://recovery.example.test', 'public-anon-key', {
    global: { fetch: fetchWithDeadline }, auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  assert.deepEqual(await requestPasswordRecovery(client, 'Person@Example.com'), { error: null });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/functions/v1/contract-password-recovery');
  assert.deepEqual(calls[0].body, { email: 'person@example.com' });
  for (const [path, method] of [
    ['/functions/v1/contract-password-recovery', 'PUT'], ['/functions/v1/contract-password-recovery/other', 'POST'],
    ['/functions/v1/contract-feedback', 'POST'], ['/rest/v1/contracts', 'POST'],
  ]) {
    await assert.rejects(fetchWithDeadline(`https://recovery.example.test${path}`, { method }), { code: 'session_unverified' });
  }
  assert.equal(calls.length, 1);
});

const loginFixture = (email, invoke, valid = true) => {
  let focused = false;
  const app = harness({ seed: [email], supabase: { functions: { invoke } }, mocks: {
    '../../supabase/functions/_shared/recoveryEmail.mjs': { normalizeRecoveryEmail },
    '../hooks/useTheme': { useTheme: () => ({ darkMode: false, toggleDarkMode() {} }) },
    '../hooks/useLoginPhotos': { useLoginPhotos: () => ({ photos: [], mounted: [], index: 0 }) },
    '../i18n/languages': { LANGUAGES: [], languageFor: () => ({ flag: '', label: 'English' }) },
    '../lib/navigationPreferences.js': { withNavigationPreferences: (url) => url },
    '@fontsource-variable/archivo': {},
  } });
  const Login = app.load('src/pages/Login.jsx').default;
  const render = () => app.render(Login, {});
  const tree = render();
  nodes(tree).find((node) => node.type === 'input' && node.props.type === 'email').props.ref.current = {
    checkValidity: () => valid, focus() { focused = true; },
  };
  return { app, render, forgot: () => button(tree, 'Quên mật khẩu?').props.onClick(), focused: () => focused };
};

test('the forgot-password button rejects malformed input without requesting mail', async () => {
  let calls = 0;
  const fixture = loginFixture('not-an-email', async () => { calls++; }, false);
  await fixture.forgot();
  assert.equal(calls, 0);
  assert.equal(fixture.focused(), true);
  assert.match(textOf(fixture.render()), /authErrors.emailInvalid/);
  assert.equal(fixture.app.state[4], '');
});

test('an unregistered email displays the account error and no sent notice', async () => {
  const fixture = loginFixture('unknown@example.com', async () => ({
    error: { context: new Response(JSON.stringify({ success: false, code: 'user_not_found' }), { status: 400 }) },
  }));
  await fixture.forgot();
  assert.match(textOf(fixture.render()), /authErrors.userNotFound/);
  assert.equal(fixture.app.state[4], '');
});

test('rapid repeated clicks request mail once and show success only after the server accepts it', async () => {
  let calls = 0;
  let finish;
  const fixture = loginFixture('person@example.com', () => {
    calls++;
    return new Promise((resolve) => { finish = resolve; });
  });
  const pending = fixture.forgot();
  await fixture.forgot();
  assert.equal(calls, 1);
  assert.equal(fixture.app.state[4], '');
  finish({ data: { success: true } });
  await pending;
  assert.match(textOf(fixture.render()), /Check your inbox for a reset link/);
});
