# 003 — API, autorização e worker

**Aprovada em 2026-12-20; implementada na P2 (PR #3, em revisão).** Ela não autoriza deploy, troca de DNS nem merge antes da integração da P1. Etapa P2 da [sequência da fundação](001-foundation.md#sequência-após-a-entrega); o número 002 pertence à migração da web (P1).

**Motivo:** a [arquitetura aprovada](../aicontext/arquitetura.md#topologia-aprovada) prevê `apps/api` (Fastify, Better Auth, políticas, Zod, casos de uso) e `apps/worker` (pg-boss), sobre um PostgreSQL com migrations Drizzle e sem Redis ([decisões](../aicontext/decisoes.md)). Esta fatia cria essa base com um único fluxo de negócio completo e verificável.

## 1. Objetivo, escopo e exclusões

**Objetivo:** entregar API e worker executáveis, com autorização contextual, transação de efeito + evento, reentrega segura, revogação efetiva, healthchecks e telemetria, provados por um fluxo real do módulo [Contato](../aicontext/modulos/contato.md).

**Primeira fatia funcional: mensagens de contato.** Justificativa: é o único módulo com schema Zod já documentado; não depende de Scriptum, Morphic nem de conteúdo editorial; exercita entrada pública (sem sessão) e administração autenticada; contém dados pessoais, o que obriga a provar a ausência de PII na telemetria; e permite uma ação destrutiva assíncrona (eliminação) para provar revalidação e revogação na execução.

| Incluído | Excluído (spec futura) |
| --- | --- |
| `apps/api` com Fastify, Zod, Better Auth montado, rotas de contato, de operações e de saúde | Formulário de contato na web (P1 e páginas públicas) |
| `apps/worker` com pg-boss, filas `contact.notify`, `contact.erase`, suas filas mortas e a limpeza de operações | Provedor real de e-mail/notificação ([decisão](#13-decisões-aprovadas)) |
| `packages/` com domínio, casos de uso, políticas, persistência e telemetria | MCP remoto do Portfolio; o caso de uso fica pronto para ele |
| Migrations Drizzle explícitas, incluindo tabelas do Better Auth, schema e filas do pg-boss | Gestão de concessões por UI/API (somente comando de bootstrap e repositório) |
| OpenTelemetry + Pino com correlação e redação | Coletor/SigNoz, Dockerfile de produção, Compose da VPS e deploy (P3) |
| Testes com Fastify `inject()` e PostgreSQL real; job de CI com serviço PostgreSQL | Agentes, delegação, Scriptum/Morphic além da v0.1.0 (P4–P6) |
| Ensaio de backup/restauração do banco de teste | Política de backup agendado em produção (P3) |

### Requisitos de entrega já definidos pelas fontes

- **Sem produção na P2.** API e worker rodam só localmente e na CI. Containers, entrega, domínio, cookies entre subdomínios e CORS de produção ficam na P3, com VPS e Docker ([infraestrutura](../aicontext/infraestrutura.md#destino-aprovado), [sequência](001-foundation.md#sequência-após-a-entrega)). Rotas `/auth/*` e `/v1/*` não dependem de host.
- **Changeset obrigatório** na implementação ([releases, item 1](../aicontext/releases.md#contrato-aprovado)). A P1 entrega o Changesets; a P2 adiciona o seu changeset depois do rebase.
- **Evento e job na transação do efeito** ([arquitetura](../aicontext/arquitetura.md#concorrência-e-publicação)): estado, `domain_event` e job pg-boss são gravados na mesma transação; sem relay.

### Pendências registradas para a P3

- **`trustProxy` do Fastify e IP real do cliente.** Na P2 fica desligado (sem proxy), e o limitador usa o endereço da conexão. Atrás do Nginx, a P3 define a lista de proxies confiáveis e só aceita `X-Forwarded-For` vindo deles; até lá o limite de envio por cliente ([decisão](#13-decisões-aprovadas)) não é válido em produção. O IP continua sem ser gravado ou registrado. **Resolvido na P3a e na P3d (2026-12-23):** só o peer imediato é confiável, e envio sem endereço de cliente válido é recusado ([spec 004](004-infraestrutura.md), 3.2 e 6.2).
- Domínio da API, `BETTER_AUTH_URL` público, cookies e CORS de produção.
- **Pasta de migrations na imagem.** A prontidão lê os hashes das migrations empacotadas ao carregar `@portfolio/db`; a imagem de API e worker precisa conter `packages/db/migrations`, ou o processo falha ao iniciar. A P3 decide se mantém a leitura no carregamento ou passa a lê-la sob demanda.
- **Costuras de teste no código de produção.** `decorateJobs` (unit of work da API) e `afterNotificationRecord` (transação de notificação do worker) só são usadas por testes e não são alimentadas por configuração de ambiente. **Resolvido na P3b (2026-12-23):** as duas saíram do código, e os testes provocam a falha com um gatilho no banco descartável.

## 2. Contexto DDD

### Contextos e linguagem

| Contexto | Responsabilidade nesta fatia | Linguagem |
| --- | --- | --- |
| **Contato** | Receber, listar e eliminar mensagens; notificar o proprietário | `ContactMessage`, remetente, recebimento, notificação, eliminação |
| **Acesso** | Identidade (Better Auth), concessões e decisão de política | ator, sessão, concessão (`AccessGrant`), papel, idiomas concedidos, revogação, decisão |
| **Operações** | Idempotência, eventos, auditoria e jobs | operação, chave de idempotência, evento de domínio, entrada de auditoria |

Contato consome Acesso por porta (`AccessPolicy`); nenhum contexto lê tabelas de outro. Identidade (quem é) e autorização (o que pode) são separadas: Better Auth só autentica; a decisão é do contexto Acesso.

### Identidade de registros

Toda tabela de domínio com escopo organizacional (`contact_message`, `contact_notification`, `operation`, `domain_event`, `audit_entry`, `access_grant`) tem chave primária composta (`organization_id`, `id`) e chaves estrangeiras que incluem `organization_id`. Isso permite o mesmo ID lógico em organizações diferentes (CA10) e impede referência entre organizações pelo banco. IDs são UUID v7 gerados pela aplicação.

### Agregados e invariantes

**`ContactMessage`** (raiz): `id`, `organizationId`, `locale` (`en` | `pt-BR`), `name`, `email`, `message`, `receivedAt`, `erasedAt`.

- I1. `name` 2–100, `email` válido, `message` 10–2.000 caracteres, após `trim`, limites inclusivos ([schema](../aicontext/modulos/contato.md)). Campos desconhecidos são recusados. Validação idêntica no cliente e no servidor por schema compartilhado. Ver [mudanças no contrato do Contato](#mudanças-no-contrato-documentado-do-contato).
- I2. Uma mensagem pertence a exatamente uma organização; nenhuma leitura ou efeito cruza organizações, mesmo com IDs iguais.
- I3. Eliminada (`erasedAt` preenchido) ⇒ `name`, `email` e `message` nulos; a eliminação é irreversível e idempotente; só gera um evento `contact.message-erased`.
- I4. Uma mensagem eliminada não aparece em listagens nem é notificada. O worker de notificação lê estado e idioma atuais da mensagem no banco antes de notificar; não confia no payload do job.

**`Operation`** (idempotência): `organizationId`, `id` (UUID), `actorKey`, `action`, `resourceType`, `resourceId`, `idempotencyKey`, `requestHash`, `status` (`pending` | `succeeded` | `denied` | `failed`), `response` (resposta HTTP original, gravada em `begin` e imutável), `result` (desfecho terminal gravado por `complete`), `createdAt` (do banco, `now()` da transação), `completedAt`.

- I5. Única por (`organizationId`, `actorKey`, `action`, `idempotencyKey`) ([arquitetura](../aicontext/arquitetura.md#concorrência-e-publicação)).
  - `actorKey`: `user:<userId>` para sessão; `anonymous` para envio público. Todos os anônimos compartilham o escopo; a unicidade vem da `Idempotency-Key`, obrigatoriamente UUID (v4 ou v7, ao menos 122 bits aleatórios), o que torna colisão entre clientes desprezível. Não se usa IP nem impressão do cliente na chave (RNF2).
  - `requestHash`: HMAC-SHA-256, com segredo de servidor `OPERATION_HASH_SECRET`, do JSON canônico (chaves ordenadas) de `{ method, route, resourceType, resourceId, body }`. `route` é o modelo normalizado (`/v1/admin/contact-messages/{id}/erasure`), `resourceId` é o recurso-alvo (nulo no envio público, cujo recurso ainda não existe) e `body` é o corpo já validado e normalizado. HMAC evita que o hash de um payload com PII seja verificável por dicionário fora da aplicação.
  - Mesmo hash ⇒ reaproveita a resposta gravada; hash diferente ⇒ `409 idempotency_conflict` sem criar operação, evento ou job; nova intenção ⇒ nova chave. A mesma chave aplicada a outro recurso nunca reaproveita o resultado anterior (CA4b).
- I5a. Dimensões da regra da arquitetura no Contato: **organização**, **ator**, **ação** e **recurso** compõem a chave e o hash. **Idioma** entra pelo recurso: no envio público, `locale` está no corpo; na eliminação, é atributo imutável da mensagem identificada por `resourceId`. **Revisão** não se aplica: mensagens de contato não têm revisões, só o estado `active` → `erased`. **Versão do agente** não se aplica: a P2 não tem agentes nem delegação; a spec que os introduzir acrescenta essa dimensão à chave.
- I5b. Outra chave para um recurso já eliminado cria nova operação, concluída como `succeeded` com resultado `already-erased`, sem evento, job de efeito ou auditoria de efeito adicionais (I3).
- I5c. Ordem em toda requisição: autenticar → validar → autorizar com as concessões atuais → `begin`. Um replay passa pela mesma autorização; revogação antes do replay ⇒ `403`, nunca a resposta gravada (CA4c).
- I5d. Resultados de `begin`, executado dentro da transação do efeito com `INSERT … ON CONFLICT DO NOTHING`:
  - `new`: linha inserida; o efeito segue na mesma transação.
  - `replay`: linha já confirmada com o mesmo hash; devolve a resposta gravada com `Idempotent-Replayed: true`. Para a eliminação, a resposta gravada é o `202 { operationId, status: "pending" }` original, mesmo que a operação já tenha terminado; o estado atual é lido em `GET /v1/admin/operations/{id}`.
  - `conflict`: linha confirmada com hash diferente ⇒ `409`.
  - Uma requisição concorrente com a mesma chave espera a transação da primeira (índice único). Se ela confirmar, recebe `replay` ou `conflict`; se desfizer, insere e vira `new`. Não existe resposta "em andamento" para o cliente: operações síncronas só ficam visíveis confirmadas, e operações assíncronas ficam `pending`, que é um estado confirmado.
- I5e. Retenção: operações `contact-message.submit` guardam o ID da mensagem criada em `resourceId` após o efeito. São apagadas (i) na mesma transação da eliminação da mensagem e (ii) 24 horas após a criação, pelo job agendado `operations.purge`. Depois disso, a mesma chave cria nova mensagem. Operações administrativas não contêm PII (hash de `{ confirm: true }` e IDs) e seguem a retenção da auditoria ([decisão](#13-decisões-aprovadas)).

**`AccessGrant`**: `organizationId`, `id`, `userId`, `role`, `locales` (lista ou todos), `expiresAt`, `revokedAt`.

- I6. Negar por padrão. Pertencer à organização não concede nada; só uma concessão ativa (não revogada, não expirada) concede ([segurança](../aicontext/seguranca.md#política-inicial)).
- I7. A decisão é tomada no momento do efeito, na mesma transação que o grava, lendo a concessão com `FOR SHARE`; uma revogação confirmada antes impede o efeito, e uma revogação concorrente espera o efeito terminar.

**`Actor`**: `{ type: "anonymous" }` | `{ type: "user"; userId }` | `{ type: "system"; name }`. **Futuro:** agentes e usuários delegados serão variantes próprias (ex.: `{ type: "delegated"; delegatorId; agentId; agentVersion; scopes }`), com permissão efetiva igual à interseção de delegante, organização, agente, ferramenta e escopos ([segurança](../aicontext/seguranca.md#mcp-agentes-e-privacidade)). Acrescentar uma variante é mudança de contrato: `AccessPolicy` e todos os `switch` exaustivos sobre `Actor` precisam ser revisados, e a nova variante começa negada.

**Efeitos e eventos:** todo efeito de negócio grava, na mesma transação, o estado, o evento de domínio, o job correspondente e (para atores autenticados) a auditoria. Falha em qualquer parte desfaz tudo. Uma recusa não grava efeito; grava apenas auditoria da decisão.

## 3. Requisitos

### Funcionais

- **RF1** Receber mensagem pública em `POST /v1/contact-messages`, validar com Zod, exigir `Idempotency-Key`, persistir mensagem + `contact.message-received` + job `contact.notify` atomicamente e responder `202`.
- **RF2** Reenvio equivalente com a mesma chave devolve a mesma resposta sem nova mensagem; payload diferente com a mesma chave devolve `409`.
- **RF3** Limitar envios por cliente (5 envios a cada 10 minutos por cliente, [decisão](#13-decisões-aprovadas)) e devolver `429` com `Retry-After`. Reenvios idempotentes também contam no limite: o limitador atua antes da leitura da operação.
- **RF4** O worker consome `contact.notify`, lê a mensagem atual, ignora as eliminadas, chama a porta `ContactNotifier` com o idioma lido e registra a notificação uma única vez por mensagem; reentrega não duplica o registro.
- **RF5** Listar mensagens em `GET /v1/admin/contact-messages`, somente para ator autenticado com concessão ativa, restrita à organização e aos idiomas concedidos ([decisão](#13-decisões-aprovadas)).
- **RF6** Solicitar eliminação em `POST /v1/admin/contact-messages/{id}/erasure` com confirmação explícita; grava operação `pending`, evento e job `contact.erase` atomicamente; responde `202`.
- **RF7** O worker executa `contact.erase` reavaliando a política com as concessões atuais; se revogada, expirada ou sem idioma, conclui a operação como `denied` sem eliminar.
- **RF8** Consultar o estado de uma operação própria em `GET /v1/admin/operations/{id}`, sujeito a `AccessPolicy` (`operation.read`).
- **RF9** Better Auth montado em `/auth/*`; sessão revogada deixa de autenticar na requisição seguinte.
- **RF10** Healthchecks de vida e prontidão em API e worker; prontidão verifica banco, versão das migrations e existência das filas.
- **RF11** Comando explícito `pnpm db:migrate` que aplica migrations Drizzle, instala/migra o schema do pg-boss e cria/reconcilia filas e agendamentos; comando de bootstrap da concessão `owner` ([decisão](#13-decisões-aprovadas)).
- **RF12** Job agendado `operations.purge` aplica a retenção de I5e.

### Não funcionais

- **RNF1** Casos de uso em `packages/` sem import de Fastify, Drizzle, pg-boss, Better Auth ou SDK de telemetria; regra verificada por lint.
- **RNF2** Nenhum nome, e-mail, conteúdo, cookie, cabeçalho `Authorization`, corpo de requisição ou endereço IP em logs, atributos de span ou atributos de métrica. Inclui `remoteAddress`/`remotePort` do serializador de requisição do Fastify e `client.address`, `network.peer.address` e equivalentes da instrumentação HTTP do OpenTelemetry, removidos antes da exportação.
- **RNF3** Logs Pino estruturados com `trace_id`, `span_id`, `service.name`, `service.version` e `deployment.environment`; trace propagado de HTTP para job e worker.
- **RNF4** Métricas sem alta cardinalidade: rota normalizada, nunca IDs, slugs, URL bruta ou IP.
- **RNF5** Falha do coletor OTLP não bloqueia nem atrasa requisições e jobs além do limite do CA25; sem endpoint configurado, a exportação fica desligada.
- **RNF6** API e worker não aplicam migrations nem criam filas ao iniciar; recusam prontidão se o banco estiver atrás da versão esperada ou faltar fila.
- **RNF7** Sem Redis. Fila, idempotência e limites usam PostgreSQL ou memória do processo.
- **RNF8** Corpo máximo de 16 KiB nas rotas de contato; `Cache-Control: no-store` em toda resposta sob `/v1/admin/`, inclusive erros.
- **RNF9** Requisições administrativas que alteram estado exigem `Origin` na lista permitida (proteção CSRF além de `SameSite`).

## 4. Critérios de aceite

Todos verificados por teste automatizado, salvo indicação. "Banco real" = PostgreSQL do ambiente de teste, nunca mock. Cada teste HTTP confere status, cabeçalhos relevantes e corpo da resposta, além do estado no banco.

| ID | Critério | Teste |
| --- | --- | --- |
| CA1 | Payload válido ⇒ `202 { id, status: "received" }` sem `Idempotent-Replayed`; uma linha em `contact_message` com esse `id`; um `domain_event` `contact.message-received`; um job `contact.notify` com `id` igual ao `eventId` | `inject()` + banco real |
| CA2 | Limites inclusivos após `trim`: `name` com 2 e 100, `message` com 10 e 2.000 aceitos; 1/101 e 9/2.001 ⇒ `400 validation_failed` com o `path` do campo e sem o valor enviado; nada gravado | `inject()` + banco real |
| CA3 | E-mail inválido, campo extra, `locale` fora de `en`/`pt-BR`, `Idempotency-Key` ausente ou não UUID, JSON malformado e corpo > 16 KiB ⇒ erro com `code` documentado; nenhum efeito | `inject()` + banco real |
| CA4 | Mesma chave e mesmo payload ⇒ segunda resposta idêntica à primeira (status e corpo) com `Idempotent-Replayed: true`, uma mensagem; payload diferente ⇒ `409 idempotency_conflict` e nada novo | `inject()` + banco real |
| CA4b | Admin elimina X com `Idempotency-Key` K (`202`) e depois pede a eliminação de Y com a mesma K e corpo idêntico ⇒ `409 idempotency_conflict`, nunca o `operationId` de X; Y fica sem operação, evento ou job e com os dados intactos; X segue com uma única operação | `inject()` + banco real |
| CA4c | Replay de eliminação: enquanto `pending` ⇒ `202` com o mesmo `operationId` e `Idempotent-Replayed: true`, sem novo job; após revogar a concessão do ator ⇒ `403`, nenhuma resposta gravada devolvida e nada alterado | `inject()` + banco real |
| CA5 | Dez envios concorrentes com a mesma chave ⇒ dez `202` com o mesmo `id`, exatamente um sem `Idempotent-Replayed`; uma mensagem, um evento, um job | banco real, concorrência |
| CA6 | Falha forçada ao enfileirar o job após gravar a mensagem ⇒ `503 unavailable` e rollback: nenhuma mensagem, operação, evento ou job | banco real com adapter que falha |
| CA7 | Acima do limite de envio ⇒ `429 rate_limited` com `Retry-After`; sem efeito | `inject()` |
| CA8 | Worker processa `contact.notify` ⇒ notificador chamado uma vez com o idioma da mensagem no banco, uma linha em `contact_notification`; o mesmo job entregue de novo (incluindo após falha simulada entre o notificador e o commit) não cria segunda linha | banco real + pg-boss |
| CA8b | Mensagem eliminada antes de o `contact.notify` rodar ⇒ notificador não chamado, nenhuma linha em `contact_notification`, job concluído | banco real + pg-boss |
| CA9 | Listagem sem sessão ⇒ `401 unauthenticated`; com sessão e sem concessão ⇒ `403 forbidden`; com concessão `admin` só em `pt-BR` ⇒ `200` só com itens `pt-BR` | `inject()` + Better Auth + banco real |
| CA10 | Duas organizações com mensagens de mesmo `id` (PK composta): o ator de A lista só as de A; eliminar o `id` em B ⇒ `404 not_found`, sem efeito em B | `inject()` + banco real |
| CA11 | Eliminação sem `confirm: true` ⇒ `400 confirmation_required`, sem efeito | `inject()` + banco real |
| CA12 | Eliminação autorizada ⇒ `202 { operationId, status: "pending" }`; após o worker: campos pessoais nulos, `erasedAt` preenchido, um evento `contact.message-erased`, operação `succeeded`, operação de envio da mensagem apagada (I5e) | banco real + pg-boss |
| CA13 | Concessão revogada entre o pedido (`202`) e a execução ⇒ operação `denied`, mensagem intacta, auditoria `denied` com motivo `grant_revoked`, job concluído sem retentativa | banco real + pg-boss |
| CA14 | Sessão revogada no Better Auth ⇒ próxima requisição administrativa `401` | `inject()` + Better Auth |
| CA15 | Reentrega de `contact.erase` já concluído ⇒ nenhum evento ou auditoria extra | banco real + pg-boss |
| CA16 | `POST` administrativo com `Origin` não permitido ⇒ `403 origin_not_allowed`, sem efeito | `inject()` |
| CA17 | `/health/live` responde `200` sem tocar no banco; `/health/ready` `200` com banco, migrations e filas em dia; `503` com banco indisponível, migration pendente ou fila ausente; corpo só `{ status, version }` | `inject()` + banco real |
| CA18 | Worker expõe vida/prontidão equivalentes (pg-boss iniciado, banco acessível, filas presentes) | teste de processo |
| CA19 | Logs capturados de todos os testes de contato e administração (sucesso e erro) não contêm nome, e-mail, mensagem nem o IP fictício injetado (`inject({ remoteAddress })`); não há `remoteAddress`/`remotePort`; cookies e `authorization` redigidos | captura de log |
| CA20 | Log da requisição e span exportado (exporter em memória) compartilham `trace_id`; o span do worker pertence ao mesmo trace do `POST`; recursos com `service.version` igual ao manifesto; nenhum atributo de span ou de métrica contém o IP fictício, `client.address`, `network.peer.address`, nome, e-mail ou mensagem | exporters em memória |
| CA21 | `pnpm db:migrate` em banco vazio cria schemas, filas (incluindo filas mortas, com `deadLetter` configurado) e agendamento; segunda execução não altera nada; geração do Drizzle não produz diff | CI |
| CA22 | Ensaio de backup: dump do banco de teste migrado e populado, restauração em banco novo, mesmas contagens e mesmo hash de migrations | script em CI |
| CA23 | Lint falha se `packages/contact` ou `packages/access` importarem framework, ORM, fila, Better Auth ou telemetria | lint |
| CA24 | Os casos de uso de RF1 e RF6 são os mesmos chamados pela rota e pelo worker; nenhuma rota ou handler acessa tabelas diretamente | lint de imports + revisão |
| CA25 | Com `OTEL_EXPORTER_OTLP_ENDPOINT` apontando para porta fechada em loopback: `POST` de contato continua `202` dentro do mesmo limite de tempo do teste sem coletor, o job é processado e não há rejeição não tratada; sem a variável, nenhum exporter de rede é criado | `inject()` + banco real |
| CA26 | Após requisições a dez `id` distintos, as métricas HTTP têm `http.route` igual ao modelo (`/v1/admin/contact-messages/{id}/erasure`) e o número de séries não cresce com os IDs; nenhum atributo contém ID, URL bruta ou IP | exporter de métricas em memória |
| CA27 | Toda resposta sob `/v1/admin/` (`200`, `202`, `400`, `401`, `403`, `404`, `409`) tem `Cache-Control: no-store` | `inject()` |
| CA28 | `GET /v1/admin/operations/{id}`: dono com concessão ativa ⇒ `200 { id, action, status, completedAt }`; outro ator da mesma organização ou outra organização ⇒ `404`; dono com concessão revogada ⇒ `403` | `inject()` + banco real |
| CA29 | `operations.purge` apaga operações de envio com mais de 24 h e mantém as recentes; após a remoção, a mesma chave cria nova mensagem | banco real + pg-boss, relógio controlado |

## 5. Contratos

### Mudanças no contrato documentado do Contato

Aprovadas e registradas no [guia do Contato](../aicontext/modulos/contato.md):

1. Campo obrigatório `locale` (`en` | `pt-BR`) ([decisão](#13-decisões-aprovadas)).
2. `trim` antes de medir os limites.
3. Recusa de campos desconhecidos (`strict`).

### HTTP

Prefixo `/v1`. Erros sempre como:

```json
{ "error": { "code": "validation_failed", "fields": [{ "path": "message", "code": "too_small" }] } }
```

`code` é estável e em inglês; textos localizados ficam com o consumidor ([decisão](#13-decisões-aprovadas)). Nunca refletir valores enviados no erro.

| Método e rota | Autenticação | Entrada | Respostas |
| --- | --- | --- | --- |
| `POST /v1/contact-messages` | Pública | Cabeçalho `Idempotency-Key` (UUID v4 ou v7). Corpo `{ name, email, message, locale }` | `202 { id, status: "received" }`; `400 validation_failed`; `409 idempotency_conflict`; `413 payload_too_large`; `415 unsupported_media_type`; `429 rate_limited` + `Retry-After`; `503 unavailable` |
| `GET /v1/admin/contact-messages?limit&cursor` | Sessão | `limit` 1–50 (padrão 20); `cursor` opaco | `200 { items: [{ id, locale, name, email, message, receivedAt }], nextCursor }`; `401`; `403` |
| `POST /v1/admin/contact-messages/{id}/erasure` | Sessão + `Origin` | `Idempotency-Key`; corpo `{ confirm: true }` | `202 { operationId, status: "pending" }`; `400 confirmation_required`; `401`; `403`; `404`; `409` |
| `GET /v1/admin/operations/{id}` | Sessão | — | `200 { id, action, status, completedAt }`; `401`; `403`; `404` para operação de outro ator/organização |
| `GET\|POST /auth/*` | Better Auth | Conforme Better Auth | Conforme Better Auth |
| `GET /health/live`, `GET /health/ready` | Nenhuma; expor só na rede interna/proxy | — | `200 { status: "ok", version }`; `503 { status: "unavailable", version }` |

Respostas de replay incluem `Idempotent-Replayed: true`. Erros gerais: JSON malformado ou corpo JSON vazio ⇒ `400 validation_failed` com o campo `{ path: "", code: "invalid_json" }`; rota desconhecida ⇒ `404 not_found`; outro erro 4xx do framework ⇒ o mesmo status com `bad_request`; falha inesperada ⇒ `500 internal_error`. A prontidão responde em até 2 s (prazo da verificação e `connectionTimeoutMillis` do pool). Toda resposta sob `/v1/admin/` usa `Cache-Control: no-store`. Recurso de outra organização responde `404` (não revela existência); mesma organização sem permissão responde `403`.

### Eventos de domínio

Gravados em `domain_event` na transação do efeito; carregam somente identificadores.

```ts
type DomainEvent<TType extends string, TPayload> = {
  id: string            // UUID v7
  type: TType
  version: 1
  organizationId: string
  occurredAt: string    // ISO 8601 UTC
  actor: { type: "anonymous" | "user" | "system"; id: string | null }
  subject: { type: "contact-message"; id: string }
  operationId: string | null // UUID
  traceparent: string | null
  payload: TPayload
}
```

| Tipo | Payload | Produzido por |
| --- | --- | --- |
| `contact.message-received` | `{ messageId, locale }` | RF1 |
| `contact.message-erasure-requested` | `{ messageId }` | RF6 |
| `contact.message-erased` | `{ messageId }` | RF7 com sucesso |

Recusas viram auditoria, não evento de domínio. Alterar um payload exige nova `version` e compatibilidade com consumidores.

### Filas (pg-boss)

`operationId` e `eventId` são UUID (v7), porque o `id` de job do pg-boss é UUID ([`send` → `id`](https://github.com/timgit/pg-boss/blob/master/docs/api/jobs.md)).

| Fila | Dados | `id` do job | Configuração |
| --- | --- | --- | --- |
| `contact.notify.dead` | Cópia do job falho | gerado | `standard`, sem retentativa |
| `contact.notify` | `{ eventId, organizationId, messageId, traceparent }` | `eventId` | `standard`, 5 tentativas (`retryLimit: 4`), backoff exponencial, `deadLetter: contact.notify.dead` |
| `contact.erase.dead` | Cópia do job falho | gerado | `standard`, sem retentativa; guardada por 10 anos ([Spec 004](004-infraestrutura.md), 8.1) |
| `contact.erase` | `{ operationId, organizationId, messageId, requestedBy, traceparent }` | `operationId`; gerado quando o worker enfileira de novo um pedido que perdeu o job ([Spec 004](004-infraestrutura.md), 8.1) | `standard`, 3 tentativas para erro técnico (`retryLimit: 2`), `deadLetter: contact.erase.dead`; decisão `denied` conclui sem retentar |
| `operations.purge` | `{}` | gerado | agendamento cron horário; 2 tentativas (`retryLimit: 1`), sem fila morta: a execução seguinte, uma hora depois, apaga o que ficou pendente |

**Quem cria:** o comando `pnpm db:migrate`, nunca a API ou o worker. Pela [documentação oficial](https://github.com/timgit/pg-boss/blob/master/docs/api/queues.md), filas são criadas com `createQueue`, a fila morta precisa existir antes de ser referenciada em `deadLetter`, e `send()` rejeita com `Queue <name> does not exist` quando a fila não foi criada. Por isso o comando cria primeiro as filas mortas, depois as filas principais, e reconcilia opções existentes com `updateQueue` (policy não muda depois de criada). O agendamento usa `schedule`, que não se duplica ao ser gravado de novo ([agendamento](https://github.com/timgit/pg-boss/blob/master/docs/api/scheduling.md)). API e worker iniciam com `migrate: false`, que recusa schema ausente ou antigo ([construtor](https://github.com/timgit/pg-boss/blob/master/docs/api/constructor.md)); a prontidão também confirma com `getQueue` que cada fila acima existe.

Jobs enviados com `db` da transação Drizzle ([adapter](https://github.com/timgit/pg-boss/blob/master/docs/api/adapters.md)). O efeito persistido do worker é protegido por restrição única ou condição no banco, não pelo estado do job.

### Portas

```ts
interface ContactMessageRepository {
  insert(message: NewContactMessage): Promise<void>
  findCurrent(organizationId: string, id: string): Promise<{ id: string; locale: Locale; state: "active" | "erased" } | null>
  listVisible(organizationId: string, locales: Locale[] | "all", page: Page): Promise<PageResult<ContactMessageView>>
  erase(organizationId: string, id: string, at: Date): Promise<"erased" | "already-erased">
}

interface ContactNotificationLog {
  recordOnce(organizationId: string, messageId: string, at: Date): Promise<"recorded" | "already-recorded">
  exists(organizationId: string, messageId: string): Promise<boolean>
}

interface ContactNotifier {          // adapter externo; pode ser chamado mais de uma vez
  notify(input: { organizationId: string; messageId: string; locale: Locale }): Promise<void>
}

interface AccessPolicy {
  authorize(request: {
    organizationId: string
    actor: Actor
    action: "contact-message.submit" | "contact-message.read" | "contact-message.erase" | "operation.read"
    resource:
      | { type: "contact-message"; organizationId: string; id?: string; locale?: Locale; state?: "active" | "erased" }
      | { type: "operation"; organizationId: string; id: string; actorKey: string }
  }): Promise<{ allowed: true; grantId: string | null } | { allowed: false; reason: DenyReason }>
}

interface OperationStore {
  // key = { organizationId, actorKey, action, idempotencyKey }; requestHash conforme I5 (inclui recurso)
  // respond(operationId) produz a resposta gravada junto com a operação e devolvida em replay (I5d)
  begin(key: OperationKey, target: { resourceType: string; resourceId: string | null }, requestHash: string, respond: (operationId: string) => StoredResponse): Promise<
    | { kind: "new"; id: string }
    | { kind: "replay"; id: string; response: StoredResponse }
    | { kind: "conflict" }
  >
  complete(organizationId: string, id: string, status: "succeeded" | "denied" | "failed", result: unknown): Promise<void>
  purgeSubmissions(olderThan: Date): Promise<number>
}

interface EventOutbox { append(event: DomainEvent<string, unknown>): Promise<void> }
interface JobScheduler { enqueue(queue: QueueName, data: unknown, options: { id: string }): Promise<void> }
interface AuditLog { record(entry: AuditEntry): Promise<void> }   // sem PII

interface UnitOfWork {
  run<T>(work: (tx: TransactionPorts) => Promise<T>): Promise<T> // todas as portas acima ligadas à mesma transação
}

interface SessionResolver { resolve(headers: Headers): Promise<Actor> } // Better Auth; anônimo quando ausente
interface Clock { now(): Date }
```

**`OperationStore.begin` com `respond` (aprovado pelo proprietário em 2026-12-21).** `begin` recebe o quarto argumento `respond(operationId)`, cuja resposta é gravada em `response` na mesma inserção da operação e nunca muda. `complete` grava o desfecho terminal em `result`, separado. Assim, o replay devolve exatamente a resposta original, inclusive o `202 { operationId, status: "pending" }` de uma eliminação já concluída com outro resultado (I5d). A data de criação vem do banco, não de parâmetro. No envio público, `target.resourceId` é o ID da mensagem gerado antes de `begin`; o hash continua com `resourceId` nulo (I5). Pg-boss conta retentativas em `retryLimit`, por isso as tentativas totais da tabela de filas equivalem a `retryLimit + 1`.

- **Consumidores:** `submitContactMessage` (`begin`, `complete`); `requestContactMessageErasure` (`begin`); worker `eraseContactMessage` (`complete`); job `operations.purge` (`purgeSubmissions`). Implementação única: `createOperationStore` em `packages/db`.
- **Compatibilidade:** porta interna, sem consumidor publicado nem dado existente. A migration inicial já cria `response` e `result`; o contrato HTTP não muda.

`DenyReason`: `unauthenticated` | `no_grant` | `grant_revoked` | `grant_expired` | `locale_not_granted` | `organization_mismatch` | `not_owner` | `invalid_state`.

**Múltiplas concessões (aprovado em 2026-12-21):** para ator com mais de uma concessão ativa, cada uma é avaliada isoladamente (`role` e `locales` da própria linha) e a decisão autoriza se alguma cobrir a ação e o idioma; nunca se combina o papel de uma com os idiomas de outra. Revogadas e expiradas são ignoradas. O `grantId` registrado na decisão é determinístico, independente da ordem das linhas: papel `owner` antes de `admin`, depois menor `id`. A ausência de `locale` em `contact-message.read` ou `contact-message.erase` nega com `locale_not_granted`.

### Matriz de política inicial

| Ação | Quem | Organização | Idioma | Estado/recurso |
| --- | --- | --- | --- | --- |
| `contact-message.submit` | Qualquer ator, inclusive anônimo | Organização configurada e ativa | `en` ou `pt-BR` | — |
| `contact-message.read` | Concessão ativa `owner` ou `admin` | Igual à do recurso | `owner`: todos; `admin`: concedidos | `active` |
| `contact-message.erase` | Concessão ativa `owner` ou `admin` | Igual à do recurso | `owner`: todos; `admin`: concedidos | `active` (eliminada ⇒ sucesso idempotente sem efeito) |
| `operation.read` | Concessão ativa `owner` ou `admin` | Igual à da operação | — | Somente operações do próprio ator; alheias ⇒ `404` |

## 6. Plano técnico

### Unidades

| Caminho | Conteúdo | Depende de |
| --- | --- | --- |
| `packages/shared-kernel` | IDs, `Actor`, `Locale`, `DomainEvent`, erros, portas transversais (`UnitOfWork`, `Clock`, `EventOutbox`, `JobScheduler`, `AuditLog`, `OperationStore`) | Zod |
| `packages/access` | `AccessPolicy` pura sobre `AccessGrant`, portas de concessão | shared-kernel |
| `packages/contact` | Schema Zod compartilhado (exportado também para a web), agregado, casos de uso `submitContactMessage`, `listContactMessages`, `requestContactMessageErasure`, `eraseContactMessage`, `notifyContactMessage` | shared-kernel, access |
| `packages/db` | Schema Drizzle (`app`, `auth`), migrations SQL, adapters das portas, `UnitOfWork`, comando de migração (Drizzle + pg-boss + filas + agendamento), bootstrap da concessão | drizzle-orm, pg, pg-boss |
| `packages/telemetry` | Bootstrap OpenTelemetry Node (OTLP opcional), processador que remove atributos de endereço e PII, opções Pino com serializadores sem IP, redação e mixin de trace/versão, propagação `traceparent` em jobs | OpenTelemetry, Pino |
| `apps/api` | Fastify, plugins (CORS, limite, Origin, sessão, `no-store`), rotas finas que chamam casos de uso, Better Auth, saúde | todos os pacotes |
| `apps/worker` | pg-boss com `migrate: false`, handlers finos, servidor HTTP interno mínimo de saúde | todos os pacotes |

Nomes com escopo `@portfolio/*`, conforme a convenção da P1.

### Escolhas técnicas

- Driver `pg` (node-postgres) com Drizzle `node-postgres`; um pool por processo. pg-boss usa o mesmo driver e aceita a transação via `fromDrizzle`.
- Schemas PostgreSQL: `app` (domínio e operações), `auth` (Better Auth, via adapter Drizzle) e `pgboss` (fila). Tabelas: `organization`, `access_grant`, `contact_message`, `contact_notification` (única por mensagem), `operation`, `domain_event`, `audit_entry`, com PK composta (ver [identidade](#identidade-de-registros)).
- Políticas: concessões próprias em `access_grant`; Better Auth para usuário e sessão ([decisão](#13-decisões-aprovadas)).
- Better Auth: `basePath` `/auth`, schema `auth` no mesmo conjunto de migrations, GitHub com `disableSignUp` e vínculo de conta por e-mail ao usuário criado pelo bootstrap, rastreamento de IP desligado (a coluna `ip_address` da sessão fica vazia), telemetria da biblioteca desligada. E-mail e senha só existem com `testCredentials` nos testes. `pnpm --filter @portfolio/db bootstrap-owner` cria a organização, o usuário dono e uma única concessão `owner` ativa, sem efeito em nova execução.
- Listagem administrativa: a política é avaliada por idioma (`en`, `pt-BR`) sem mudar o contrato de `AccessPolicy`; os idiomas permitidos filtram a consulta, paginada por `(receivedAt, id)` decrescente com cursor opaco. Leituras permitidas e negadas são auditadas.
- Revalidação: o caso de uso lê a concessão com `FOR SHARE` na transação do efeito (I7). O worker de eliminação usa transação própria e conclui o job com `db` da mesma transação.
- Worker notificador: lê a mensagem atual (I4); eliminada ⇒ conclui sem notificar. Senão confere `contact_notification`; se ausente, chama `ContactNotifier` fora da transação com o idioma lido e então grava `recordOnce` + conclusão do job na mesma transação; nessa transação relê a mensagem com `FOR SHARE` e, se eliminada ou ausente, conclui o job sem gravar a notificação. Chamada externa pode repetir; registro persistido não.
- Telemetria: API OpenTelemetry diretamente (tracer, providers, exporters e instrumentos próprios), sem SDK Node nem auto-instrumentação; `traceparent` no payload do job; métricas de latência HTTP e de jobs (duração, retentativas, falhas definitivas, profundidade de fila via `getQueueStats`, escolhendo o snapshot mais recente por `capturedOn`). Exportação em lote assíncrona com tempo limite curto; erros de exportação só geram diagnóstico interno.
- Configuração por variáveis validadas com Zod na inicialização: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `OPERATION_HASH_SECRET`, `WEB_ORIGINS`, `PORTFOLIO_ORGANIZATION_ID`, `OTEL_EXPORTER_OTLP_ENDPOINT` (opcional), `SERVICE_VERSION` (padrão: manifesto), `DEPLOYMENT_ENVIRONMENT`. Nada disso versionado.

### Dependências a adicionar (após aprovação)

`fastify`, `@fastify/cors`, `@fastify/rate-limit`, `better-auth`, `drizzle-orm`, `drizzle-kit`, `pg`, `pg-boss`, `pino`, `@opentelemetry/sdk-node` e instrumentações, `zod` (já presente). Versões resolvidas pelo lockfile; justificativas registradas nos guias de cada tema na entrega.

## 7. Testes e TDD

### Ambiente

- Vitest em ambiente Node para `packages/*`, `apps/api` e `apps/worker`; projetos separados de unidade (`*.test.ts`) e integração (`*.int.test.ts`).
- Integração com PostgreSQL real:
  - O setup global conecta pela URL administrativa `TEST_DATABASE_URL` e só cria, clona ou remove bancos cujo nome case com `^portfolio_test_[a-z0-9_]+$`; qualquer outro nome aborta a suíte antes de executar SQL. Nunca usar o banco de desenvolvimento.
  - Cria `portfolio_test_<execução>_template`, executa `pnpm db:migrate` nele, fecha o pool e a instância pg-boss usados, encerra conexões remanescentes ao template (`pg_terminate_backend`) e o marca `ALLOW_CONNECTIONS false`. Só então cada arquivo de teste recebe `CREATE DATABASE portfolio_test_<execução>_<n> TEMPLATE …` próprio, removido ao final; o template é removido no teardown.
- API por `app.inject()`; worker com instância pg-boss real no banco do teste, `supervise` desligado e processamento acionado de forma determinística (`fetch` + handler, ou `work` com espera pelo estado); relógio de teste do pg-boss para agendamento (CA29).
- Better Auth real no banco de teste; criação de usuário e sessão por fixture com e-mail e senha habilitado só no ambiente de teste ([decisão](#13-decisões-aprovadas)).
- Adapters substituíveis: `ContactNotifier` em memória com modo de falha; `JobScheduler` com falha injetável (CA6); exporters de spans e métricas em memória e destino Pino capturável (CA19, CA20, CA26).

### Primeiro teste a falhar

`apps/api/src/contact/submit-contact-message.int.test.ts`:

> "accepts a valid contact message and stores the message, its event and its notify job in one transaction"

`inject({ method: "POST", url: "/v1/contact-messages", headers: { "idempotency-key": <uuid> }, payload: <dados fictícios> })` espera `202 { id, status: "received" }` e depois consulta o banco real esperando a mensagem com esse `id`, um `domain_event` e um job `contact.notify` com `id` igual ao `eventId`. **Falha esperada:** `404` (rota inexistente), com o banco migrado e a aplicação montável. Para chegar a esse ponto, o esqueleto (fábrica do app, setup do banco de teste, migration inicial) é criado só o necessário para que a falha seja pela razão certa.

### Ordem TDD

1. CA1 (acima) → caso de uso + adapters + rota mínimos.
2. CA2/CA3 com teste de unidade do schema e de integração da rota.
3. CA6 (atomicidade) → CA4/CA5 (idempotência e concorrência) → CA7.
4. CA17, CA21 (saúde, migrate, filas) → CA27.
5. CA8, CA8b, CA15 (worker e reentrega) → CA18 → CA29.
6. Unidade de `AccessPolicy` (todas as linhas de `DenyReason`) → CA9, CA10, CA14, CA16, CA28.
7. CA11, CA12 → CA4b, CA4c → CA13 (revogação na execução).
8. CA19, CA20, CA25, CA26 (privacidade, correlação, coletor, cardinalidade) → CA22 (backup) → CA23/CA24 (limites).

## 8. Migração, backup e reversão

- **Geração:** `drizzle-kit generate` produz SQL versionado em `packages/db/migrations`, revisado no PR. Sem `push`. Esquema do Better Auth gerado pela CLI dele para Drizzle e incluído no mesmo conjunto.
- **Aplicação:** `pnpm db:migrate` (explícito, com advisory lock): migrations Drizzle; instalação/migração do schema `pgboss` por uma instância com `migrate: true` parada logo depois; criação/reconciliação de filas e agendamento. API e worker iniciam com `migrate: false` e falham na prontidão se o banco estiver atrás do esperado ou faltar fila.
- **Compatibilidade futura:** expandir → migrar dados → contrair, em releases distintos; nunca remover coluna que a versão anterior ainda lê.
- **Backup antes de migrar:** `pg_dump -Fc` do banco alvo, com o binário da mesma major do servidor (container da imagem fixada). Nesta fatia o ensaio `packages/db/scripts/backup-restore.sh` (CA22) sobe um container PostgreSQL 18 descartável próprio da imagem fixada por digest, em porta efêmera de loopback, usa `pg_dump`/`pg_restore` da própria imagem via rede do container, migra e popula dados sintéticos, restaura em banco novo e compara contagens e hash das migrations. Exige `PORTFOLIO_DOCKER_CONTEXT` explícito e limpa apenas o container e diretório temporários que criou; sem binários no host ou dados reais. O agendamento em produção fica na P3.
- **Restauração:** `pg_restore` em banco novo e vazio, aplicar checagens de contagem e de hash das migrations, só então apontar a aplicação.
- **Bancos locais antigos:** durante a P2 a migration `0000_initial` foi regenerada antes de qualquer release (tabelas `auth`, coluna `operation.result`, índice parcial de auditoria e `FOR SHARE`); um banco local criado por commits anteriores da P2 não é atualizado por `pnpm db:migrate`, porque o hash da 0000 mudou. Recriar o banco local descartável ou aplicar o SQL manualmente conforme a necessidade; nenhum script apaga bancos automaticamente.
- **Reversão:** esta é a primeira migration. Em ambiente sem dados, remover os schemas `app`, `auth` e `pgboss` e voltar ao commit anterior. Com dados, restaurar o backup anterior e reativar o commit anterior. Não há migrations "down"; a reversão de dados é sempre por restauração ensaiada.

## 9. Ambiente local e CI

### Local

Os scripts recebem o contexto Docker por `PORTFOLIO_DOCKER_CONTEXT` e sempre o passam como `docker --context "$PORTFOLIO_DOCKER_CONTEXT"`. Não dependem de `DOCKER_CONTEXT`, porque `DOCKER_HOST` tem precedência sobre ele; a flag explícita tem precedência sobre ambos. Sem a variável, o script falha com instrução, em vez de usar o daemon padrão.

```sh
export PORTFOLIO_DOCKER_CONTEXT=rootless   # nesta máquina; o contexto padrão não tem acesso
docker --context "$PORTFOLIO_DOCKER_CONTEXT" run -d --name portfolio-p2-pg \
  -e POSTGRES_PASSWORD=<local-secret> -p 127.0.0.1::5432 postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5
docker --context "$PORTFOLIO_DOCKER_CONTEXT" port portfolio-p2-pg 5432   # porta efêmera atribuída
```

`DATABASE_URL`/`TEST_DATABASE_URL` em `.env.local` (já ignorado). A porta 5432 do host não é usada; o banco publica só em loopback. `pnpm dev:api` e `pnpm dev:worker` com recarga; `pnpm db:migrate` sempre manual.

### CI

Serviço `postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5` com `pg_isready` como health. Etapas: instalação congelada, lint, formato, tipos, testes de unidade, `pnpm db:migrate` (duas vezes, CA21), checagem de migrations pendentes (`pnpm --filter @portfolio/db db:check`: `drizzle-kit check` e comparação em memória do schema com o último snapshot via `drizzle-kit/api`, sem escrever arquivos nem abrir prompt; renomeações ambíguas exigem migration escrita à mão), testes de integração, ensaio de backup/restauração (`packages/db/scripts/backup-restore.sh`, CA22, exige `PORTFOLIO_DOCKER_CONTEXT` e Docker disponível no runner, sem binários PostgreSQL no host), verificação de Changeset. Sem segredos reais; `BETTER_AUTH_SECRET` e `OPERATION_HASH_SECRET` do job são gerados na execução. O job entra no workflow de produto da P1.

## 10. Fronteira com a P1 e integração

**Arquivos exclusivos da P2:** `apps/api/**`, `apps/worker/**`, `packages/{shared-kernel,access,contact,db,telemetry}/**`, `specs/003-api-worker.md`.

**Arquivos compartilhados que a P2 altera:**

| Arquivo | Alteração prevista |
| --- | --- |
| `pnpm-lock.yaml` | Novas dependências. Nunca mesclar à mão: após rebase, regenerar com `pnpm install` |
| `pnpm-workspace.yaml` | Só se alguma dependência exigir entrada em `allowBuilds`; `apps/*` e `packages/*` já estão reservados |
| `package.json` (raiz) | Scripts `db:migrate`, `dev:api`, `dev:worker`, `test:integration` |
| Configuração raiz de Vitest, ESLint e TypeScript | Incluir os novos projetos e a regra de imports de CA23, sobre a base definida pela P1 |
| Workflow de CI de produto | Job de integração com serviço PostgreSQL |
| `aicontext/INDEX.md` | Linha da Spec 003 (agora) e guias atualizados na entrega |
| `aicontext/{arquitetura,seguranca,testes,observabilidade,infraestrutura,releases}.md`, `aicontext/modulos/contato.md` | Estado implementado, comandos e decisões aprovadas |
| `.changeset/`, `CHANGELOG.md` | Changeset da entrega; changelog gerado pela ferramenta |

**Ordem de integração:**

1. Aprovar esta spec (pode ocorrer em paralelo à P1).
2. Implementar a P2 na worktree, tocando apenas os arquivos exclusivos enquanto a P1 não integrar; mudanças em lockfile e configuração raiz ficam em commits separados no fim da branch.
3. A P1 integra primeiro em `main` (layout, configuração raiz e CI de produto base).
4. A P2 rebaseia sobre a nova `main`, descarta seu lockfile, roda `pnpm install`, reaplica scripts/configuração sobre a base da P1, executa toda a suíte e abre o PR.
5. Se a P1 atrasar, a P2 não integra antes dela sem decisão explícita da sessão principal.
6. Observação da revisão para o marco pós-integração: `scripts/release-version.mts` da P1 copia o changelog apenas do primeiro pacote. Na P2, validar com Changesets reais em vários pacotes que a versão é única e que as notas na raiz ficam completas e determinísticas.

## 11. SemVer e notas

- Funcionalidade compatível ⇒ Changeset `minor` sobre a versão de produto da raiz ([releases](../aicontext/releases.md#contrato-aprovado)). Se a P1 integrar como `0.3.0`, a P2 gera `0.4.0`; o número final é o seguinte ao da `main` no momento do merge.
- Nota prevista (inglês): "Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services."
- Migração do consumidor: nenhuma para a web; operação passa a exigir PostgreSQL, o comando de migração e os segredos `BETTER_AUTH_SECRET` e `OPERATION_HASH_SECRET`.

## 12. Tarefas

1. [x] Aprovar spec, contratos, mudanças no contrato do Contato e decisões.
2. [x] Esqueleto mínimo + primeiro teste falhando (seção 7).
3. [x] Contato público: RF1–RF3, CA1–CA7.
4. [x] Saúde, migração e filas: RF10–RF11, CA17, CA21, CA27.
5. [x] Worker, reentrega e retenção: RF4, RF12, CA8, CA8b, CA15, CA18, CA29.
6. [x] Acesso e Better Auth: RF5, RF8, RF9, CA9, CA10, CA14, CA16, CA28.
7. [x] Eliminação e revogação: RF6–RF7, CA4b, CA4c, CA11–CA13; consumo de `contact.erase` no worker; configuração da API e do worker validada com Zod na inicialização.
8. [x] Telemetria e privacidade: CA19, CA20, CA25, CA26; eventos `error` do pg-boss na API e no worker passam a ser registrados e medidos sem PII, em vez de descartados, com teste.
9. [x] Backup/restauração e limites de import: CA22–CA24.
10. [x] Rebase sobre a P1, lockfile, CI, guias, índice e Changeset.

## 13. Decisões aprovadas

Todas as recomendações foram aprovadas pelo proprietário em 2026-12-20. Registro e alternativas em [decisões](../aicontext/decisoes.md).

| Tema | Decisão |
| --- | --- |
| Login | Better Auth com GitHub OAuth e cadastro fechado: só entra quem tem concessão. Nos testes, usuário e sessão criados pela API do Better Auth com e-mail e senha habilitado apenas no ambiente de teste. |
| Organização | Tabela própria `organization`, um registro criado pelo bootstrap, `PORTFOLIO_ORGANIZATION_ID` nas rotas públicas e concessões próprias em `access_grant`. Plugin `organization` do Better Auth não adotado nesta fatia; reavaliar na spec de colaboração. |
| PostgreSQL | Versão 18, mínimo suportado; imagem fixada por digest em CI e produção. |
| Notificação | Sem provedor externo: o adapter só registra a notificação, sem PII. |
| Limite de envio | `@fastify/rate-limit` em memória por processo: **5 envios a cada 10 minutos por cliente** em `POST /v1/contact-messages`. O endereço do cliente só existe na memória do limitador; não é gravado nem registrado. `trustProxy` desligado até a P3. **Na P3d (2026-12-23):** a contagem passou ao PostgreSQL, compartilhada entre instâncias, sob uma chave derivada do endereço; a memória ficou para `development` e `isolated` sem segredo ([spec 004](004-infraestrutura.md), 6.2). |
| Ação assíncrona e idioma | Eliminação de mensagem por `owner` e `admin`, com escopo por idioma. Contrato do Contato alterado: `locale` obrigatório, `trim` e recusa de campo desconhecido. |
| Retenção | Mensagens só com eliminação manual nesta fatia; operações de envio apagadas em 24 h e na eliminação; retenção da auditoria em spec de privacidade. |
| Pacotes | Cinco pacotes por contexto com escopo `@portfolio/*`: `shared-kernel`, `access`, `contact`, `db`, `telemetry`. |
| CI | Job de integração com serviço PostgreSQL no workflow de produto da P1. |
| Erros | A API devolve só `code` estável em inglês; web e MCP localizam. |
| Versão | Uma única versão de produto para web, API e worker, com o mecanismo de Changesets entregue pela P1. |
| Eventos | Estado, `domain_event` e job pg-boss na mesma transação do efeito, sem relay. |
| Bootstrap (2026-12-21) | `PORTFOLIO_ORGANIZATION_ID` é obrigatório e deve ser um UUID: o mesmo ID da API, validado antes de qualquer escrita (biblioteca e CLI). Repetir com o mesmo ID não duplica organização, usuário nem concessão. Concessão `owner` expirada ou revogada não conta como ativa e é substituída. |
| Múltiplas concessões (2026-12-21) | Avaliar todas as concessões ativas do ator (ignorar revogadas e expiradas). Cada concessão autoriza sozinha a ação e o idioma; atributos nunca são cruzados entre concessões. Os idiomas autorizados são a união das concessões. Registrar de forma determinística qual autorizou: maior papel (`owner` antes de `admin`), depois menor `id` da concessão. Ação que exige idioma sem idioma no recurso é negada (`locale_not_granted`). |
| Operação terminal (2026-12-21) | Antes de qualquer efeito, concessão ou auditoria, o worker bloqueia a operação (`FOR UPDATE`); operação terminal nunca executa o efeito de novo, inclusive após nova concessão e reentrega do job antigo. Tentativas concorrentes executam o efeito uma vez. Ordem de travas: operação → concessão (`FOR SHARE`) → mensagem; revogação concorrente espera a transação do efeito. Bootstrap e revogação travam a organização (`FOR NO KEY UPDATE`) antes da concessão (2026-12-22, [Spec 004](004-infraestrutura.md), P2-OP-02). |
| Replay e I5b (2026-12-21) | A resposta gravada de eliminação é sempre o `202 { operationId, status: "pending" }` original, imutável em replay autorizado. Nova chave para mensagem já eliminada grava essa resposta, conclui a operação como `succeeded` com resultado `already-erased` na mesma transação e não cria job, evento ou auditoria de efeito extras; `GET /v1/admin/operations/{id}` reflete o estado terminal. |
| CA28 e 404 administrativo (2026-12-21) | Sem sessão ⇒ `401`. Outro ator (mesmo sem concessão), outra organização ou operação ausente ⇒ `404 not_found` indistinguível. Só o próprio dono sem concessão ativa ⇒ `403`. Rota administrativa desconhecida, inclusive URL codificada equivalente, responde `404 not_found` com `Cache-Control: no-store` pelo escopo `/v1/admin`; rota pública desconhecida mantém o 404 raiz. |
| Readiness (2026-12-21) | Migrations e existência das filas são verificadas na mesma transação com `statement_timeout`; consulta bloqueada é cancelada no servidor e não acumula. |
| UUIDs e limites (2026-12-21) | UUIDs são canonizados em minúsculas na configuração, bootstrap, rotas, payloads de job e hash de idempotência; replay com caixa diferente devolve a resposta original; o worker deriva o ator da operação persistida. Rota administrativa de eliminação limita corpo a 16 KiB (`413 payload_too_large`, sem efeito); `limit` da listagem é decimal estrito. Métricas de retentativas, falhas definitivas, dead-letter e profundidade de filas usam nomes de fila e estado, sem IDs. |
| Instrumentação manual (2026-12-21) | A telemetria da P2 usa API OpenTelemetry diretamente (tracer, providers, exporters e instrumentos próprios) sem SDK Node nem auto-instrumentação; spans e métricas são criados nos hooks e handlers. |
| Entrypoint da API — evidência complementar, não CA18 (2026-12-21) | `apps/api/test/api-process.int.test.ts` sobe o processo real com configuração de teste, banco efêmero clonado, porta livre de loopback e sem OTLP; exige `/health/live` e `/health/ready` 200, persiste uma mensagem via HTTP e encerra com código 0, stderr vazio, em SIGTERM. O Fastify usa `LogController` com `disableRequestLogging`, sem aviso de depreciação. |

## 14. Referências

[Constituição](../constitution.md) · [Desenvolvimento](../aicontext/desenvolvimento.md) · [Arquitetura](../aicontext/arquitetura.md) · [Decisões](../aicontext/decisoes.md) · [Segurança](../aicontext/seguranca.md) · [Testes](../aicontext/testes.md) · [Observabilidade](../aicontext/observabilidade.md) · [Infraestrutura](../aicontext/infraestrutura.md) · [Releases](../aicontext/releases.md) · [Contato](../aicontext/modulos/contato.md) · [Administrativo](../aicontext/modulos/administrativo.md) · [Spec 001](001-foundation.md) · [Better Auth + Fastify](https://www.better-auth.com/docs/integrations/fastify) · pg-boss: [filas](https://github.com/timgit/pg-boss/blob/master/docs/api/queues.md), [jobs](https://github.com/timgit/pg-boss/blob/master/docs/api/jobs.md), [construtor](https://github.com/timgit/pg-boss/blob/master/docs/api/constructor.md), [agendamento](https://github.com/timgit/pg-boss/blob/master/docs/api/scheduling.md), [adapters de transação](https://github.com/timgit/pg-boss/blob/master/docs/api/adapters.md)
