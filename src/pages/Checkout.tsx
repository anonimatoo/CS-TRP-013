import { useEffect, useRef, useState, type FormEvent } from 'react';
import { BadgeCheck, Check, CreditCard, Headset, Laptop, LockKeyhole, MapPin, Settings, ShieldCheck, Truck, UserRound } from 'lucide-react';
import { ApiError, api, merchantPath, storefrontMerchant, brl, explain, providerErrorLabel, statusLabel, type Product, type Receipt } from '../services/api';
import { Loader, SectionHeading } from '../components/UI';

const defaultProduct = {
  amount: null, name: 'PC Gamer', description: 'Computador gamer personalizado', image: '/images/pc-gamer.webp',
  maxInstallments: 1, hostedReady: false, environment: 'test', operation: 'auth_and_capture', enabled: false, version: 0
} satisfies Product;
const receiptKey = 'cs013.receipt' + (storefrontMerchant() ? '.' + storefrontMerchant() : '');
const orderReference = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function receiptStorage(id?: string) {
  try {
    if (id === undefined) return sessionStorage.getItem(receiptKey) ?? '';
    if (id) sessionStorage.setItem(receiptKey, id);
    else sessionStorage.removeItem(receiptKey);
  } catch {
    return '';
  }
  return '';
}

function currentReceipt() {
  const returned = new URLSearchParams(window.location.search).get('pedido');
  if (returned && orderReference.test(returned)) {
    receiptStorage(returned);
    return returned;
  }
  const stored = receiptStorage();
  return orderReference.test(stored) ? stored : '';
}

function installmentsLabel(amount: number, parts: number) {
  const base = Math.floor(amount / parts);
  const larger = amount % parts;
  if (!larger) return parts + '× de ' + brl(base);
  return (parts - larger) + '× de ' + brl(base) + ' + ' + larger + '× de ' + brl(base + 1);
}

