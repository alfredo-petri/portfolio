# Observabilidade desde o primeiro serviço

**Destino:** OpenTelemetry via OTLP para SigNoz self-hosted. Pino estruturado em Fastify. Implementar junto aos processos, não apenas no lançamento. A web tem [exceção até a P3](decisoes.md#2026-12-20--web-em-astro-e-exceções-transitórias-até-a-p3): versão e SHA no HTML e medição de laboratório. A fundação documental não instala coletores nem serviços na VPS.

**Implementado na P2 (Spec 003):** API e worker usam `@portfolio/telemetry` com Pino (base `service.name`, `service.version`, `deployment.environment`; redação de `authorization`/`cookie`) e OpenTelemetry. Logs de requisição trazem `trace_id`/`span_id`; o `traceparent` viaja no job até o worker. Spans exportados removem endereços/IP e URLs brutas; métricas usam método, rota normalizada (`{id}`), status e fila, sem IDs nem cliente. Com `OTEL_EXPORTER_OTLP_ENDPOINT` definido, exportação OTLP em lote com tempo limite curto; sem a variável, nenhum exporter de rede é criado. Falha do coletor não bloqueia requisições nem jobs; eventos `error` do pg-boss são registrados. A implementação usa a API OpenTelemetry diretamente (tracer, providers, exporters e instrumentos próprios), sem SDK Node nem auto-instrumentação, com `@opentelemetry/api@1.10.0`, `core`, `resources`, `sdk-trace` e `sdk-metrics` na linha 3.2.0, exporters OTLP `0.303.0` e Pino `10.4.0`; os peers ficam alinhados ao `api >=1.10.0 <1.11.0`. Métricas de fila usam `getQueueStats` escolhendo o snapshot mais recente por `capturedOn`, sem assumir a ordem do histórico, e nomes de fila/estado sem IDs. O coletor/SigNoz continua fora da fundação e será instalado na P3.

| Origem | Sinais necessários |
| --- | --- |
| Astro e navegador | Disponibilidade, falhas JS, LCP, INP, CLS, rota normalizada e versão. Lighthouse no laboratório, Web Vitals reais no navegador. |
| Fastify e MCP | Latência p50/p95/p99, erros, tráfego, event loop, recusas agregadas e correlação de requisição. |
| Worker e modelos | Duração, fila, concorrência, retentativas, falhas definitivas, tokens de entrada/saída, custo por agente/modelo e orçamento. |
| PostgreSQL e VPS | Latência de consultas, pool, migrations, CPU, RAM, disco, containers, reinícios, TLS e backups. |

Propagar trace entre HTTP, job e worker. Associar `service.name`, `service.version`, ambiente e release. Não usar slugs, IDs individuais ou URLs brutas como dimensões de métricas. Aplicar redação de PII e segredos antes da exportação. Excluir prompts e respostas. Auditoria editorial tem retenção e permissões próprias.

Antes do deploy, dimensionar [SigNoz em Docker](https://signoz.io/docs/install/docker/), definir retenção por sinal e orçamento de disco. Validar com fluxo sintético de sucesso e erro, correlação por versão e alerta de indisponibilidade. Documentar canal, limites e responsáveis na spec de operação. Uma falha do coletor não deve bloquear publicação de conteúdo.
