# Infraestrutura e operação

## Desenvolvimento atual

Usar Node 26 LTS, pnpm do manifesto e `pnpm install --frozen-lockfile`. `pnpm dev` sobe a web em `http://localhost:4321`. O [workspace](../pnpm-workspace.yaml) reserva `apps/*` e `packages/*`. Em `allowBuilds`, `sharp` (dependência do serviço de imagens do Astro, ainda sem uso, com binários pré-compilados), `esbuild` (transitivo do Vite/tsx, usa binário de plataforma já instalado) e `msw` (transitiva do Vitest e do CLI do shadcn; o build só instala um service worker de mocks) ficam sem script de instalação. Reavaliar ao trocar plataforma ou versão. O leitor local requer a [ferramenta compartilhada](../docs/mcp.md).

Para API e worker, `PORTFOLIO_DOCKER_CONTEXT=rootless packages/db/scripts/test-postgres.sh start` sobe o PostgreSQL 18 descartável e imprime a URL administrativa; configure `DATABASE_URL` e `TEST_DATABASE_URL` em `.env.local` (ignorado pelo Git). `pnpm db:migrate` aplica migrations e filas manualmente; `pnpm dev:api` e `pnpm dev:worker` iniciam os processos com recarga; `pnpm test:integration` exige `TEST_DATABASE_URL` e, para o CA22, Docker no contexto explícito (na CI o CA22 falha em vez de pular se o contexto/Docker faltar). Na P3, o CA22/baseline passam a comparar o schema `pgboss`, verificar a tabela `UNLOGGED` existente e vazia (criada por SQL manual versionado com `db:check` coerente), o registro `app.erasure_registry` e o lote cumulativo do fluxo de restauração (8.1 da spec 004). O bootstrap da concessão `owner` é `pnpm --filter @portfolio/db bootstrap-owner` com `PORTFOLIO_ORGANIZATION_ID` e os argumentos `--email`, `--name` e `--organization-name`; repetir com o mesmo e-mail é idempotente e outro e-mail é recusado enquanto houver owner ativo. A troca de owner é `pnpm --filter @portfolio/db revoke-grant --grant-id <uuid> --confirm`, com o ID informado pela recusa do bootstrap, seguida de novo bootstrap ([regras](seguranca.md)). Os dois comandos usam `DATABASE_URL` e aceitam `--connect-timeout-ms` (1 a 60000, padrão 2000). A CI de produto roda lint, formato, tipos, unitários, build e E2E no job `verify`, e migrations, `db:check`, integração e backup/restauração em PostgreSQL 18 no job `integration`.

## Configuração da API e do worker

A API e o worker validam o ambiente antes de escutar, pelas regras de [`@portfolio/runtime-config`](../packages/runtime-config/src/index.ts). O inventário completo está em 6.1 da [spec 004](../specs/004-infraestrutura.md). Os erros citam o nome da variável, nunca o valor.

| Regra | Todos os modos | `PORTFOLIO_RUNTIME_ENV=production` |
| --- | --- | --- |
| Modo | Padrão `development`; obrigatório se `NODE_ENV` ou `DEPLOYMENT_ENVIRONMENT` for `production` | `DEPLOYMENT_ENVIRONMENT=production`; recusa `NODE_ENV=test` e `TEST_DATABASE_URL` |
| Escuta da API | `HOST`/`PORT` ou `API_SOCKET_PATH`, nunca ambos; o socket exige `PORTFOLIO_RUNTIME_ENV` | Só `/run/portfolio/api/a.sock` ou `b.sock` |
| Origens | Exatas, sem barra final nem caminho; HTTP só em `development` e em loopback | Somente `https://alfredopetri.dev.br` |
| Segredos da API | 32 caracteres ou mais | Os três presentes e distintos, mais o par GitHub; recusa `TEST` e `BETTER_AUTH_*` fora do inventário |
| Banco e telemetria | URL PostgreSQL; OTLP opcional, só HTTP(S), sem credenciais, query ou fragmento; barra final é removida | Usuário e senha na URL; OTLP obrigatório |
| Versão | `SERVICE_VERSION` ou a versão da raiz | SemVer sem sufixo e `SERVICE_COMMIT_SHA` com 40 hexadecimais |
| Worker | Saúde só em `127.0.0.1` ou `::1`; `WORKER_CONCURRENCY` de 1 a 4 | `WORKER_BACKGROUND=true` |
| Encerramento | API de 3000 a 4000 ms; worker de 12500 a 13000 ms | Igual |

