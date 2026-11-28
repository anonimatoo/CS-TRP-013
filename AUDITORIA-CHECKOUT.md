# Auditoria e correção do checkout Pagar.me V5

## Versões e escopo

A auditoria começou na branch `codex/cs-trp-013-checkout`, commit `6361ca1`, com a árvore de trabalho limpa. A branch já continha cadastro e autenticação independentes de lojistas, sessões vinculadas ao lojista, escopo SQL por lojista e credenciais AES-256-GCM vinculadas a lojista, ambiente e conta. O domínio público ainda servia `index-BHOyLo2a.js`, que corresponde à versão restaurada de lojista único `75f96b8`. O código corrigido e a aplicação publicada são versões distintas. O deploy automático desta branch está desativado.

A revisão percorreu as rotas de autenticação, pagamentos, webhooks, relatórios, SMTP e Telegram, as migrações, a configuração Vercel e o painel React. Sessões de lojista conservam acesso somente ao próprio escopo. A sessão de operação da plataforma conserva as funções administrativas globais. O IP do visitante entra na limitação de frequência e não determina acesso ao lojista. O backend guarda apenas os dados financeiros necessários à conciliação. No checkout hospedado, a Pagar.me recebe os dados do cartão. A API de pedidos tokenizados recebe apenas o token transitório de integrações existentes. Novas vendas da aplicação aceitam somente crédito. Pedidos antigos de débito, conciliação e diagnóstico histórico foram preservados.

## Revisão da correção de produção

A revisão partiu de `048c47f`. O domínio de produção ainda servia `index-BHOyLo2a.js`. A consulta pública a `/api/checkout` retornou 200 com `ready: false`, e `/api/admin/session` sem cookie retornou 401 com a mensagem de login. Um POST vazio sem origem válida a `/api/merchant/register` retornou 404 em produção. Na branch atual, essa rota existe e responderia 403 à mesma solicitação. Essas observações comprovam a divergência e identificam o 401 de sessão. A causa do 401 financeiro e dos 500/503 relatados depende dos logs privados da Vercel e das respostas autenticadas da conta Pagar.me.

