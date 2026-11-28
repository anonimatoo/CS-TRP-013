import { useEffect, useState } from 'react';
import { Field } from '../components/UI';
import { api, brl, dateTime, explain, merchantPath, providerErrorLabel, type Environment, type Receipt } from '../services/api';

type Link = Receipt & { name: string; source: 'api' | 'dashboard'; submittedUrl: string | null; orderCorrelation: boolean; reconciliationError: string | null };
const statusLabels: Record<string, string> = {
  pending: 'Pendente', processing: 'Processando', request_failed: 'Criação recusada', communication_error: 'A conciliar',
  paid: 'Pago', captured: 'Capturado', canceled: 'Cancelado', expired: 'Expirado', declined: 'Recusado', refunded: 'Estornado'
};

export function Links({ merchant, csrf }: { merchant: string; csrf: string }) {
  const [env, setEnv] = useState<Environment>('test');
  const [links, setLinks] = useState<Link[]>([]);
  const [name, setName] = useState('');
  const [price, setPrice] = useState('');
  const [installments, setInstallments] = useState(1);
  const [id, setId] = useState<string>();
  const [source, setSource] = useState<'api' | 'dashboard'>('api');
  const [dashboardUrl, setDashboardUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const base = '/admin/links/' + env;
  useEffect(() => {
    let current = true;
    setLinks([]);
    api<Link[]>(merchantPath(base, merchant)).then(rows => { if (current) setLinks(rows); })
      .catch(failure => { if (current) setError(explain(failure)); });
    return () => { current = false; };
  }, [base, merchant, busy]);

  async function create(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const requestId = id ?? crypto.randomUUID();
    setId(requestId);
    setBusy(true);
    setError('');
    try {
      const result = await api<Link>(merchantPath(base, merchant), {
        method: 'POST', csrf, body: { id: requestId, name, price, installments, ...(source === 'dashboard' ? { dashboardUrl } : {}) }
      });
      if (source === 'dashboard') {
        setDashboardUrl('');
        setId(crypto.randomUUID());
      } else if (result.checkoutUrl || result.newPurchaseAllowed) setId(undefined);
      if (result.checkoutUrl) { setName(''); setPrice(''); setInstallments(1); }
    } catch (failure) { setError(explain(failure)); }
    finally { setBusy(false); }
  }

  async function refresh(id: string) {
    setBusy(true);
    setError('');
    try { await api(merchantPath(base + '/' + id + '/refresh', merchant), { method: 'POST', csrf, body: {} }); }
    catch (failure) { setError(explain(failure)); }
    finally { setBusy(false); }
  }

  return <section className="card-settings">
    <h3>Links de pagamento</h3>
    <p>Use apenas cartão de crédito. Os links novos aceitam um pagamento, com validade local de até 30 minutos.</p>
    <form onSubmit={create}>
      <label className="field">Origem do link
        <select value={source} disabled={busy} onChange={event => {
          const next = event.target.value as typeof source;
          setSource(next); setId(next === 'dashboard' ? crypto.randomUUID() : undefined); setError('');
        }}>
          <option value="api">Criar pela API</option>
          <option value="dashboard">Registrar link da Dashboard Pagar.me</option>
        </select>
      </label>
      {source === 'dashboard' && <>
        <p>Na Dashboard, use <code>CS TRP 013 {id}</code> como nome do link. Configure somente crédito, limite de um pagamento, mesmo valor e número de parcelas e uma expiração.</p>
        <Field label="URL oficial do link" type="url" required maxLength={2048} value={dashboardUrl} disabled={busy}
          onChange={event => setDashboardUrl(event.target.value)} />
      </>}
      <label className="field">Ambiente do link
        <select value={env} disabled={busy} onChange={event => { setEnv(event.target.value as Environment); setId(source === 'dashboard' ? crypto.randomUUID() : undefined); setError(''); }}>
          <option value="test">Sandbox</option><option value="live">Produção</option>
        </select>
      </label>
      <Field label="Descrição do pagamento" required maxLength={100} value={name} disabled={busy}
        onChange={event => { setName(event.target.value); if (source === 'api') setId(undefined); }} />
      <Field label="Valor em reais" required maxLength={30} value={price} disabled={busy}
        onChange={event => { setPrice(event.target.value); if (source === 'api') setId(undefined); }} />
      <label className="field">Parcelas
        <input type="number" min={1} max={24} required value={installments} disabled={busy}
          onChange={event => { setInstallments(event.target.valueAsNumber); if (source === 'api') setId(undefined); }} />
      </label>
      <button className="button primary" disabled={busy}>{source === 'dashboard' ? 'Registrar e verificar link' : 'Criar link de pagamento'}</button>
    </form>
    {error && <p className="notice error" role="alert">{error}</p>}
    <h4>Links recentes</h4>
    {!links.length && <p>Nenhum link neste ambiente.</p>}
    <ul>{links.map(link => <li key={link.id}>
      <strong>{link.name}</strong> · {brl(link.amount)} · {link.installments}x · {link.reconciliation === 'dashboard_unverified' ? 'Não conciliado' :
        link.source === 'dashboard' && !link.orderCorrelation ? 'Link verificado · pagamento não conciliado' : statusLabels[link.status] ?? link.status}
      {link.submittedUrl && <div className="wrap-url">{link.submittedUrl}</div>}
      {link.checkoutError && <> · {providerErrorLabel(link.checkoutError)}{link.http && ' · HTTP ' + link.http}</>}
      {link.reconciliationError && link.reconciliationError !== link.checkoutError && <> · {providerErrorLabel(link.reconciliationError)}</>}
      {link.checkoutUrl && <> · <a href={link.checkoutUrl} target="_blank" rel="noreferrer">Abrir checkout</a>
        {' · '}<button type="button" className="text-button" onClick={() => {
          navigator.clipboard.writeText(new URL(link.checkoutUrl!, location.origin).href)
            .catch(() => setError('Não foi possível copiar. Use o endereço do link Abrir checkout.'));
        }}>Copiar link</button> · Expira em {dateTime(link.checkoutExpiresAt)}</>}
      {' · '}<button type="button" className="text-button" disabled={busy} onClick={() => void refresh(link.id)}>Consultar status</button>
    </li>)}</ul>
  </section>;
}