export function Checkout({ onAdmin, product, loadError, refresh }: {
  onAdmin: () => void; product: Product | null; loadError: string; refresh: () => void;
}) {
  const shop: Product = product ?? defaultProduct;
  const [installments, setInstallments] = useState(1);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [lastId, setLastId] = useState(currentReceipt);
  const inFlight = useRef(false);
  const [missing, setMissing] = useState(false);
  const [statusError, setStatusError] = useState(false);
  const count = shop.amount ? Math.min(shop.maxInstallments, shop.amount) : 1;
  const waiting = !receipt || (!receipt.newPurchaseAllowed &&
    ['processing','communication_error','pending','review','authorized','created','request_failed'].includes(receipt.status));
  const saved = Boolean(lastId);
  const checkoutError = ['request_failed','communication_error'].includes(receipt?.status ?? '') ? receipt?.checkoutError : null;
  const checkoutTitle = receipt?.checkoutUrl ? 'Checkout criado'
    : receipt?.status === 'processing' && !receipt.providerStatus ? 'Processando pagamento'
    : checkoutError === 'provider_authentication' || checkoutError === 'provider_permission'
      ? providerErrorLabel(checkoutError)
      : ['provider_validation','gateway_configuration','gateway_encryption'].includes(checkoutError ?? '') ? 'Erro de configuração do checkout'
      : receipt?.status === 'pending' && receipt.reconciliation === 'pending' ? 'Conciliação pendente'
      : receipt?.status === 'pending' ? 'Aguardando pagamento'
      : receipt ? statusLabel(receipt.status) : missing ? 'Referência ainda não localizada' : 'Consultando pedido';

  useEffect(() => { setInstallments(1); }, [shop.version]);
  useEffect(() => {
    if (!lastId || busy || !waiting) return;
    let active = true;
    let syncing = false;
    async function sync() {
      if (syncing) return;
      syncing = true;
      try {
        const result = await api<Receipt>(merchantPath('/orders/' + lastId, storefrontMerchant()));
        if (active) {
          setReceipt(result);
          setMissing(false);
          setStatusError(false);
        }
      } catch (failure) {
        if (active) {
          setMissing(failure instanceof ApiError && failure.status === 404);
          setStatusError(true);
        }
      } finally { syncing = false; }
    }
    if (!receipt?.checkoutUrl) void sync();
    const id = window.setInterval(() => void sync(), 6500);
    return () => { active = false; window.clearInterval(id); };
  }, [lastId, busy, waiting]);

  function newPurchase() {
    receiptStorage('');
    const url = new URL(window.location.href);
    if (url.searchParams.has('pedido')) {
      url.searchParams.delete('pedido');
      window.history.replaceState(null, '', url);
    }
    setLastId('');
    setReceipt(null);
    setError('');
    setMissing(false);
    setStatusError(false);
  }

  async function pay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!shop.hostedReady || !shop.amount || shop.gatewayVersion === undefined || (saved && !missing) || inFlight.current) return;
    setError('');
    inFlight.current = true;
    setBusy(true);
    let id = '';
    try {
      id = lastId || crypto.randomUUID();
      receiptStorage(id);
      const url = new URL(window.location.href);
      url.searchParams.set('pedido', id);
      window.history.replaceState(null, '', url);
      setLastId(id);
      setMissing(false);
      setStatusError(false);
      const result = await api<Receipt>(merchantPath('/checkout/hosted', storefrontMerchant()), { method: 'POST', body: {
        id, merchantId: shop.merchantId, version: shop.version, gatewayVersion: shop.gatewayVersion,
        installments: Math.min(installments, count)
      } });
      setReceipt(result);

    } catch (failure) {
      if (id && failure instanceof ApiError && failure.safeToRetry) {
        if (!lastId) newPurchase();
        if (failure.status === 409 || failure.status === 503) refresh();
        setError(explain(failure));
      } else if (id) {
        setError('Falha de comunicação ao criar o checkout. Consulte a referência para verificar se o pedido foi criado.');
      } else setError(explain(failure));
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }

  return <>
    <header className="topbar">
      <div className="header-inner">
        <div className="brand"><Laptop size={41} aria-hidden="true" /><h1>CS TRP 013</h1></div>
        <div className="header-security"><ShieldCheck size={30} aria-hidden="true" /><div><strong>Checkout seguro</strong><span>Finalize sua compra</span></div></div>
        <div className="header-benefits"><span><Truck size={26} /> Compra online</span><span><Headset size={25} /> Suporte do lojista</span><span><BadgeCheck size={25} /> Pagamento com cartão</span></div>
      </div>
    </header>
    <main className="container">
      <div className="gateway-banner panel">
        <SectionHeading icon={Settings} title="Configurações de pagamento" subtitle="Gerenciamento do gateway Pagar.me / Stone" />
        <button className="button primary connect" type="button" onClick={onAdmin}>
          <LockKeyhole size={21} aria-hidden="true" /><span>CONECTAR CHAVE SK<small>PAGAR.ME / STONE</small></span>
        </button>
      </div>
      <div className="checkout-grid">
        <form className="checkout-form" onSubmit={pay}>
          <section className="panel form-panel">
            <SectionHeading icon={UserRound} title="Dados do comprador" subtitle="Preencha seus dados no checkout da Pagar.me." />
          </section>
          <section className="panel form-panel">
            <SectionHeading icon={MapPin} title="Endereço de cobrança" subtitle="Informe o endereço de cobrança na Pagar.me." />
          </section>
          <section className="panel form-panel payment-panel">
            <div className="payment-heading">
              <SectionHeading icon={CreditCard} title="Pagamento" />
              <div className="brands" aria-label="Bandeiras sujeitas à habilitação da conta"><span className="visa">VISA</span><span className="mastercard" aria-label="Mastercard" /><span className="elo">elo</span><span className="amex">AMEX</span><span className="hiper">Hipercard</span></div>
            </div>
            <p>Cartão de crédito</p>
            <label className="field">Parcelamento <select aria-label="Parcelamento" disabled={busy || (saved && !missing) || !shop.amount} value={Math.min(installments, count)} onChange={e => setInstallments(Number(e.target.value))}>
              {shop.amount ? Array.from({ length: count }, (_, index) => <option key={index} value={index + 1}>{index === 0 ? 'À vista · ' + brl(shop.amount!) : installmentsLabel(shop.amount!, index + 1)}</option>) : <option value={1}>Aguardando valor da venda</option>}
            </select></label>
            <div className="payment-note"><LockKeyhole size={23} /><span><strong>Processado pela Pagar.me / Stone</strong><small>Informe os dados do cartão e confirme a compra no checkout da Pagar.me.</small></span><b className="pagarme">pagar.me</b></div>
            {shop.environment === 'test' && shop.hostedReady && <p className="notice info">Ambiente de teste. Use somente os cartões de teste oficiais da Pagar.me.</p>}
            {(loadError || (product && !shop.hostedReady)) && <p className="notice" role="status">{loadError || 'O checkout está aguardando a liberação do lojista.'}</p>}
            {error && <p className="notice error" role="alert">{error}</p>}
            {saved && <div className="notice receipt" role="status">
              <strong>{busy ? 'Processando pagamento' : checkoutTitle}</strong>
              <span>Pedido {lastId}</span>
              {receipt?.status === 'declined' && <span>A transação foi recusada. Confira os dados do cartão ou consulte o emissor.{receipt.refusalCode ? ' Código: ' + receipt.refusalCode + '.' : ''}</span>}
              {receipt?.status === 'request_failed' && <span>Fale com o lojista e informe a referência do pedido.</span>}
              {receipt?.reconciliation === 'pending' && receipt.status !== 'pending' && <span>Conciliação pendente com a Pagar.me.</span>}
              {statusError && <span>{missing ? 'Você pode tentar com a mesma referência.' : 'Falha ao consultar o pedido. A consulta será repetida.'}</span>}
              {receipt?.checkoutUrl && <><span>Aguardando pagamento no checkout da Pagar.me.</span>
                <a className="button primary" href={receipt.checkoutUrl} onClick={event => {
                  if (receipt.checkoutExpiresAt && Date.parse(receipt.checkoutExpiresAt) <= Date.now()) {
                    event.preventDefault();
                    setReceipt({ ...receipt, checkoutUrl: null, reconciliation: 'pending' });
                  }
                }}>CONTINUAR NA PAGAR.ME</a></>}
              {receipt?.newPurchaseAllowed && <button type="button" className="button secondary" onClick={newPurchase}>Nova compra</button>}
            </div>}
            {(!saved || missing || busy) && <button className="button primary purchase" type="submit" disabled={busy || !shop.hostedReady}>
              {busy ? <Loader /> : <LockKeyhole size={20} />} {busy ? 'PROCESSANDO PAGAMENTO' : missing ? 'TENTAR COM A MESMA REFERÊNCIA' : 'FINALIZAR PAGAMENTO'}
            </button>}
          </section>
        </form>
        <aside className="panel order-panel" aria-label="Resumo do pedido">
          <div className="product-card">
            <img src={shop.image} alt={shop.name + ' com gabinete e iluminação RGB'} width={640} height={390} referrerPolicy="no-referrer" />
            <div className="product-info">
              <h2>{shop.name}</h2><p>{shop.description}</p>
              <div className="quantity">Quantidade <strong>1</strong></div>
              <div className="order-line"><span>Subtotal</span><b>{shop.amount === null ? '—' : brl(shop.amount)}</b></div>
              <div className="order-line total"><span>Total</span><strong>{shop.amount === null ? 'A definir' : brl(shop.amount)}</strong></div>
              {shop.amount !== null && <p className="installment-caption">{shop.maxInstallments > 1 ? 'Em até ' + count + ' parcelas no cartão de crédito' : 'À vista no cartão de crédito'}</p>}
            </div>
          </div>
          <div className="safe-card"><ShieldCheck size={33} /><span><strong>Ambiente seguro</strong><small>Confira o endereço do checkout antes de pagar.</small></span></div>
          <div className="trust-card">
            <h3><BadgeCheck size={18} /> Sobre o pagamento</h3>
            <p><Check size={16} /> Processamento via Pagar.me</p>
            <p><Check size={16} /> Acompanhe o resultado pelo pedido</p>
            <p><Check size={16} /> Opções sujeitas à habilitação do lojista</p>
          </div>
        </aside>
      </div>
    </main>
  </>;
}