O checkout público da branch ainda exigia PK e abria campos de cartão apesar de o backend já suportar links hospedados. A página mantém o resumo, o parcelamento e a entrada da central. Agora o backend fixa as condições da venda, usa a referência PostgreSQL como chave idempotente e devolve o link oficial. O comprador preenche dados pessoais, endereço e cartão na Pagar.me. O checkout preserva o modo de captura do produto e retorna à referência original. [Criar link de pagamento](https://docs.pagar.me/reference/criar-link)

A migração aditiva `011_link_creation_diagnostics.sql` separa a última criação de link das tentativas do checkout direto. A troca de senha usa a tabela existente de contas e encerra as demais sessões do mesmo lojista. Credenciais, sessões, preços, pedidos e histórico permanecem no PostgreSQL. Para homologação, use as migrações em uma base isolada e mantenha a mesma chave de criptografia da base usada. Confirme a origem HTTPS, a conexão PostgreSQL e o estado de `ALLOW_LIVE_PAYMENTS` no ambiente Vercel selecionado. A homologação deve usar credenciais de Sandbox.

## Diagnóstico de acesso

| Rota | Resposta relatada | Interpretação |
| --- | --- | --- |
| `GET /orders` | 401 | A Pagar.me recusou a autenticação nessa rota. |
| `GET /charges` | 401 | A Pagar.me recusou a autenticação nessa rota. |
| `GET /hooks` | 200 | A leitura de webhooks respondeu. A conta só é identificada se a resposta apresentar evidência válida. |
| `GET /paymentlinks` | 403 | A Pagar.me negou acesso à rota. O 403 genérico não identifica a razão comercial ou uma allowlist. |

O painel registra HTTP e categoria para cada endpoint, mesmo quando os resultados divergem. Também diferencia 429, 503, timeout e bloqueio de IP informado explicitamente pelo provedor. A leitura de webhooks pode permitir cadastrar ou testar uma SK com acesso parcial. A ativação, a criação e a conciliação continuam sujeitas às suas respectivas rotas e aos limites do provedor. A recuperação de um 403 real exige habilitação pela Pagar.me. Uma consulta bem-sucedida não confirma habilitação comercial nem autorização de criação. [Autenticação V5](https://docs.pagar.me/reference/autentica%C3%A7%C3%A3o-2) · [IP Allowlist](https://docs.pagar.me/docs/ip-allowlist)

## Modalidades hospedadas

**Criação automática.** Em Links de pagamento, use **Criar pela API**. O backend cria um link de cartão de crédito com a SK do lojista, referência idempotente e limites de sessão. O checkout hospedado dispensa PK. O backend valida a origem oficial, a referência e o total. Em falhas ambíguas, consulta o link e o pedido existentes antes de expor novamente o checkout. [Criar link](https://docs.pagar.me/reference/criar-link) · [Listar links](https://docs.pagar.me/reference/obter-links) · [Objeto Link de Pagamento](https://docs.pagar.me/reference/checkout-link)

**Link criado na Dashboard.** Em Links de pagamento, escolha **Registrar link da Dashboard Pagar.me** e copie a referência exibida. Na própria Dashboard Pagar.me, use a referência como nome do link, selecione apenas crédito, configure o valor e o parcelamento do pedido, limite a um pagamento e defina a expiração. Cole o URL oficial no painel do CS-TRP-013. O backend extrai o ID `pl_` e consulta o detalhe com a SK do lojista. Só publica um redirecionamento após confirmar conta vinculada, ID, URL, nome, valor, parcelas, forma de pagamento, limite e validade. A associação do ID do provedor é exclusiva. [Criar link pela Dashboard](https://docs.pagar.me/docs/criando-um-link-de-pagamento) · [Obter detalhe do link](https://docs.pagar.me/reference/obter-link)

Um registro sem permissão de verificação fica **Não conciliado** e não gera redirecionamento na plataforma. Quando a configuração do link puder ser verificada mas a API omitir o `order_code`, o link pode ser compartilhado e o pagamento continua não conciliado. Para marcar como pago, a aplicação exige referência de pedido correlacionada, consulta autenticada, cobrança e transação identificadas e captura integral do valor. Um contador de sessões pagas ou um status de pedido sem cobrança confirmada é insuficiente. O histórico anterior permanece no banco. Na apresentação e nos totais, os registros antigos sem confirmação financeira ficam pendentes até a conciliação. [Consultar cobrança](https://docs.pagar.me/reference/obter-cobran%C3%A7a)

## Instalação e publicação

Em desenvolvimento, a API, o Vite e a migração leem o mesmo `.env.local`, que prevalece sobre variáveis herdadas nesses comandos. A porta do Vite acompanha `APP_ORIGIN` e o proxy acompanha `PORT`. O Vite para se a porta estiver ocupada. O painel mostra a origem, a porta efetiva da API local e o estado efetivo de `ALLOW_LIVE_PAYMENTS`. No Windows, mantenha `APP_ORIGIN=http://localhost:5173` e `PORT=3001` se usar as portas padrão. Reinicie ambos os processos após editar o arquivo. Na Vercel, configure as variáveis no ambiente de implantação e preserve a chave original de criptografia.

Antes de aplicar migrações ao ambiente de destino, valide em uma cópia do Neon. A migração 010 acrescenta campos e restrições sem excluir ou reescrever pedidos existentes. A instalação restaurada precisa aplicar também as migrações pendentes anteriores que adicionam multi-lojista. O deploy automático permanece desativado. Em ambiente aprovado, aplique as migrações primeiro e publique o commit aprovado depois. Homologue o acesso oficial da SK no ambiente correto antes de permitir vendas reais.

## Arquivos alterados

| Área | Arquivos |
| --- | --- |
| Migração | `database/migrations/010_checkout_provider_access.sql` |
| API e diagnóstico | `server/app.mjs`, `server/connectivity.mjs`, `server/gateway.mjs`, `server/pagarme.mjs` |
| Conciliação e relatórios | `server/payments.mjs`, `server/reports.mjs`, `server/notifications.mjs` |
| Inicialização e ambiente | `server/index.mjs`, `server/local-env.mjs`, `server/security.mjs`, `scripts/db.mjs`, `package.json`, `vite.config.ts` |
| Painel e checkout | `src/pages/Gateway.tsx`, `src/pages/Links.tsx`, `src/pages/Checkout.tsx`, `src/services/api.ts` |
| Testes | `tests/checkout-audit.test.mjs`, `tests/checkout.test.mjs`, `tests/browser.mjs` |
| Auditoria e entrada da documentação | `AUDITORIA-CHECKOUT.md`, `README.md` |

## Resultados verificados em 28/11/2026

| Verificação | Resultado observado |
| --- | --- |
| `npm test` | 49 testes aprovados, sem falhas ou ignorados, em Node.js 24.22.3. |
| `npm run check` | Sintaxe JavaScript e TypeScript aprovados. |
| `npm run build` | Build de produção Vite concluído, com 1.757 módulos processados. |
| `npm run test:browser` | Chromium aprovado. Inclui login, checkout exclusivo em crédito, painel com os dois modos de link, cadastro de lojistas e regressões de XLSX e Telegram. |
| Proxy local | Vite encaminhou `/api/checkout` a uma porta de API alternativa configurada e recusou uma segunda instância quando a porta web estava ocupada. |

Os testes de integração usaram PostgreSQL local via PGlite e respostas simuladas da Pagar.me, Stone, SMTP e Telegram. Os cenários cobriram 401/401/200/403, 429 e 503, isolamento entre lojistas, troca de credenciais, idempotência, valor ou modalidade divergentes, link sem permissão de verificação e pedido anunciado como pago sem cobrança confirmada. Nenhuma cobrança real foi realizada. A autorização comercial e o acesso da conta real, a migração no Neon de destino e a promoção na Vercel permanecem sem validação nesta execução.
