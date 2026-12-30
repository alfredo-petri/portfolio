# Arquitetura e limites

## Estado implementado

O workspace pnpm tem doze pacotes: [`apps/web`](../apps/web/package.json) (Astro com saída estática e adapter Node opcional atrás de `WEB_ADAPTER=node`, uma ilha React, Tailwind v4 e shadcn/ui, em inglês `/` e português `/pt-br`, com a Home, a 404 bilíngue, o [conteúdo versionado](modulos/portfolio.md#conteúdo-versionado) ainda vazio e o script opcional de RUM do navegador atrás de `WEB_RUM=true` no build), [`apps/api`](../apps/api/package.json) (Fastify, Better Auth em `/auth`, rotas de contato e administração em `/v1`, operações e saúde), [`apps/worker`](../apps/worker/package.json) (pg-boss com `migrate: false`, handlers finos e saúde), [`apps/rum-gateway`](../apps/rum-gateway/package.json) (gateway RUM em Node puro, sem Fastify, só em socket Unix, contrato OTLP/HTTP fechado e repasse ao coletor), [`runtime-config`](../packages/runtime-config/package.json) (regras de ambiente comuns aos processos), [`unix-socket`](../packages/unix-socket/package.json) (regra comum de socket Unix usada pela API, pela web e pelo gateway RUM), [`operations`](../packages/operations/package.json) (snapshot e baseline PostgreSQL, backup local cifrado com `age`, manifesto assinado Ed25519, exportação de eliminações, retenção local, envio S3/R2 condicional, cópias GFS e verificação pública) e os pacotes de contexto [`shared-kernel`](../packages/shared-kernel/package.json), [`access`](../packages/access/package.json), [`contact`](../packages/contact/package.json), [`db`](../packages/db/package.json) e [`telemetry`](../packages/telemetry/package.json). PostgreSQL 18 guarda os schemas `app`, `auth` e `pgboss`; migrations Drizzle e filas são aplicadas apenas por `pnpm db:migrate`. A raiz contém ferramentas, governança e documentação. A publicação ainda passa pela Vercel até a P3 ([infraestrutura](infraestrutura.md)). A leitura MCP local cobre os [guias públicos](../docs/INDEX.md). A topologia abaixo descreve o destino aprovado; a primeira fatia do módulo Contato está implementada na [Spec 003](../specs/003-api-worker.md).

## Topologia aprovada

Um monorepo pnpm com quatro serviços Node 26 LTS (web, API, worker e gateway RUM). Um banco PostgreSQL com migrations Drizzle, sem compartilhamento de tabelas como interface entre domínios.

| Unidade planejada | Responsabilidade |
| --- | --- |
| `apps/web` | Astro + React, Tailwind v4, shadcn/ui e Radix. Site e `/admin`; pré-renderizar conteúdo estável, SSR via adapter Node para publicação dinâmica e prévias. Hidratar ilhas somente quando necessário. |
| `apps/api` | Fastify, Better Auth, políticas, validação Zod, casos de uso, rotas HTTP e MCP. |
| `apps/worker` | pg-boss, agendamentos, pesquisa, propostas de conteúdo e traduções. Sem dependência do ciclo de uma requisição. |
| `apps/rum-gateway` | Entrada pública anônima de telemetria RUM no socket Unix dedicado: valida o contrato fechado 10.3, carimba `deployment.environment`, amostra por `RUM_SAMPLE_RATIO` e repassa ao coletor OTLP interno com prazo curto. Sem banco, Fastify ou limite por cliente. |
| `packages/` | Contratos entre processos, persistência e i18n compartilhados conforme uso. Bibliotecas externas são dependências Git versionadas independentes. |

## Mapa de contexto

O Portfolio possui apresentação, projetos, contato, políticas de acesso, administração e composição. [Scriptum](integracoes/scriptum.md) define conteúdo, comunidade e automação editorial. [Morpheus](integracoes/morpheus.md) define identidade, composição e revisões visuais. O host injeta identidade, autorização, persistência, [mídia](integracoes/storage.md) e observabilidade. A aplicação usa uma organização inicialmente; as bibliotecas exigem organização explícita.

Dentro de cada domínio, co-localize UI e testes por feature. Regra pura → serviço de aplicação → porta injetada → adapter de infraestrutura. O domínio não importa framework, ORM ou SDK de provedor. UI, worker e MCP não acessam tabelas nem importam adapters concretos. Para estado remoto interativo, avaliar TanStack Query apenas quando a estratégia de cache do servidor for insuficiente.

## Concorrência e publicação

Salvar proposta e evento na mesma transação. Chave de operação estável por organização, ator, recurso, revisão, idioma e versão do agente. Repetição equivalente reaproveita o resultado, payload diferente com a mesma chave conflita, regeneração intencional inicia outra operação. Reentregas não duplicam efeitos persistidos; chamadas externas podem se repetir.

`PostPublished` invalida caches e atualiza sitemap; traduções só são agendadas conforme política. `DesignRevisionPublished` afeta apenas organização e superfície correspondentes. Não invalidar outras organizações. Propostas de IA nunca substituem publicação diretamente.

**Exceção aprovada na [P4](../specs/005-site-publico.md#como-uma-publicação-aparece):** para o blog público, cada processo web expira as leituras locais em até 10 s desde o início da busca, sem servir dados vencidos. Feed e sitemap de artigos são recompostos sob demanda, sem depender de `PostPublished`. Após consolidação externa e liberação local, inclusive de correções de nome ou slug de termo sem nova revisão, o limite é 10 s para requisição nova e 70 s com os 60 s de cache HTTP.

Em ambos os slots, cada [leitura do canal](../specs/005-site-publico.md#canal-de-conteúdo) usa a mesma conexão e fotografia desde a verificação de abertura até o resultado de lista ou detalhe, inclusive ausência, política e equivalentes. Uma leitura anterior à reserva não pode incorporar dados da alteração pendente.

## MCP

O leitor atual só oferece documentação explícita. Os servidores remotos planejados em `/mcp/morpheus` e `/mcp/scriptum` usam HTTP, OAuth, contratos versionados e políticas de domínio. O MCP próprio do Portfolio agrega operações locais, incluindo projetos, experiência, contato, versões e métricas autorizadas. Registrar para cada operação: schema, efeitos, escopo, risco, confirmação, resposta, teste e skill aplicável. Não transformar leitura de instruções em permissão.
