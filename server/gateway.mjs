import { createHmac } from 'node:crypto';
import { defaultMerchant } from './merchants.mjs';
import { cardAvailability, debitApproval, publicKeyPattern, stoneToken } from './cards.mjs';
import { z } from 'zod';
import { pagarmeKeyEnvironment } from '../shared/validation.mjs';
import { audit, one } from './db.mjs';
import { HttpError, decrypt, encrypt } from './security.mjs';
import { hostedCheckoutName, inspectProviderAccess, readProviderAccess, ProviderError } from './pagarme.mjs';

export const environment = z.enum(['test','live']);
const accountId = z.string().trim().regex(/^acc_[A-Za-z0-9]{4,100}$/);
const keySchema = z.object({
  secret: z.string().trim().refine(value => pagarmeKeyEnvironment(value) !== null),
  publicKey: z.string().trim().regex(publicKeyPattern).optional()
}).strict();

const context = (env, account, merchant) => (merchant ? merchant + ':' : '') + env + ':' + account;
const fingerprint = (config, secret) => createHmac('sha256', config.encryptionKey)
  .update('pagarme-sk:' + secret).digest('hex');
export const gatewayRow = (db, merchant, env, lock = false) =>
  one(db, 'SELECT * FROM cs_trp_013_v2.gateway WHERE merchant_id=$1 AND environment=$2' + (lock ? ' FOR UPDATE' : ''), [merchant, env]);
export function gatewaySecret(config, row) {
  try {
    return decrypt(config.encryptionKey, row.secret, context(row.environment, row.account, row.secret_scoped ? row.merchant_id : undefined));
  } catch {
    throw new HttpError(503, 'Falha ao descriptografar a credencial cadastrada.', { category: 'gateway_encryption' });
  }
}

export const hostedAvailable = (row, config) => Boolean(row.secret && row.account && row.enabled && row.last_ok &&
  row.endpoint_checks?.links?.category === null && (row.environment !== 'live' || config.allowLive));

function readableSecret(config, row) {
  if (!row?.secret) return null;
  try { return gatewaySecret(config, row); }
  catch { return null; }
}

async function credentialTransaction(db, work) {
  try {
    return await db.tx(work);
  } catch (error) {
    if (error.code === '23505' && ['gateway_account_env_unique','gateway_secret_fingerprint_unique','gateway_pk_unique'].includes(error.constraint)) {
      throw new HttpError(409, 'Esta conta ou credencial já está vinculada a outro lojista.');
    }
    throw error;
  }
}

export async function bindGatewayAccount(db, config, before, account) {
  if (before.account === account) return;
  await credentialTransaction(db, async client => {
    const row = await gatewayRow(client, before.merchant_id, before.environment, true);
    if (row?.account === account) return;
    if (!row?.secret || row.account || row.version !== before.version) {
      throw new HttpError(409, 'A credencial mudou durante a validação do evento.');
    }
    const secret = gatewaySecret(config, row);
    await client.query(`UPDATE cs_trp_013_v2.gateway SET account=$3,secret=$4,secret_scoped=true,
      secret_fingerprint=$5,version=version+1,updated_at=now() WHERE merchant_id=$1 AND environment=$2`,
    [row.merchant_id, row.environment, account, encrypt(config.encryptionKey, secret, context(row.environment, account, row.merchant_id)),
      fingerprint(config, secret)]);
    await audit(client, 'gateway.account_verified', { environment: row.environment, account }, row.merchant_id);
  });
}

