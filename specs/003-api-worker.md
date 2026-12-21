# 003 — API, autorização e worker

**Proposta — aguardando aprovação.** Nada desta spec está implementado. Ela não autoriza instalação, código, deploy nem troca de DNS. Etapa P2 da [sequência da fundação](001-foundation.md#sequência-após-a-entrega); o número 002 pertence à migração da web (P1).

**Motivo:** a [arquitetura aprovada](../aicontext/arquitetura.md#topologia-aprovada) prevê `apps/api` (Fastify, Better Auth, políticas, Zod, casos de uso) e `apps/worker` (pg-boss), sobre um PostgreSQL com migrations Drizzle e sem Redis ([decisões](../aicontext/decisoes.md)). Esta fatia cria essa base com um único fluxo de negócio completo e verificável.

## 1. Objetivo, escopo e exclusões

**Objetivo:** entregar API e worker executáveis, com autorização contextual, transação de efeito + evento, reentrega segura, revogação efetiva, healthchecks e telemetria, provados por um fluxo real do módulo [Contato](../aicontext/modulos/contato.md).

**Primeira fatia funcional: mensagens de contato.** Justificativa: é o único módulo com schema Zod já documentado; não depende de Scriptum, Morphic nem de conteúdo editorial; exercita entrada pública (sem sessão) e administração autenticada; contém dados pessoais, o que obriga a provar a ausência de PII na telemetria; e permite uma ação destrutiva assíncrona (eliminação) para provar revalidação e revogação na execução.

| Incluído | Excluído (spec futura) |
| --- | --- |
| `apps/api` com Fastify, Zod, Better Auth montado, rotas de contato e de saúde | Formulário de contato na web (P1 e páginas públicas) |
| `apps/worker` com pg-boss, filas `contact.notify` e `contact.erase` | Provedor real de e-mail/notificação (ver [Q5](#q5-provedor-de-notificação-do-contato)) |
| `packages/` com domínio, casos de uso, políticas, persistência e telemetria | MCP remoto do Portfolio; o caso de uso fica pronto para ele |
| Migrations Drizzle explícitas, incluindo tabelas do Better Auth e schema do pg-boss | Gestão de concessões por UI/API (somente comando de bootstrap e repositório) |
| OpenTelemetry + Pino com correlação e redação | Coletor/SigNoz, Dockerfile de produção, Compose da VPS e deploy (P3) |
| Testes com Fastify `inject()` e PostgreSQL real; job de CI com serviço PostgreSQL | Agentes, delegação, Scriptum/Morphic além da v0.1.0 (P4–P6) |
| Ensaio de backup/restauração do banco de teste | Política de backup agendado em produção (P3) |

## 2. Contexto DDD

### Contextos e linguagem

| Contexto | Responsabilidade nesta fatia | Linguagem |
| --- | --- | --- |
| **Contato** | Receber, listar e eliminar mensagens; notificar o proprietário | `ContactMessage`, remetente, recebimento, notificação, eliminação |
| **Acesso** | Identidade (Better Auth), concessões e decisão de política | ator, sessão, concessão (`AccessGrant`), papel, idiomas concedidos, revogação, decisão |
| **Operações** | Idempotência, eventos, auditoria e jobs | operação, chave de idempotência, evento de domínio, entrada de auditoria |

Contato consome Acesso por porta (`AccessPolicy`); nenhum contexto lê tabelas de outro. Identidade (quem é) e autorização (o que pode) são separadas: Better Auth só autentica; a decisão é do contexto Acesso.

### Agregados e invariantes

**`ContactMessage`** (raiz): `id`, `organizationId`, `locale` (`en` | `pt-BR`), `name`, `email`, `message`, `receivedAt`, `erasedAt`.

- I1. `name` 2–100, `email` válido, `message` 10–2.000 caracteres, após `trim`, limites inclusivos ([schema](../aicontext/modulos/contato.md)). Validação idêntica no cliente e no servidor por schema compartilhado.
- I2. Uma mensagem pertence a exatamente uma organização; nenhuma leitura ou efeito cruza organizações, mesmo com IDs iguais.
- I3. Eliminada (`erasedAt` preenchido) ⇒ `name`, `email` e `message` nulos; a eliminação é irreversível e idempotente; só gera um evento `ContactMessageErased`.
- I4. Uma mensagem eliminada não aparece em listagens nem é notificada.

**`Operation`** (idempotência): `organizationId`, `actorKey`, `action`, `resourceType`, `resourceId`, `idempotencyKey`, `requestHash`, `status` (`pending` | `succeeded` | `denied` | `failed`), `result`.

- I5. Única por (`organizationId`, `actorKey`, `action`, `idempotencyKey`) ([arquitetura](../aicontext/arquitetura.md#concorrência-e-publicação)). `actorKey` é `user:<id>` para sessão e `anonymous` para envio público. `requestHash` é SHA-256 do JSON canônico (chaves ordenadas) de `{ method, route, resourceType, resourceId, body }`, em que `route` é o modelo normalizado (`/v1/admin/contact-messages/{id}/erasure`), `resourceId` é o recurso-alvo (nulo no envio público, cujo recurso ainda não existe) e `body` é o corpo já validado e normalizado pelo schema. Mesmo hash ⇒ reaproveita o resultado; hash diferente ⇒ `409 idempotency_conflict` sem criar operação, evento ou job; nova intenção ⇒ nova chave. Logo, a mesma chave aplicada a outro recurso nunca reaproveita o resultado anterior.
- I5a. Dimensões da regra da arquitetura no Contato: **organização**, **ator**, **ação** e **recurso** compõem a chave e o hash. **Idioma** entra pelo recurso: no envio público, `locale` está no corpo; na eliminação, o idioma é atributo imutável da mensagem identificada por `resourceId`. **Revisão** não se aplica: mensagens de contato não têm revisões, só o estado `active` → `erased`. **Versão do agente** não se aplica: a P2 não tem agentes nem delegação (atores apenas `anonymous`, `user` e `system`); a spec que introduzir agentes deve acrescentá-la à chave.
- I5b. Outra chave para um recurso já eliminado cria nova operação, concluída como `succeeded` com resultado `already-erased`, sem evento, job de efeito ou auditoria de efeito adicionais (I3).

**`AccessGrant`**: `organizationId`, `userId`, `role`, `locales` (lista ou todos), `expiresAt`, `revokedAt`.

- I6. Negar por padrão. Pertencer à organização não concede nada; só uma concessão ativa (não revogada, não expirada) concede ([segurança](../aicontext/seguranca.md#política-inicial)).
- I7. A decisão é tomada no momento do efeito, na mesma transação que o grava, lendo a concessão com bloqueio compartilhado; uma revogação confirmada antes impede o efeito, e uma revogação concorrente espera o efeito terminar.

**Efeitos e eventos:** todo efeito de negócio grava, na mesma transação, o estado, o evento de domínio, o job correspondente e (para atores autenticados) a auditoria. Falha em qualquer parte desfaz tudo. Uma recusa não grava efeito; grava apenas auditoria da decisão.

## 3. Requisitos

### Funcionais

- **RF1** Receber mensagem pública em `POST /v1/contact-messages`, validar com Zod, exigir `Idempotency-Key`, persistir mensagem + `ContactMessageReceived` + job `contact.notify` atomicamente e responder `202`.
- **RF2** Reenvio equivalente com a mesma chave devolve o mesmo resultado sem nova mensagem; payload diferente com a mesma chave devolve `409`.
- **RF3** Limitar envios por cliente conforme [Q6](#q6-limite-de-envio-sem-redis) e devolver `429` com `Retry-After`.
- **RF4** O worker consome `contact.notify`, chama a porta `ContactNotifier` e registra a notificação uma única vez por mensagem; reentrega não duplica o registro.
- **RF5** Listar mensagens em `GET /v1/admin/contact-messages`, somente para ator autenticado com concessão ativa, restrita à organização e aos idiomas concedidos (ver [Q7](#q7-ação-assíncrona-e-escopo-por-idioma)).
- **RF6** Solicitar eliminação em `POST /v1/admin/contact-messages/{id}/erasure` com confirmação explícita; grava operação `pending`, evento e job `contact.erase` atomicamente; responde `202`.
- **RF7** O worker executa `contact.erase` reavaliando a política com as concessões atuais; se revogada, expirada ou sem idioma, conclui a operação como `denied` sem eliminar.
- **RF8** Consultar o estado de uma operação própria em `GET /v1/admin/operations/{id}`.
- **RF9** Better Auth montado em `/auth/*` (caminho em [Q4](#q4-onde-a-api-roda-em-produção)); sessão revogada deixa de autenticar na requisição seguinte.
- **RF10** Healthchecks de vida e prontidão em API e worker.
- **RF11** Comando explícito para aplicar migrations (Drizzle + pg-boss) e comando de bootstrap da concessão `owner` (ver [Q2](#q2-organização-única-inicial)).

### Não funcionais

- **RNF1** Casos de uso em `packages/` sem import de Fastify, Drizzle, pg-boss, Better Auth ou SDK de telemetria; regra verificada por lint.
- **RNF2** Nenhum nome, e-mail, conteúdo, cookie, cabeçalho `Authorization`, corpo de requisição ou IP bruto em logs, atributos de span ou métricas.
- **RNF3** Logs Pino estruturados com `trace_id`, `span_id`, `service.name`, `service.version` e `deployment.environment`; trace propagado de HTTP para job e worker.
- **RNF4** Métricas sem alta cardinalidade: rota normalizada, nunca IDs, slugs ou URL bruta.
- **RNF5** Falha do coletor OTLP não bloqueia requisições nem jobs; sem endpoint configurado, a exportação fica desligada.
- **RNF6** API e worker não aplicam migrations ao iniciar; recusam prontidão se o banco estiver atrás da versão esperada.
- **RNF7** Sem Redis. Fila, idempotência e limites usam PostgreSQL ou memória do processo.
- **RNF8** Corpo máximo de 16 KiB nas rotas de contato; `Cache-Control: no-store` em respostas administrativas.
- **RNF9** Requisições administrativas que alteram estado exigem `Origin` na lista permitida (proteção CSRF além de `SameSite`).

## 4. Critérios de aceite

Todos verificados por teste automatizado, salvo indicação. "Banco real" = PostgreSQL do ambiente de teste, nunca mock.

| ID | Critério | Teste |
| --- | --- | --- |
| CA1 | Payload válido ⇒ `202`, uma linha em `contact_message`, um `domain_event` `contact.message-received` e um job `contact.notify` com o mesmo `eventId` | `inject()` + banco real |
| CA2 | Limites inclusivos: `name` com 2 e 100, `message` com 10 e 2.000 aceitos; 1/101 e 9/2.001 recusados com `400` e o campo no erro; nada gravado | `inject()` + banco real |
| CA3 | E-mail inválido, campo extra, `locale` fora de `en`/`pt-BR`, JSON malformado e corpo > 16 KiB recusados sem efeito | `inject()` |
| CA4 | Mesmo `Idempotency-Key` e mesmo payload ⇒ mesma resposta, `Idempotent-Replayed: true`, uma mensagem; payload diferente ⇒ `409 idempotency_conflict` | `inject()` + banco real |
| CA4b | Admin elimina X com `Idempotency-Key` K (`202`) e depois pede a eliminação de Y com a mesma K e corpo idêntico ⇒ `409 idempotency_conflict`, nunca o `operationId` de X; Y fica sem operação, evento ou job e com os dados intactos; X segue com uma única operação | `inject()` + banco real |
| CA5 | Dez envios concorrentes com a mesma chave ⇒ exatamente uma mensagem, um evento, um job | banco real, concorrência |
| CA6 | Falha forçada ao enfileirar o job após gravar a mensagem ⇒ rollback: nenhuma mensagem, evento ou job | banco real com adapter que falha |
| CA7 | Acima do limite de envio ⇒ `429` com `Retry-After`; sem efeito | `inject()` |
| CA8 | Worker processa `contact.notify` ⇒ notificador chamado, uma linha em `contact_notification`; o mesmo job entregue de novo (incluindo após falha simulada entre o notificador e o commit) não cria segunda linha | banco real + pg-boss |
| CA9 | Listagem sem sessão ⇒ `401`; com sessão e sem concessão ⇒ `403`; com concessão `admin` só em `pt-BR` ⇒ apenas mensagens `pt-BR` | `inject()` + Better Auth + banco real |
| CA10 | Duas organizações com mensagens de mesmo ID lógico: o ator de A nunca lista nem elimina as de B; eliminar recurso de B ⇒ `404` | `inject()` + banco real |
| CA11 | Eliminação sem `confirm: true` ⇒ `400 confirmation_required`, sem efeito | `inject()` |
| CA12 | Eliminação autorizada ⇒ `202` com `operationId`; após o worker: campos pessoais nulos, `erasedAt` preenchido, um evento `contact.message-erased`, operação `succeeded` | banco real + pg-boss |
| CA13 | Concessão revogada entre o pedido (`202`) e a execução ⇒ operação `denied`, mensagem intacta, auditoria `denied` com motivo `grant_revoked`, job concluído sem retentativa | banco real + pg-boss |
| CA14 | Sessão revogada no Better Auth ⇒ próxima requisição administrativa `401` | `inject()` + Better Auth |
| CA15 | Reentrega de `contact.erase` já concluído ⇒ nenhum evento ou auditoria extra | banco real + pg-boss |
| CA16 | `POST` administrativo com `Origin` não permitido ⇒ `403`, sem efeito | `inject()` |
| CA17 | `/health/live` responde `200` sem tocar no banco; `/health/ready` `200` com banco e migrations em dia, `503` com banco indisponível ou migration pendente; corpo sem detalhes internos | `inject()` + banco real |
| CA18 | Worker expõe vida/prontidão equivalentes (pg-boss iniciado e banco acessível) | teste de processo |
| CA19 | Logs capturados de todos os testes de contato não contêm nome, e-mail nem mensagem fictícios usados; cookies e `authorization` redigidos | captura de log |
| CA20 | Log da requisição e span exportado (exporter em memória) compartilham `trace_id`; o span do worker pertence ao mesmo trace do `POST`; recursos com `service.version` igual ao manifesto | exporter em memória |
| CA21 | `pnpm db:migrate` em banco vazio cria todos os schemas; segunda execução não altera nada; `drizzle-kit check`/geração não produz diff | CI |
| CA22 | Ensaio de backup: dump do banco de teste migrado e populado, restauração em banco novo, mesmas contagens e mesmo hash de migrations | script em CI |
| CA23 | Lint falha se `packages/contact` ou `packages/access` importarem framework, ORM, fila, Better Auth ou telemetria | lint |
| CA24 | Os casos de uso de RF1 e RF6 são os mesmos chamados pela rota e pelo worker; nenhuma rota ou handler acessa tabelas diretamente | lint de imports + revisão |

## 5. Contratos

### HTTP

Prefixo `/v1`. Erros sempre como:

```json
{ "error": { "code": "validation_failed", "fields": [{ "path": "message", "code": "too_small" }] } }
```

`code` é estável e em inglês; textos localizados ficam com o consumidor (ver [Q12](#q12-mensagens-de-erro-localizadas)). Nunca refletir valores enviados no erro.

| Método e rota | Autenticação | Entrada | Respostas |
| --- | --- | --- | --- |
| `POST /v1/contact-messages` | Pública | Cabeçalho `Idempotency-Key` (UUID). Corpo `{ name, email, message, locale }` | `202 { id, status: "received" }`; `400 validation_failed`; `409 idempotency_conflict`; `413`; `415`; `429 rate_limited` + `Retry-After`; `503 unavailable` |
| `GET /v1/admin/contact-messages?limit&cursor` | Sessão | `limit` 1–50 (padrão 20); `cursor` opaco | `200 { items: [{ id, locale, name, email, message, receivedAt }], nextCursor }`; `401`; `403` |
| `POST /v1/admin/contact-messages/{id}/erasure` | Sessão + `Origin` | `Idempotency-Key`; corpo `{ confirm: true }` | `202 { operationId, status: "pending" }`; `400 confirmation_required`; `401`; `403`; `404`; `409` |
| `GET /v1/admin/operations/{id}` | Sessão | — | `200 { id, action, status, completedAt }`; `404` para operação de outro ator/organização |
| `GET\|POST /auth/*` | Better Auth | Conforme Better Auth | Conforme Better Auth |
| `GET /health/live`, `GET /health/ready` | Nenhuma; expor só na rede interna/proxy | — | `200 { status: "ok", version }`; `503 { status: "unavailable", version }` |

O campo `locale` é uma extensão do schema documentado do Contato (três campos) e precisa de aprovação. Recurso de outra organização responde `404` (não revela existência); mesma organização sem permissão responde `403`.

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
  operationId: string | null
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

### Jobs (pg-boss)

| Fila | Dados | Chave e política | Retentativa |
| --- | --- | --- | --- |
| `contact.notify` | `{ eventId, organizationId, messageId, traceparent }` | `id` do job = `eventId` | 5 tentativas, backoff exponencial; depois fila morta `contact.notify.dead` |
| `contact.erase` | `{ operationId, organizationId, messageId, requestedBy, traceparent }` | `id` do job = `operationId` | 3 tentativas para erro técnico; decisão `denied` conclui sem retentar |

Jobs enviados com `db` da transação Drizzle ([adapter](https://github.com/timgit/pg-boss/blob/master/docs/api/adapters.md)). O efeito persistido do worker é protegido por restrição única ou condição no banco, não pelo estado do job.

### Portas

```ts
interface ContactMessageRepository {
  insert(message: NewContactMessage): Promise<void>
  findForErasure(organizationId: string, id: string): Promise<ContactMessageRef | null>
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
    action: "contact-message.submit" | "contact-message.read" | "contact-message.erase"
    resource: { type: "contact-message"; organizationId: string; id?: string; locale?: Locale; state?: "active" | "erased" }
  }): Promise<{ allowed: true; grantId: string | null } | { allowed: false; reason: DenyReason }>
}

interface OperationStore {
  // key = { organizationId, actorKey, action, idempotencyKey }; requestHash conforme I5 (inclui recurso)
  begin(key: OperationKey, target: { resourceType: string; resourceId: string | null }, requestHash: string): Promise<{ kind: "new"; id: string } | { kind: "replay"; result: unknown } | { kind: "conflict" }>
  complete(id: string, status: "succeeded" | "denied" | "failed", result: unknown): Promise<void>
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

`DenyReason`: `unauthenticated` | `no_grant` | `grant_revoked` | `grant_expired` | `locale_not_granted` | `organization_mismatch` | `invalid_state`.

### Matriz de política inicial (proposta)

| Ação | Quem | Organização | Idioma | Estado |
| --- | --- | --- | --- | --- |
| `contact-message.submit` | Qualquer ator, inclusive anônimo | Organização configurada e ativa | `en` ou `pt-BR` | — |
| `contact-message.read` | Concessão ativa `owner` ou `admin` | Igual à do recurso | `owner`: todos; `admin`: concedidos | `active` |
| `contact-message.erase` | Concessão ativa `owner` ou `admin` | Igual à do recurso | `owner`: todos; `admin`: concedidos | `active` (eliminada ⇒ sucesso idempotente sem efeito) |

## 6. Plano técnico

### Unidades

| Caminho | Conteúdo | Depende de |
| --- | --- | --- |
| `packages/shared-kernel` | IDs, `Actor`, `Locale`, `DomainEvent`, erros, portas transversais (`UnitOfWork`, `Clock`, `EventOutbox`, `JobScheduler`, `AuditLog`, `OperationStore`) | Zod |
| `packages/access` | `AccessPolicy` pura sobre `AccessGrant`, portas de concessão | shared-kernel |
| `packages/contact` | Schema Zod compartilhado (exportado também para a web), agregado, casos de uso `submitContactMessage`, `listContactMessages`, `requestContactMessageErasure`, `eraseContactMessage`, `notifyContactMessage` | shared-kernel, access |
| `packages/db` | Schema Drizzle (`app`, `auth`), migrations SQL, adapters das portas, `UnitOfWork`, comando de migração (Drizzle + pg-boss), bootstrap da concessão | drizzle-orm, pg, pg-boss |
| `packages/telemetry` | Bootstrap OpenTelemetry Node (OTLP opcional), opções Pino com redação e mixin de trace/versão, propagação `traceparent` em jobs | OpenTelemetry, Pino |
| `apps/api` | Fastify, plugins (CORS, limite, Origin, sessão), rotas finas que chamam casos de uso, Better Auth, saúde | todos os pacotes |
| `apps/worker` | pg-boss com `migrate: false`, handlers finos, servidor HTTP interno mínimo de saúde | todos os pacotes |

Nomes e escopo npm (`@portfolio/*`) seguem a convenção que a P1 fixar para o workspace ([Q9](#q9-layout-e-nomes-dos-pacotes)).

### Escolhas técnicas propostas

- Driver `pg` (node-postgres) com Drizzle `node-postgres`; um pool por processo. pg-boss usa o mesmo driver e aceita a transação via `fromDrizzle`.
- Schemas PostgreSQL: `app` (domínio e operações), `auth` (Better Auth, via adapter Drizzle) e `pgboss` (fila). Tabelas: `organization`, `access_grant`, `contact_message`, `contact_notification` (único por mensagem), `operation`, `domain_event`, `audit_entry`.
- Outbox: `domain_event` é o registro durável; o job pg-boss é gravado na mesma transação. Sem processo de relay nesta fatia ([Q13](#q13-outbox-e-transporte-de-eventos)).
- Políticas: concessões próprias em `access_grant`; Better Auth apenas para usuário e sessão ([Q2](#q2-organização-única-inicial)).
- Revalidação: o caso de uso lê a concessão com `FOR SHARE` na transação do efeito (I7). O worker de eliminação usa transação própria e conclui o job com `db` da mesma transação.
- Worker notificador: confere `contact_notification`; se ausente, chama `ContactNotifier` fora da transação e então grava `recordOnce` + conclusão do job na mesma transação. Chamada externa pode repetir; registro persistido não.
- Telemetria: `@opentelemetry/sdk-node` com instrumentação HTTP, Fastify, `pg` e Pino; `traceparent` no payload do job; métricas de latência HTTP e de jobs (duração, retentativas, falhas definitivas, profundidade de fila via `getQueueStats`).
- Configuração por variáveis validadas com Zod na inicialização: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `WEB_ORIGINS`, `PORTFOLIO_ORGANIZATION_ID`, `OTEL_EXPORTER_OTLP_ENDPOINT` (opcional), `SERVICE_VERSION` (padrão: manifesto), `DEPLOYMENT_ENVIRONMENT`. Nada disso versionado.

### Dependências a adicionar (após aprovação)

`fastify`, `@fastify/cors`, `@fastify/rate-limit` (se [Q6](#q6-limite-de-envio-sem-redis) aprovar memória), `better-auth`, `drizzle-orm`, `drizzle-kit`, `pg`, `pg-boss`, `pino`, `@opentelemetry/sdk-node` e instrumentações, `zod` (já presente). Versões resolvidas pelo lockfile; justificativas registradas nos guias de cada tema na entrega.

## 7. Testes e TDD

### Ambiente

- Vitest em ambiente Node para `packages/*`, `apps/api` e `apps/worker`; projetos separados de unidade (`*.test.ts`) e integração (`*.int.test.ts`).
- Integração com PostgreSQL real: o setup global cria um banco exclusivo `portfolio_test_<execução>`, aplica migrations uma vez e usa-o como template; cada arquivo recebe `CREATE DATABASE … TEMPLATE …` próprio e o remove ao final. Nunca usar o banco de desenvolvimento.
- API por `app.inject()`; worker com instância pg-boss real no banco do teste, `supervise` desligado e processamento acionado de forma determinística (`fetch` + handler, ou `work` com espera pelo estado).
- Better Auth real no banco de teste; criação de usuário e sessão por fixture conforme o provedor aprovado em [Q1](#q1-provedores-de-login-do-better-auth).
- Adapters substituíveis: `ContactNotifier` em memória com modo de falha; `JobScheduler` com falha injetável (CA6); exporter de spans em memória e destino Pino capturável (CA19–CA20).

### Primeiro teste a falhar

`apps/api/src/contact/submit-contact-message.int.test.ts`:

> "accepts a valid contact message and stores the message, its event and its notify job in one transaction"

`inject({ method: "POST", url: "/v1/contact-messages", headers: { "idempotency-key": <uuid> }, payload: <dados fictícios> })` espera `202` e depois consulta o banco real esperando uma mensagem, um `domain_event` e um job `contact.notify` com `id` igual ao `eventId`. **Falha esperada:** `404` (rota inexistente), com o banco migrado e a aplicação montável. Para chegar a esse ponto, o esqueleto (fábrica do app, setup do banco de teste, migration inicial) é criado só o necessário para que a falha seja pela razão certa.

### Ordem TDD

1. CA1 (acima) → caso de uso + adapters + rota mínimos.
2. CA2/CA3 com teste de unidade do schema e de integração da rota.
3. CA6 (atomicidade) → CA4/CA5 (idempotência e concorrência) → CA7.
4. CA17 (saúde da API) e CA21 (migrate idempotente).
5. CA8 e CA15 (reentrega no worker) → CA18.
6. Unidade de `AccessPolicy` (todas as linhas de `DenyReason`) → CA9, CA10, CA14, CA16.
7. CA11, CA12 → CA4b (mesma chave em outro recurso) → CA13 (revogação na execução).
8. CA19, CA20 (privacidade e correlação) → CA22 (backup) → CA23/CA24 (limites).

## 8. Migração, backup e reversão

- **Geração:** `drizzle-kit generate` produz SQL versionado em `packages/db/migrations`, revisado no PR. Sem `push`. Esquema do Better Auth gerado pela CLI dele para Drizzle e incluído no mesmo conjunto.
- **Aplicação:** `pnpm db:migrate` (explícito, com advisory lock): migrations Drizzle e, em seguida, instalação/migração do schema `pgboss` por uma instância com `migrate: true` que é parada logo depois. API e worker iniciam com `migrate: false` e falham na prontidão se o banco estiver atrás do esperado.
- **Compatibilidade futura:** expandir → migrar dados → contrair, em releases distintos; nunca remover coluna que a versão anterior ainda lê.
- **Backup antes de migrar:** `pg_dump -Fc` do banco alvo, com o binário da mesma major do servidor (container da imagem fixada). Nesta fatia o ensaio roda sobre o banco de teste (CA22); o agendamento em produção fica na P3.
- **Restauração:** `pg_restore` em banco novo e vazio, aplicar checagens de contagem e de hash das migrations, só então apontar a aplicação.
- **Reversão:** esta é a primeira migration. Em ambiente sem dados, remover os schemas `app`, `auth` e `pgboss` e voltar ao commit anterior. Com dados, restaurar o backup anterior e reativar a imagem/commit anterior. Não há migrations "down"; a reversão de dados é sempre por restauração ensaiada.

## 9. Ambiente local e CI

### Local

```sh
docker --context rootless run -d --name portfolio-p2-pg \
  -e POSTGRES_PASSWORD=<local-secret> -p 127.0.0.1::5432 postgres:<versão-de-Q3>
docker --context rootless port portfolio-p2-pg 5432   # porta efêmera atribuída
```

`DATABASE_URL`/`TEST_DATABASE_URL` em `.env.local` (já ignorado). O contexto Docker não é fixado no código: scripts leem `DOCKER_CONTEXT`. A porta 5432 do host não é usada. `pnpm dev:api` e `pnpm dev:worker` com recarga; `pnpm db:migrate` sempre manual.

### CI

Serviço `postgres:<versão-de-Q3>` com `pg_isready` como health. Etapas: instalação congelada, lint, formato, tipos, testes de unidade, `pnpm db:migrate` (duas vezes, CA21), checagem de diff do Drizzle, testes de integração, ensaio de backup/restauração (CA22). Sem segredos reais; o `BETTER_AUTH_SECRET` do job é gerado na execução. Onde o job fica está em [Q10](#q10-onde-fica-o-job-de-ci).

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
| `CHANGELOG.md`, `.changeset/` | Nota da versão |

**Ordem de integração proposta:**

1. Aprovar esta spec (pode ocorrer em paralelo à P1).
2. Implementar a P2 na worktree, tocando apenas os arquivos exclusivos enquanto a P1 não integrar; mudanças em lockfile e configuração raiz ficam em commits separados no fim da branch.
3. A P1 integra primeiro em `main` (layout, configuração raiz e CI de produto base).
4. A P2 rebaseia sobre a nova `main`, descarta seu lockfile, roda `pnpm install`, reaplica scripts/configuração sobre a base da P1, executa toda a suíte e abre o PR.
5. Se a P1 atrasar, a P2 não integra antes dela sem decisão explícita da sessão principal.

## 11. SemVer e notas

- Funcionalidade compatível ⇒ `minor`. Se a P1 integrar como `0.3.0`, a P2 gera `0.4.0`; o número final é o seguinte ao da `main` no momento do merge ([Q11](#q11-versionamento-e-changesets)).
- Nota prevista (inglês): "Added the API and background worker with the contact message flow, contextual access policies, idempotent operations, health checks and correlated telemetry. Requires `pnpm db:migrate` before starting the new services."
- Migração do consumidor: nenhuma para a web; operação passa a exigir PostgreSQL e o comando de migração.

## 12. Tarefas

1. [ ] Aprovar spec, contratos e respostas às dúvidas Q1–Q13.
2. [ ] Esqueleto mínimo + primeiro teste falhando (seção 7).
3. [ ] Contato público: RF1–RF3, CA1–CA7.
4. [ ] Saúde e migração: RF10–RF11, CA17, CA21.
5. [ ] Worker e reentrega: RF4, CA8, CA15, CA18.
6. [ ] Acesso e Better Auth: RF5, RF9, CA9, CA10, CA14, CA16.
7. [ ] Eliminação e revogação: RF6–RF8, CA4b, CA11–CA13.
8. [ ] Telemetria e privacidade: CA19, CA20.
9. [ ] Backup/restauração e limites de import: CA22–CA24.
10. [ ] Rebase sobre a P1, lockfile, CI, guias, índice, Changeset e notas.

## 13. Dúvidas para aprovação

Nenhuma está decidida. Recomendações são propostas.

### Q1. Provedores de login do Better Auth

Opções: (a) GitHub OAuth; (b) e-mail e senha; (c) link mágico/OTP por e-mail; (d) passkey. **Impacto:** (b) e (c) exigem envio de e-mail e políticas de senha/recuperação; (a) depende de app OAuth e de URL pública de callback; todas definem a fixture dos testes. **Recomendação:** (a) GitHub OAuth com cadastro fechado (só usuários com concessão entram) para o owner; nos testes, criar usuário e sessão pela API do Better Auth com e-mail e senha habilitado somente no ambiente de teste. Reavaliar (c) na spec de comunidade.

### Q2. Organização única inicial

Opções: (a) tabela própria `organization` com um registro criado pelo bootstrap e `PORTFOLIO_ORGANIZATION_ID` para rotas públicas; (b) plugin `organization` do Better Auth como fonte de organizações e membros. **Impacto:** (b) acopla organização à biblioteca de identidade e mistura pertencimento com permissão, o que [segurança](../aicontext/seguranca.md) proíbe como concessão; (a) exige migrar se o plugin for adotado depois. **Recomendação:** (a), com `organization_id` em todas as tabelas de domínio desde já e concessões próprias.

### Q3. Versão suportada do PostgreSQL

Opções: 17 ou 18 (a imagem `postgres:18-alpine` já está disponível no Docker rootless local). **Impacto:** define imagem local, serviço de CI, binários de backup e futura VPS; pg-boss usa `transaction_timeout` a partir da 17. **Recomendação:** PostgreSQL 18, imagem fixada por digest em CI e produção; mínimo suportado declarado = 18.

### Q4. Onde a API roda em produção

Opções: (a) nenhuma produção na P2: só local e CI, deploy na P3 com a VPS; (b) API e worker na VPS já na P2, em subdomínio (ex.: `api.` do domínio), com a web ainda na Vercel; (c) API serverless junto à Vercel. **Impacto:** (b) antecipa Nginx, TLS, segredos, backup e telemetria de produção e exige CORS e cookies entre subdomínios; (c) contraria worker contínuo e pg-boss. D-001/D-004 não definem política de deploy futura. **Recomendação:** (a). Manter `/auth/*` e `/v1/*` independentes de host e decidir domínio, cookies e CORS na P3.

### Q5. Provedor de notificação do contato

Opções: (a) nenhum provedor na P2: adapter que só registra a notificação, sem PII; (b) provedor transacional de e-mail (ex.: Resend, SES); (c) SMTP próprio. **Impacto:** (b)/(c) trazem credenciais, conteúdo com PII em terceiros e política de reenvio. **Recomendação:** (a); a mensagem fica visível na listagem administrativa. Provedor real em spec própria.

### Q6. Limite de envio sem Redis

Opções: (a) `@fastify/rate-limit` em memória por processo (ex.: 5 envios/10 min por cliente); (b) contador em PostgreSQL com chave HMAC do IP; (c) apenas honeypot/captcha. **Impacto:** (a) não vale entre réplicas e zera ao reiniciar; (b) adiciona escrita por requisição e retenção de hash; (c) depende de terceiro ou da UI. **Recomendação:** (a) enquanto houver uma única instância, sem guardar IP; registrar o limite em [Contato](../aicontext/modulos/contato.md). Valores exatos a aprovar.

### Q7. Ação assíncrona e escopo por idioma

A prova de revogação precisa de uma ação pedida por um ator e executada depois. Opções: (a) eliminação da mensagem (destrutiva, com confirmação; útil para privacidade); (b) arquivamento agendado; (c) adiar revogação para a spec editorial. Também: aplicar idioma concedido às mensagens de contato (`admin` só vê/elimina os idiomas concedidos) ou tratar contato como independente de idioma. **Impacto:** (c) deixa a P2 sem provar critério exigido; sem escopo por idioma, a dimensão de idioma da política não é testada. **Recomendação:** (a) para `owner` e `admin`, com escopo por idioma, e `locale` como campo obrigatório do envio (extensão do schema).

### Q8. Retenção de mensagens de contato

Opções: sem prazo; eliminação automática após N dias (ex.: 180) por job agendado; somente manual. **Impacto:** dados pessoais armazenados indefinidamente vs. mais um job. **Recomendação:** nesta fatia só eliminação manual (RF6); prazo automático em spec de privacidade, com o mesmo caso de uso.

### Q9. Layout e nomes dos pacotes

Depende da convenção da P1. Opções: cinco pacotes por contexto (proposta) ou menos pacotes (ex.: `packages/core` + `packages/db`). **Impacto:** granularidade de dependências e regra de imports (CA23). **Recomendação:** os cinco pacotes da seção 6, com o escopo npm definido pela P1.

### Q10. Onde fica o job de CI

Opções: (a) job adicional no workflow de produto da P1; (b) workflow próprio para backend. **Impacto:** (a) gera conflito apenas no rebase e mantém uma única verificação obrigatória; (b) evita conflito mas divide os checks. **Recomendação:** (a), aplicado após a P1 integrar.

### Q11. Versionamento e Changesets

Opções: (a) uma versão de produto compartilhada por web, API e worker (grupo fixo); (b) versão independente por app. Também: quem configura Changesets (P1, P2 ou P3). **Impacto:** imagens, notas e `/admin/releases`. **Recomendação:** (a); se a P1 não configurar Changesets, a P2 atualiza `CHANGELOG.md` manualmente como na fundação e a automação fica na P3.

### Q12. Mensagens de erro localizadas

Opções: (a) API devolve só `code` estável; web e MCP localizam; (b) API também devolve texto pelo `Accept-Language`. **Impacto:** (b) duplica catálogos no servidor. **Recomendação:** (a).

### Q13. Outbox e transporte de eventos

Opções: (a) `domain_event` + job pg-boss gravados na mesma transação (proposta); (b) somente job pg-boss; (c) `domain_event` + relay que publica jobs. **Impacto:** (b) perde o histórico quando a retenção do pg-boss apaga jobs; (c) adiciona processo e latência. **Recomendação:** (a).

## 14. Referências

[Constituição](../constitution.md) · [Desenvolvimento](../aicontext/desenvolvimento.md) · [Arquitetura](../aicontext/arquitetura.md) · [Decisões](../aicontext/decisoes.md) · [Segurança](../aicontext/seguranca.md) · [Testes](../aicontext/testes.md) · [Observabilidade](../aicontext/observabilidade.md) · [Infraestrutura](../aicontext/infraestrutura.md) · [Releases](../aicontext/releases.md) · [Contato](../aicontext/modulos/contato.md) · [Administrativo](../aicontext/modulos/administrativo.md) · [Spec 001](001-foundation.md) · [Better Auth + Fastify](https://www.better-auth.com/docs/integrations/fastify) · [pg-boss: adapters de transação](https://github.com/timgit/pg-boss/blob/master/docs/api/adapters.md)