Variável `PORTFOLIO_*` desconhecida impede o início. `PORTFOLIO_DOCKER_CONTEXT`, `PORTFOLIO_BACKUP_POSTGRES_IMAGE` e `PORTFOLIO_TEST_PG_CONTAINER` são de ferramentas e ignoradas; uma nova variável de ferramenta com esse prefixo precisa entrar na lista do pacote.

### Ciclo de vida dos processos

- **Socket da API:** o modo é `0660` depois do `bind`. Um socket deixado por queda é removido no início seguinte. Se houver processo vivo no caminho, ou algo que não seja socket, a API sai com código 1 e uma mensagem com `API_SOCKET_PATH`, sem apagar nada: confira se outra instância usa o mesmo slot. Rode um processo por slot; inícios simultâneos no mesmo slot não são suportados.
- **Encerramento:** depois do primeiro `SIGTERM` ou `SIGINT`, API e worker recusam trabalho novo e concluem o que está em andamento. Sinais repetidos são ignorados. `SHUTDOWN_TIMEOUT_MS` é o teto; só `SIGKILL` interrompe antes.
- **Concorrência do worker:** `WORKER_CONCURRENCY` (padrão 2) limita os jobs simultâneos somando todas as filas. Um job `active` no pg-boss pode estar esperando vaga; a espera conta no prazo do job, e quem expira nela volta à fila sem ter executado.

## Hospedagem transitória