export function makeGateway(db, config, pagarme, stoneFetch, merchant) {
  function activationBlock(environment) {
    if (environment !== 'live' || config.allowLive) return null;
    return config.production
      ? 'Pagamentos de produção estão bloqueados. Defina ALLOW_LIVE_PAYMENTS=true nas variáveis da implantação e publique uma nova versão.'
      : 'Pagamentos de produção estão bloqueados. Defina ALLOW_LIVE_PAYMENTS=true no .env.local e reinicie a aplicação.';
  }

  const meta = row => ({
    merchantId: merchant, account: row.account, environment: row.environment, hasKey: Boolean(row.secret), enabled: row.enabled, connected: row.last_ok,
    testedAt: row.tested_at, updatedAt: row.updated_at, http: row.last_http, message: row.last_message,
    authenticated: row.last_authenticated ?? null,
    checkoutReadable: row.checkout_readable ?? null,
    readError: row.last_error ?? null,
    linksReadable: row.endpoint_checks?.links?.category === null ? true :
      [401,403].includes(row.endpoint_checks?.links?.http) ? false : null,
    endpointChecks: row.endpoint_checks ?? {},
    runtime: { production: config.production, livePaymentsAllowed: config.allowLive, origin: config.origin, apiPort: config.apiPort ?? null },
    commercialAuthorization: 'unverified',
    debitApprovalConfigured: Boolean(debitApproval(config, row)),
    linkCreation: row.link_creation ?? null,
    checkoutCreationVerifiedAt: row.checkout_creation_verified_at ?? null,
    checkoutAttemptedAt: row.checkout_attempted_at ?? null,
    checkoutHttp: row.checkout_http ?? null,
    checkoutError: row.checkout_error ?? null,
    activationBlock: activationBlock(row.environment),
    publicKey: row.public_key, creditEnabled: row.credit_enabled, debitEnabled: row.debit_enabled,
    debitAuthorizationReference: row.debit_authorization_reference,
    creditRequires3ds: row.credit_requires_3ds, debitRequires3ds: row.debit_requires_3ds,
    available: { ...cardAvailability(row, config), debit_card: false }
  });

  async function probe(key, account, anchor, verifyOwnership = false) {
    const { checks, hooks } = await inspectProviderAccess(pagarme, key);
    const { orders, links } = checks;
    const success = Object.values(checks).filter(check => check.category === null);
    const failures = Object.values(checks).filter(check => check.category !== null);
    const authenticated = success.length ? true : failures.every(check => check.http === 401) ? false : null;
    const checkoutReadable = orders.category === null ? true : [401,403].includes(orders.http) ? false : null;
    const checked = { authenticated, checkoutReadable, checks };
    try {
      if (!success.length) {
        const specific = failures.find(check => check.category === 'provider_ip_allowlist') ??
          (failures.every(check => check.category === failures[0].category) ? failures[0] : null);
        throw new ProviderError(specific?.http ?? null, specific?.category ?? 'provider_mixed_failures');
      }
      const observed = new Set(hooks.map(event => accountId.safeParse(event?.account?.id).data).filter(Boolean));
      if (observed.size > 1) throw new ProviderError(checks.hooks.http, 'gateway_account_mismatch');
      const [observedAccount] = observed;
      if (observedAccount && account && observedAccount !== account) {
        throw new ProviderError(checks.hooks.http, 'gateway_account_mismatch');
      }
      const alreadyProven = Boolean(observedAccount && observedAccount === account);
      const restricted = check => [401,403].includes(check.http);
      if (anchor?.provider_order && !(alreadyProven && restricted(orders))) {
        const result = await pagarme(key, '/orders/' + anchor.provider_order);
        if (result.data?.id !== anchor.provider_order || result.data?.code !== anchor.id) {
          throw new ProviderError(result.http, 'gateway_account_mismatch');
        }
      } else if (anchor?.checkout_provider_id && !(alreadyProven && restricted(links))) {
        const result = await pagarme(key, '/paymentlinks/' + anchor.checkout_provider_id);
        if (result.data?.id !== anchor.checkout_provider_id || result.data?.name !== hostedCheckoutName(anchor.id)) {
          throw new ProviderError(result.http, 'gateway_account_mismatch');
        }
      } else if (anchor && (!observedAccount || observedAccount !== account)) {
        const pending = await pagarme(key, '/orders?size=2&code=' + anchor.id);
        if (!Array.isArray(pending.data?.data) || !pending.data.data.some(order => order?.code === anchor.id && order.amount === anchor.amount)) {
          throw new ProviderError(pending.http, 'gateway_account_unverified');
        }
      }
      if (verifyOwnership && account && !observedAccount && !anchor) {
        throw new ProviderError(orders.http, 'gateway_account_unverified');
      }
      return { ...checked, connected: true, account: observedAccount ?? account, http: success[0].http, category: null,
        message: failures.length ? 'Acesso parcial na Pagar.me. Consulte o resultado de cada endpoint.'
          : 'Pagar.me respondeu às consultas autenticadas de leitura.' };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      const messages = {
        provider_ip_allowlist: 'A Pagar.me informou bloqueio do IP de saída da aplicação.',
        provider_mixed_failures: 'Nenhuma leitura confirmada. Consulte o resultado de cada endpoint.',
        provider_rate_limit: 'A Pagar.me limitou as consultas. Aguarde antes de testar novamente.',
        provider_unavailable: 'A Pagar.me está temporariamente indisponível.',
        provider_timeout: 'As consultas à Pagar.me excederam o tempo limite.',
        provider_authentication: 'A Pagar.me recusou a autenticação da Secret Key.',
        provider_invalid_key: 'A Pagar.me informou que a credencial é inválida.',
        provider_revoked_key: 'A Pagar.me informou que a credencial foi revogada.',
        provider_wrong_environment: 'A Pagar.me informou que a credencial pertence a outro ambiente.',
        provider_permission: 'A Secret Key não tem permissão para uma das consultas da Pagar.me.',
        gateway_account_mismatch: 'A conta ou a referência consultada diverge do histórico local.',
        gateway_account_unverified: 'A nova credencial ainda não comprova vínculo com o pedido em aberto.'
      };
      return { ...checked, connected: false, http: error.http, category: error.category,
        message: messages[error.category] ?? 'Não foi possível confirmar as consultas de leitura da Pagar.me.' };
    }
  }

  async function checkVersion(client, before) {
    const row = await gatewayRow(client, merchant, before.environment, true);
    if (row.version !== before.version) throw new HttpError(409, 'A configuração mudou. Reabra a central e tente novamente.');
    return row;
  }

  async function save(env, action, form) {
    const input = keySchema.safeParse(form);
    if (!input.success) throw new HttpError(422, 'Informe uma Secret Key (SK) válida.');
    const before = await gatewayRow(db, merchant, env);
    if (Boolean(before.secret) !== (action === 'replace')) {
      throw new HttpError(409, before.secret ? 'Use Substituir chave SK.' : 'Use Adicionar chave.');
    }
    const { secret, publicKey } = input.data;
    if (publicKey && publicKey.startsWith('pk_test_') !== (env === 'test')) {
      throw new HttpError(422, 'Use a chave pública do mesmo ambiente e da mesma conta da SK.');
    }
    const secretEnvironment = pagarmeKeyEnvironment(secret);
    if (secretEnvironment !== env) {
      const label = secretEnvironment === 'test' ? 'Sandbox' : 'Produção';
      throw new HttpError(422, 'A Secret Key (SK) é de ' + label + '. Selecione esse ambiente para cadastrá-la.', { category: 'gateway_wrong_environment' });
    }
    const recent = await one(db, `SELECT id FROM cs_trp_013_v2.orders
      WHERE environment=$1 AND merchant_id=$2 AND status NOT IN ('request_failed','authentication_incomplete') AND (dashboard_link_url IS NULL OR checkout_provider_id IS NOT NULL)
      ORDER BY created_at DESC,id DESC LIMIT 1`, [env, merchant]);
    const history = await one(db, `SELECT account, provider_order, checkout_provider_id, id, amount FROM cs_trp_013_v2.orders
      WHERE environment=$1 AND merchant_id=$2 AND status NOT IN ('request_failed','authentication_incomplete') AND (dashboard_link_url IS NULL OR checkout_provider_id IS NOT NULL)
      ORDER BY (provider_order IS NOT NULL OR checkout_provider_id IS NOT NULL) DESC, created_at DESC LIMIT 1`, [env, merchant]);
    const previousSecret = readableSecret(config, before);
    const sameKey = secret === previousSecret;
    let knownAccount = before.account ?? history?.account;
    if (!knownAccount && !history && before.secret && !sameKey) {
      const oldAccount = previousSecret ? await probe(previousSecret, null) : null;
      knownAccount = oldAccount?.connected ? oldAccount.account : null;
      if (!knownAccount) throw new HttpError(409, 'Comprove a titularidade da chave atual antes de substituí-la.');
    }
    const checked = await probe(secret, knownAccount, history, !sameKey);
    if (!checked.connected) throw new HttpError(422, checked.message, { http: checked.http, category: checked.category, endpointChecks: checked.checks });
    const account = checked.account ?? null;
    const sealed = encrypt(config.encryptionKey, secret, context(env, account, merchant));
    return credentialTransaction(db, async client => {
      await one(client, 'SELECT id FROM cs_trp_013_v2.merchants WHERE id=$1 FOR UPDATE', [defaultMerchant]);
      await checkVersion(client, before);
      const legacy = await one(client, `SELECT * FROM cs_trp_013_v2.gateway
        WHERE environment=$1 AND merchant_id=$2 AND secret IS NOT NULL AND secret_fingerprint IS NULL`, [env, defaultMerchant]);
      if (legacy && merchant !== defaultMerchant && readableSecret(config, legacy) === secret) {
        throw new HttpError(409, 'Esta credencial já está vinculada a outro lojista.');
      }
      const currentHistory = await one(client, `SELECT id, account FROM cs_trp_013_v2.orders
        WHERE environment=$1 AND merchant_id=$2 AND status NOT IN ('request_failed','authentication_incomplete') AND (dashboard_link_url IS NULL OR checkout_provider_id IS NOT NULL) ORDER BY created_at DESC,id DESC LIMIT 1`, [env, merchant]);
      if (recent?.id !== currentHistory?.id || (currentHistory?.account && currentHistory.account !== account)) {
        throw new HttpError(409, 'Um pedido foi registrado durante a validação. Tente novamente.');
      }
      const verifiedSameAccount = account !== null && account === before.account;
      const checkoutPublicKey = publicKey ?? (verifiedSameAccount ? before.public_key : null);
      const row = await one(client, `UPDATE cs_trp_013_v2.gateway SET
        account=$2,secret=$3,secret_scoped=true,secret_fingerprint=$10,public_key=$8,endpoint_checks=$11::jsonb,enabled=(enabled AND ($12 OR ($8::text IS NOT NULL AND $7 IS TRUE))),debit_enabled=false,debit_authorization_reference=NULL,
        credit_requires_3ds=true,debit_requires_3ds=true,last_ok=true,last_http=$4,last_message=$5,
        last_authenticated=$6,checkout_readable=$7,last_error=NULL,
        checkout_creation_verified_at=NULL,checkout_attempted_at=NULL,checkout_http=NULL,checkout_error=NULL,link_creation=NULL,
        tested_at=now(),updated_at=now(),version=version+1 WHERE environment=$1 AND merchant_id=$9 RETURNING *`,
      [env, account, sealed, checked.http, checked.message, checked.authenticated, checked.checkoutReadable, checkoutPublicKey,
        merchant, fingerprint(config, secret), JSON.stringify(checked.checks), Boolean(account && checked.checks.links.category === null)]);
      await audit(client, 'gateway.' + action, { environment: env, account }, merchant);
      return meta(row);
    });
  }

  async function test(env) {
    const before = await gatewayRow(db, merchant, env);
    if (!before.secret) throw new HttpError(409, 'Cadastre a chave antes de testar a conexão.');
    const checked = await probe(gatewaySecret(config, before), before.account);
    let threeDS = null;
    if (checked.connected && before.public_key) {
      try {
        await stoneToken(gatewaySecret(config, before), env, stoneFetch);
        threeDS = true;
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        threeDS = false;
      }
    }
    return credentialTransaction(db, async client => {
      await checkVersion(client, before);
      const account = checked.connected ? checked.account ?? before.account : before.account;
      const secret = gatewaySecret(config, before);
      const sealed = before.secret_scoped && before.account === account ? before.secret :
        encrypt(config.encryptionKey, secret, context(env, account, merchant));
      const row = await one(client, `UPDATE cs_trp_013_v2.gateway SET
        account=$9,secret=$10,secret_scoped=true,secret_fingerprint=$11,endpoint_checks=$12::jsonb,last_ok=$2,last_http=$3,last_message=$4,last_error=$5,last_authenticated=$6,checkout_readable=$7,
        tested_at=now(),version=version+1
        WHERE environment=$1 AND merchant_id=$8 RETURNING *`,
      [env, checked.connected, checked.http, checked.message, checked.category, checked.authenticated, checked.checkoutReadable,
        merchant, account, sealed, fingerprint(config, secret), JSON.stringify(checked.checks)]);
      await audit(client, 'gateway.test', { environment: env, connected: checked.connected, http: checked.http }, merchant);
      return { ...meta(row), threeDS };
    });
  }

  async function change(env, action, form) {
    const before = await gatewayRow(db, merchant, env);
    if (!before.secret) throw new HttpError(409, 'Nenhuma chave cadastrada.');
    let endpointChecks = before.endpoint_checks;
    if (action === 'activate') {
      const block = activationBlock(env);
      if (block) throw new HttpError(409, block);
      if (form?.confirmed !== true) throw new HttpError(422, 'Confirme a ativação das cobranças na Pagar.me.');
      if (!before.last_ok) throw new HttpError(409, 'Execute um teste de conexão bem-sucedido.');
      const direct = before.public_key && before.checkout_readable === true;
      if (!before.account && !direct) throw new HttpError(409, 'Confirme a titularidade da conta e a leitura de links na Pagar.me.');
      const route = before.account && (!direct || before.endpoint_checks?.links?.category === null) ? 'links' : 'orders';
      const { http } = await readProviderAccess(pagarme, gatewaySecret(config, before), route);
      endpointChecks = { ...endpointChecks, [route]: { http, category: null } };
    }
    if (action === 'disconnect' && form?.confirmed !== true) throw new HttpError(422, 'Confirme a desconexão da chave.');
    return db.tx(async client => {
      await checkVersion(client, before);
      const row = action === 'disconnect'
        ? await one(client, `UPDATE cs_trp_013_v2.gateway SET
            secret=NULL,secret_fingerprint=NULL,public_key=NULL,debit_enabled=false,debit_authorization_reference=NULL,
            credit_requires_3ds=true,debit_requires_3ds=true,last_ok=NULL,last_http=NULL,last_message=NULL,tested_at=NULL,
            last_error=NULL,last_authenticated=NULL,checkout_readable=NULL,endpoint_checks=NULL,
            checkout_creation_verified_at=NULL,checkout_attempted_at=NULL,checkout_http=NULL,checkout_error=NULL,link_creation=NULL,
            enabled=false,updated_at=now(),version=version+1 WHERE environment=$1 AND merchant_id=$2 RETURNING *`, [env, merchant])
        : await one(client, `UPDATE cs_trp_013_v2.gateway SET
            enabled=$2,endpoint_checks=$4::jsonb,updated_at=now(),version=version+1 WHERE environment=$1 AND merchant_id=$3 RETURNING *`, [env, action === 'activate', merchant, JSON.stringify(endpointChecks)]);
      await audit(client, 'gateway.' + action, { environment: env, account: before.account }, merchant);
      return meta(row);
    });
  }

  async function configure(env, form) {
    const parsed = z.object({
      publicKey: z.string().trim().regex(publicKeyPattern),
      creditEnabled: z.boolean(), debitEnabled: z.boolean(),
      debitAuthorizationReference: z.string().trim().max(120),
      creditRequires3ds: z.boolean(), debitRequires3ds: z.boolean()
    }).strict().safeParse(form);
    if (!parsed.success) throw new HttpError(422, 'Revise as configurações de cartão.');
    const input = parsed.data;
    const before = await gatewayRow(db, merchant, env);
    if (!before.secret || !before.last_ok) throw new HttpError(409, 'Conecte e teste a chave SK.');
    if (input.publicKey.startsWith('pk_test_') !== (env === 'test')) throw new HttpError(422, 'A chave pública pertence a outro ambiente.');
    if (input.debitEnabled) throw new HttpError(422, 'Novos pagamentos aceitam somente cartão de crédito.');
    const newCredit3ds = input.creditEnabled && input.creditRequires3ds && (!before.credit_enabled || !before.credit_requires_3ds);
    if (newCredit3ds || (input.publicKey !== before.public_key && input.creditEnabled && input.creditRequires3ds)) {
      await stoneToken(gatewaySecret(config, before), env, stoneFetch);
    }
    return credentialTransaction(db, async client => {
      await checkVersion(client, before);
      const row = await one(client, `UPDATE cs_trp_013_v2.gateway SET public_key=$2,credit_enabled=$3,
        debit_enabled=$4,debit_authorization_reference=$5,credit_requires_3ds=$6,debit_requires_3ds=$7,
        version=version+1,updated_at=now() WHERE environment=$1 AND merchant_id=$8 RETURNING *`,
      [env, input.publicKey, input.creditEnabled, input.debitEnabled, input.debitAuthorizationReference || null,
        input.creditRequires3ds, input.debitRequires3ds, merchant]);
      await audit(client, 'gateway.cards', { environment: env, creditEnabled: input.creditEnabled, debitEnabled: input.debitEnabled }, merchant);
      return meta(row);
    });
  }

  return { configure, get: async env => meta(await gatewayRow(db, merchant, env)), save, test, change };
}
