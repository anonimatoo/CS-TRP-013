import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { account, firstKey, fixture, otherKey } from './fixture.mjs';
import { localEnvironment, localPort } from '../server/local-env.mjs';

test('Diagnóstico independente, acesso parcial e conciliação restrita dos links da Dashboard', async t => {
  const app = await fixture();
  t.after(app.close);
  async function call(path, session, body) {
    const response = await fetch(app.origin + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'manual',
      headers: { ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}),
        ...(body === undefined ? {} : { Origin: app.origin, 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const json = response.headers.get('content-type')?.includes('json') ? await response.json() : null;
    assert.doesNotMatch(JSON.stringify(json), /sk_test_|private-buyer/);
    return { status: response.status, json, headers: response.headers };
  }
  async function register(name) {
    const result = await call('/merchant/register', null, { email: name + '@fixture.example', name, password: 'senha-fixture-individual' });
    const session = { cookie: result.headers.get('set-cookie').split(';')[0], csrf: result.json.csrf };
    const { json: [store] } = await call('/admin/merchants', session);
    return { ...session, store: store.id };
  }

  const a = await register('LojaA');
  const b = await register('LojaB');
  assert.equal((await call('/admin/gateway/test/add', b, { secret: otherKey })).status, 200);
  app.remote.networkDiagnostic = route => ({
    '/orders': Response.json({ message: 'Invalid API key' }, { status: 401 }),
    '/charges': Response.json({}, { status: 401 }),
    '/paymentlinks': Response.json({}, { status: 403 })
  })[route];
  const added = await call('/admin/gateway/test/add', a, { secret: firstKey });
  assert.equal(added.status, 200);
  assert.equal(added.json.account, account);
  assert.equal(added.json.authenticated, true);
  assert.equal(added.json.checkoutReadable, false);
  assert.equal(added.json.publicKey, null);
  assert.equal(added.json.runtime.livePaymentsAllowed, false);
  assert.equal(added.json.runtime.origin, app.origin);
  assert.deepEqual(added.json.endpointChecks, {
    orders: { http: 401, category: 'provider_authentication' }, charges: { http: 401, category: 'provider_authentication' },
    hooks: { http: 200, category: null }, links: { http: 403, category: 'provider_permission' }
  });
  assert.match((await call('/admin/gateway/test/test', a, {})).json.message, /Acesso parcial/);
  assert.equal((await call('/admin/gateway/test/activate', a, { confirmed: true })).json.category, 'provider_permission');

  const path = '/admin/links/test';
  const contents = { id: randomUUID(), name: 'Compra', price: '90,00', installments: 2,
    dashboardUrl: 'https://payment-link.pagar.me/pl_AuditDashboard' };
  assert.equal((await call(path, a, { ...contents, dashboardUrl: 'https://payment-link.pagar.me.example/pl_AuditDashboard' })).status, 422);
  assert.equal((await call(path, a, { ...contents, dashboardUrl: contents.dashboardUrl + '?url=https://example.org' })).status, 422);
  const detail = input => ({
    id: 'pl_AuditDashboard', name: 'CS TRP 013 ' + input.id, url: contents.dashboardUrl, type: 'order',
    status: 'active', max_sessions: 0, max_paid_sessions: 1, total_paid_sessions: 0, total_sessions: 0,
    expires_in: 20, created_at: new Date().toISOString(), customer: { name: 'private-buyer' },
    cart_settings: { total_cost: 9000 },
    payment_settings: { accepted_payment_methods: ['credit_card'], credit_card_settings: { installments: [{ number: 2, total: 9000 }] } }
  });
  const publicUrl = '/pay/' + a.store + '/' + contents.id;
  app.remote.checkoutDetails = () => Response.json({}, { status: 403 });
  const pending = await call(path, a, contents);
  assert.equal(pending.json.reconciliation, 'dashboard_unverified');
  assert.equal(pending.json.checkoutError, 'provider_permission');
  assert.equal(pending.json.checkoutUrl, null);
  assert.equal((await call(publicUrl)).status, 404);
  assert.equal((await call(path + '?lojista=' + a.store, b)).status, 403);
  assert.equal((await call(path + '/' + contents.id + '/refresh', b, {})).status, 404);
  assert.equal((await call(path, b, contents)).status, 409);

  app.remote.checkoutDetails = () => Response.json({ ...detail(contents), cart_settings: { total_cost: 9100 } });
  const mismatch = await call(path + '/' + contents.id + '/refresh', a, {});
  assert.equal(mismatch.json.checkoutError, 'checkout_amount_mismatch');
  const otherMethod = detail(contents);
  otherMethod.payment_settings.accepted_payment_methods.push('pix');
  app.remote.checkoutDetails = () => Response.json(otherMethod);
  assert.equal((await call(path + '/' + contents.id + '/refresh', a, {})).json.checkoutError, 'dashboard_link_mismatch');

  app.remote.checkoutDetails = () => Response.json(detail(contents));
  const verified = await call(path + '/' + contents.id + '/refresh', a, {});
  assert.equal(verified.json.reconciliation, 'dashboard_verified');
  assert.equal(verified.json.orderCorrelation, false);
  assert.equal(verified.json.status, 'pending');
  assert.equal((await call(publicUrl)).headers.get('location'), contents.dashboardUrl);
  assert.equal((await call('/pay/' + b.store + '/' + contents.id)).status, 404);

  // Moving another order to the same remote link is rejected even when the mock reports a matching name.
  const duplicate = { ...contents, id: randomUUID() };
  app.remote.checkoutDetails = () => Response.json(detail(duplicate));
  assert.equal((await call(path, a, duplicate)).json.checkoutError, 'dashboard_link_already_used');

  // A paid-session counter proves use of the link, not settlement of an identified charge.
  app.remote.checkoutDetails = () => Response.json({ ...detail(contents), total_paid_sessions: 1, total_sessions: 1 });
  assert.equal((await call(path + '/' + contents.id + '/refresh', a, {})).json.status, 'pending');
  assert.equal((await call(publicUrl)).status, 404);

  // Link order_code plus the authenticated order code establishes correlation. Paid still needs a confirmed charge.
  app.remote.networkDiagnostic = null;
  app.remote.checkoutDetails = () => Response.json({ ...detail(contents), order_code: contents.id });
  const remote = { id: 'or_AuditDashboard', code: contents.id, amount: 9000, status: 'paid', charges: [], updated_at: new Date().toISOString() };
  app.remote.orders.set(remote.id, remote);
  assert.equal((await call(path + '/' + contents.id + '/refresh', a, {})).json.status, 'pending');
  remote.charges = [{
    id: 'ch_AuditDashboard', status: 'paid', amount: 9000, paid_amount: 9000, payment_method: 'credit_card',
    updated_at: new Date().toISOString(), last_transaction: { id: 'tran_AuditDashboard', status: 'captured', success: true }
  }];
  assert.equal((await call(path + '/' + contents.id + '/refresh', a, {})).json.status, 'paid');
  app.remote.networkDiagnostic = route => route === '/orders' ? Response.json({}, { status: 429 }) :
    route === '/paymentlinks' ? Response.json({}, { status: 503 }) : null;
  const degraded = await call('/admin/gateway/test/test', a, {});
  assert.deepEqual(degraded.json.endpointChecks.orders, { http: 429, category: 'provider_rate_limit' });
  assert.deepEqual(degraded.json.endpointChecks.links, { http: 503, category: 'provider_unavailable' });
  assert.equal(degraded.json.authenticated, true);
  assert.equal(app.remote.linkPosts, 0);
  assert.ok(app.remote.calls.some(call => call.route === '/paymentlinks/pl_AuditDashboard' && call.key === firstKey));
});

test('Configuração local prioriza o arquivo, sem expor segredos, e rejeita porta inválida', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cs013-env-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = pathToFileURL(join(dir, '.env.local'));
  await writeFile(file, '\uFEFFALLOW_LIVE_PAYMENTS=true\nPORT=3501\n');
  const env = localEnvironment(file, { ALLOW_LIVE_PAYMENTS: 'false', PORT: '3001' });
  assert.equal(env.ALLOW_LIVE_PAYMENTS, 'true');
  assert.equal(localPort(env.PORT, 3001), 3501);
  assert.throws(() => localPort('0', 3001), /Porta inválida/);
});