Até a P3/P7, a web é publicada pela Vercel (plano Hobby) a partir da `main`, com prévias protegidas por login. A configuração e a reversão estão na [spec 002](../specs/002-web-astro.md#deploy-na-vercel). Depois de um Instant Rollback, a publicação automática só volta ao desfazer o rollback. A URL de verificação da produção é o alias público `https://portfolio-gules-omega-42.vercel.app`, sem SSO; confirme o deploy pelo SHA em `<meta name="version">`. As demais URLs da Vercel exigem login. O endereço público canônico é `https://alfredopetri.dev.br`, servido pelo proxy interino descrito abaixo.

### Domínio `alfredopetri.dev.br` (interino até a P3)

O domínio aponta para a VPS, e o Nginx do host faz proxy reverso para o alias de produção da Vercel. Não há segredos nesta configuração.

| Item | Configuração |
| --- | --- |
| DNS | Registros A do apex e de `www` para `189.24.7.73` (VPS), sem AAAA nem CAA |
| Nginx | Instância compartilhada com outros sites. Vhost dedicado em `/etc/nginx/sites-available/alfredopetri.dev.br`, com symlink em `sites-enabled`, sem `default_server` |
| Porta 80 | Desafio ACME servido de `/var/www/html`; o restante recebe 301 para HTTPS |
| 443 `www` | 301 para o apex |
| 443 apex | HTTP/2 e proxy para `https://portfolio-gules-omega-42.vercel.app` com SNI, verificação TLS, `Host` do alias, cabeçalhos `X-Forwarded-*`, `resolver` com nova resolução a cada 300 s e `proxy_redirect` para o domínio |
| HSTS | Próprio, `max-age=31536000`, sem `includeSubDomains` nem `preload`. O HSTS da Vercel é ocultado para não afetar subdomínios |
| Cache | Nenhum no proxy |
| Logs | `/var/log/nginx/alfredopetri.dev.br.{access,error}.log` |
| TLS | Certificado `alfredopetri.dev.br` (apex e `www`) emitido com `certbot certonly --nginx`. Renovação pelo `snap.certbot.renew.timer`, com `--dry-run` validado |
| Backup anterior | `/var/backups/nginx-portfolio.tar.gz` |

**Verificar:** `curl -s https://alfredopetri.dev.br/ | grep 'name="version"'` (GET do HTML) mostra o SHA esperado em `<meta name="version">`, ou use `pnpm smoke:redirects https://alfredopetri.dev.br --expect-sha <sha>`; e `https://www.alfredopetri.dev.br/` responde 301 para o apex. O smoke de redirecionamentos roda no alias e no domínio.

**Reverter:** remover o symlink de `sites-enabled`, rodar `nginx -t` e recarregar. Opcionalmente, restaurar o backup e executar `certbot delete --cert-name alfredopetri.dev.br`. Não alterar os vhosts dos outros sites.

**Na P3:** trocar o `proxy_pass` da Vercel pelo container local, mantendo o vhost e o certificado.

## Banco de dados

PostgreSQL 18 é a versão mínima suportada, com imagem fixada por digest em CI e produção ([Spec 003](../specs/003-api-worker.md)). Migrations são aplicadas só pelo comando explícito `pnpm db:migrate`; API e worker não migram ao iniciar. Localmente, scripts usam `docker --context "$PORTFOLIO_DOCKER_CONTEXT"`, porque `DOCKER_HOST` tem precedência sobre `DOCKER_CONTEXT`, e publicam a porta só em loopback. O bootstrap exige `PORTFOLIO_ORGANIZATION_ID` (UUID) igual ao da API; falhas de conexão, autenticação ou operação saem em stderr com código 1, mensagem fixa por categoria e código seguro, sem stack, SQL, parâmetros ou credenciais. Se o pool não fechar no prazo após o bootstrap, o CLI informa se a operação já foi concluída e sai com código 1 depois de gravar a saída. O `migrate` CLI limita conexão e encerramento, mas não a duração das migrations; o `check-migrations` pode imprimir o diff SQL de migrations pendentes, que não contém credenciais nem dados pessoais. Bancos locais criados antes da regeneração da migration inicial da P2 não são migrados automaticamente: recriar o banco descartável ou aplicar o SQL manualmente; nada é apagado por script.

## Destino aprovado

Desenvolvimento nativo ou Docker Compose com hot reload, dependências isoladas e configuração local. Produção na VPS Linux com Docker Compose e Nginx do host como proxy HTTPS, Certbot, Cloudflare DNS e R2. Dockerfile multi-stage, Node LTS, instalação congelada, usuário sem privilégios, apenas dependências de runtime. API e web acessíveis pelo proxy; banco, fila, worker e coletores em rede interna. Configuração separada por ambiente, sem credenciais nas camadas da imagem.

O ensaio de backup/restauração (`packages/db/scripts/backup-restore.sh`) sobe um container PostgreSQL 18 descartável próprio, da imagem fixada por digest e em porta loopback efêmera, e usa `pg_dump`/`pg_restore` de dentro dessa imagem, sem binários no host, dados reais ou remoção de outros recursos; exige `PORTFOLIO_DOCKER_CONTEXT` explícito.

Na P3, o backup externo diário único às 03:00 UTC (uma execução por dia UTC, com novas tentativas até sucesso; o backup pré-migration é local, separado, não vai ao R2 e não é removido pelo timer antes de o deploy ser validado e a observação encerrada) é cifrado no cliente com `age` (X25519 + ChaCha20-Poly1305) e vai para um bucket Cloudflare R2 exclusivo com prefixos `daily/`, `weekly/`, `monthly/`, `erasures/`, `config/` e `hold/`, com bucket locks por prefixo e lifecycle por idade para GFS 7/4/3 (cerca de 7, 28 e 92 dias; `erasures/` 100/101, sempre maiores que o backup mais longo; `hold/` protegido por regra de lock no prefixo, não por objeto), sem rotina própria de retenção. `daily/` guarda o último backup válido de cada dia UTC; `weekly/`/`monthly/` recebem o último backup bem-sucedido do período, completando pendências em nova tentativa ou no próximo sucesso, e cada cópia é autossuficiente (restaurável após `daily/` expirar). A VPS usa somente token Object Read & Write restrito ao bucket; a restauração usa Object Read only fornecido pelo proprietário; o token administrativo de locks/lifecycle fica com o proprietário fora da VPS. O registro de eliminações fica em `app.erasure_registry` (organização, ID da mensagem, instante e estado `pending`/`done`/`denied`, sem PII; a linha nasce na transação do pedido confirmado e muda na transação em que o worker conclui ou nega; esgotar tentativas deixa a operação `pending`, e um eventual `failed` fica `denied` com o motivo preservado e vai ao relatório para decisão do owner; a migração preenche o histórico). O lote cumulativo em `erasures/` tem envelope claro assinado Ed25519 (versão, `sequence`, `coverageAt`, tamanho/SHA-256 do ciphertext e referência da chave) e ciphertext `age` com as entradas (só no ciphertext), é reenviado a cada ciclo do timer, mesmo sem novidade, admite lote vazio válido distinto de ausente, e a verificação periódica usa somente envelope e chave pública; `configSha256` confere a integridade histórica do ciphertext do pacote `config/` e `erasureSequence` é o maior `sequence` lido na mesma snapshot do backup (`snapshotAt`); a execução usa somente a versão vigente do inventário externo, nunca anterior à última rotação ou revogação, e o pacote leva só a chave pública Ed25519 com histórico e validade, nunca a privada. A restauração valida envelope/assinatura/`sequence`/`coverageAt >= snapshotAt`, roda as migrações necessárias e só então une o registro por organização e operação, com o worker parado: `done` e `pending` eliminam, `denied` não elimina e encerra a operação pendente, e os jobs correspondentes são descartados, inclusive na dead-letter. As regras completas, inclusive banco legado, cobertura até a perda e `hold/` antigo, estão em 8.1 da [spec 004](../specs/004-infraestrutura.md). Depois, apaga sessões/verificações/tokens OAuth de `auth.account`, revoga concessões e só então libera o tráfego; qualquer falha de validação bloqueia. Com o banco original acessível, é preciso exportar dele antes de restaurar, sem exceção; só em perda total o proprietário pode aceitar o intervalo sem cobertura, com confirmação explícita e auditada. A origem restaurada fica isolada e sem tráfego por prazo configurável (padrão 7 dias), com alerta, descarte somente após confirmação específica do owner e auditoria; o timer não a remove. Após incidente, o roteiro revoga primeiro as autorizações do app no GitHub pelo meio oficial (Settings→Applications→Authorized OAuth Apps e/ou `DELETE /applications/{client_id}/grant`, com evidência e `204`, ou pela tela sem token) e só depois apaga os tokens locais; trocar o `GITHUB_CLIENT_SECRET` não revoga tokens emitidos. O `access_log` global e o do `default_server` do listen do apex, além do `error_log` global/`default_server`, são inspecionados no T0/T40. A tabela `UNLOGGED` do rate limit é criada por SQL manual versionado com schema/snapshot e `db:check` coerentes. Jobs do host rodam em contêineres de execução única nas redes necessárias; redes com saída à internet para GitHub OAuth, SMTP/relay, R2 e heartbeat são próprias e não `internal:true`, com destinos permitidos/negados testados. Traces, métricas e logs vão ao SigNoz (retenção 7/30/14 dias; `@opentelemetry/sdk-logs@3.2.0` e `@opentelemetry/exporter-logs-otlp-http@0.303.0` na mesma linha; logs via caminho único com allowlist/redação antes de sair do processo e cópia local Docker com rotação); o `error_log` do Nginx segue sanitizado localmente. ACL de acesso `--x` e ACL padrão `rw-` via `systemd-tmpfiles.d` (worker Nginx conecta sem criar/remover/renomear), regras de firewall versionadas carregadas no boot antes do stack; a UI do SigNoz é exposta só por encaminhador mínimo na rede do SigNoz em socket Unix com ACL do operador via SSH, e ClickHouse/Keeper/metadados somente por `docker exec`, nunca por IP.

O checklist histórico de DNS e storage documentou provisionamento anterior, não a disponibilidade atual. Não há stack Docker do portfólio implantada por esta entrega.

## Checklist antes de migrar o domínio

1. Confirmar qual daemon Docker sobreviverá à reinicialização, acesso do operador, capacidade e portas livres. Na última inspeção, Nginx, Docker e renovação do Certbot estavam ativos; a API Docker do usuário não pôde ser consultada. Não alterar os outros sites.
2. Preparar variáveis e [mídia](integracoes/storage.md), persistência de banco, backups e restauração ensaiada. Subir o digest aprovado e validar readiness, idiomas, estáticos, proxy, autenticação e telemetria.
3. Criar virtual host próprio para `alfredopetri.dev.br` e `www`, validar configuração Nginx, certificado e redirecionamento de `www` ao domínio principal. Conferir registros DNS sem substituir registros de e-mail.
4. Só efetuar a mudança aprovada após validar o novo destino. Testar HTTPS e renovação, registrar DNS anterior e [procedimento de rollback](releases.md). Falha: restaurar o destino anterior e revalidar. Não declarar migração concluída a partir de um checklist antigo.
