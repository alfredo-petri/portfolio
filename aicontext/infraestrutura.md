# Infraestrutura e operação

## Desenvolvimento atual

Usar Node 26 LTS, pnpm do manifesto e `pnpm install --frozen-lockfile`. `pnpm dev` sobe a web em `http://localhost:4321`. O [workspace](../pnpm-workspace.yaml) reserva `apps/*` e `packages/*`. Em `allowBuilds`, `sharp` (dependência do serviço de imagens do Astro, ainda sem uso, com binários pré-compilados), `esbuild` (transitivo do Vite/tsx, usa binário de plataforma já instalado) e `msw` (transitiva do Vitest e do CLI do shadcn; o build só instala um service worker de mocks) ficam sem script de instalação. Reavaliar ao trocar plataforma ou versão. O leitor local requer a [ferramenta compartilhada](../docs/mcp.md).

Para API e worker, `PORTFOLIO_DOCKER_CONTEXT=rootless packages/db/scripts/test-postgres.sh start` sobe o PostgreSQL 18 descartável e imprime a URL administrativa; configure `TEST_DATABASE_URL` em `.env.local` (ignorado pelo Git). O primeiro provisionamento é `pnpm db:provision-roles` com `DATABASE_ADMIN_URL`, `PORTFOLIO_MIGRATION_PASSWORD`, `PORTFOLIO_API_PASSWORD`, `PORTFOLIO_WORKER_PASSWORD` e `PORTFOLIO_BACKUP_PASSWORD` (nunca em SQL, log ou argumento); ele cria os logins, o dono sem login do gatilho e adota objetos existentes para o papel de migração. Depois, `DATABASE_URL` da migração executa `pnpm db:migrate`, que aplica migrations e filas e, em seguida, os privilégios exatos de cada papel; `pnpm dev:api` e `pnpm dev:worker` usam os logins da API e do worker. As suítes de integração provisionam os papéis descartáveis automaticamente a partir de `TEST_DATABASE_URL`; nenhuma suíte de integração usa o login administrativo nas conexões da aplicação. `pnpm db:migrate` também pode ser repetido com o papel de migração (idempotente); `bootstrap-owner`, `revoke-grant` e a restauração one-shot usam esse mesmo papel, e a exportação de eliminações usa o papel de backup somente leitura. O CA22 compara as contagens de todas as tabelas de `app`, `auth` e `pgboss` e exige a tabela do limite de envios `UNLOGGED` e vazia na restauração. Ainda na P3, o baseline passa a cobrir o registro `app.erasure_registry` e o lote cumulativo do fluxo de restauração (8.1 da spec 004). O bootstrap da concessão `owner` é `pnpm --filter @portfolio/db bootstrap-owner` com `PORTFOLIO_ORGANIZATION_ID` e os argumentos `--email`, `--name` e `--organization-name`; repetir com o mesmo e-mail é idempotente e outro e-mail é recusado enquanto houver owner ativo. A troca de owner é `pnpm --filter @portfolio/db revoke-grant --grant-id <uuid> --confirm`, com o ID informado pela recusa do bootstrap, seguida de novo bootstrap ([regras](seguranca.md)). Os dois comandos usam `DATABASE_URL` e aceitam `--connect-timeout-ms` (1 a 60000, padrão 2000). Os jobs da CI de produto estão em [testes](testes.md#projetos-e-ci).

## Empacotamento em JavaScript (P3k)

O `pnpm build` compila todos os pacotes workspace e os apps Node (`api`, `worker` e `rum-gateway`) para JavaScript ESM em `dist/` antes de empacotar. O `tsconfig.build.json` da raiz concentra a emissão (`noEmit: false`, `rewriteRelativeImportExtensions`) e cada pacote tem o seu, com raiz `src`, saída `dist` e exclusão de testes, `src/testing`, `migration-check` e `cli/check-migrations` (esses dois dependem de `drizzle-kit`, que é ferramenta de desenvolvimento). A web segue o build Astro da P3h (`dist/client` e `dist/server` com `WEB_ADAPTER=node`); a imagem e o wrapper compilado pertencem à P3l.

- **Exports em duas condições:** o `exports` dos pacotes aponta `types`, `development` e `production` para `src/*.ts` e `default` para `dist/*.js`. Node em produção usa `default`; Vitest, Vite e o build da web usam `development`/`production` e continuam lendo o TypeScript sem build; os scripts de desenvolvimento e os processos de teste que executam `.ts` diretamente usam `--conditions=development` (os scripts `test`/`test:integration` definem `NODE_OPTIONS`; os filhos com ambiente mínimo recebem a opção). O `exports` `./testing` só existe nas condições de desenvolvimento e tipos, nunca em `default`.
- **`files` obrigatório:** `dist/` está no `.gitignore`, então cada manifesto declara `files` com `dist` (e `packages/db` inclui `migrations` e `sql`); sem isso o `pnpm deploy` deixaria de copiar o JavaScript compilado, as migrations e o SQL de papéis.
- **Comando de deploy:** o pnpm 11.8 recusa `pnpm deploy` sem `injectWorkspacePackages` ou `--legacy`; usamos `--legacy` para não alterar o lockfile nem gravar caminhos `file:` absolutos, com `--prod --no-optional --ignore-scripts` a partir de um workspace descartável (o `--no-optional` também elimina peers opcionais de desenvolvimento como `vitest`/`drizzle-kit` puxados pelo `better-auth`; `--ignore-scripts` evita o `prepare` do husky). O workspace descartável é montado só com manifestos e artefatos construídos, e é removido depois do deploy.
- **Limpeza do runtime:** depois do deploy, o empacotamento remove de `node_modules` todos os arquivos `*.ts`, `*.mts` e `*.cts` — inclusive fontes/declarações de terceiros como `zod` e `@better-auth/core` — e qualquer link simbólico que saia do diretório empacotado (`pnpm deploy --legacy` deixa um link do próprio pacote apontando para o workspace). O runtime tem apenas JavaScript, migrations, SQL, `package.json` e dependências de produção; não precisa de pnpm, checkout, `node_modules` externo nem flag experimental do Node.
- **Configuração e entrypoints:** `SERVICE_VERSION` definido não lê `../../../package.json`; sem ele, fora do checkout a configuração falha fechada com mensagem fixa citando `SERVICE_VERSION`. Os entrypoints compilados são executados direto por `node dist/server.js` (API), `node dist/main.js` (worker e gateway) e `node dist/cli/{migrate,bootstrap-owner,revoke-grant,provision-roles}.js` (banco); `dist/cli/check-migrations.js` não entra no runtime. `start` dos apps Node aponta para `dist`; `dev` usa `--conditions=development`.

**Verificar:** `pnpm build` gera os `dist/`; `pnpm test` executa `scripts/packaging.test.mts`, que compila, faz deploy fora do checkout para API, worker, gateway e `@portfolio/db`, confere o inventário (sem `.ts` executável, sem `devDependencies`, sem link externo, com migrations e SQL), valida a configuração com um `package.json` malformado acima de `dist` e executa os CLIs de banco; com PostgreSQL, `TEST_DATABASE_URL=... pnpm --filter @portfolio/api test:integration` executa `apps/api/test/packaging.int.test.ts` (API/worker prontos no banco real, `migrate`, `bootstrap-owner`, `revoke-grant` e `provision-roles` a partir do pacote empacotado e recusa de início sem migrations). O helper `scripts/packaging-runtime.mts` concentra build, stage e limpeza.

## Imagens de release e artefatos OCI (P3l)

As cinco imagens de release — os serviços `web`, `api`, `worker` e `rum-gateway` e a imagem derivada de operações (`runtime-operations`, UID/GID 10005) — são construídas por um [`Dockerfile` multi-target](../docker/Dockerfile) com estágios compartilhados (`base` → `deps` → `verified` → `build` → `export-*`/`runtime-*`). O [`.dockerignore`](../.dockerignore) mantém o contexto restrito ao workspace e remove `.git`, `node_modules`, `.env*` (inclusive aninhados, `**/.env*`, provados por build real em `dockerignore.test.mts`), caches, relatórios, `dist`, `.astro`, testes, arquivos locais e o diretório de artefato `release-artifacts`. A imagem base é `node:26-bookworm-slim` fixada por digest (`@sha256`); o `docker/install-pnpm.mjs` instala o pnpm 11.8.0 do tarball oficial com verificação de integridade `sha512`, sem `npm`/`yarn`. O estágio `deps` roda `pnpm install --frozen-lockfile`; o estágio `verified` copia `release-descriptor.json` do contexto (`COPY`), recebe `MIGRATIONS_HASH` e `CI_RUN_REF`, valida os metadados com `scripts/release-descriptor.mts verify-build` (versão igual à do manifesto raiz, sem `+local`/`-dirty`, commit de 40 hex, `PUBLIC_ORIGIN` canônico, `CREATED_AT`, `MIGRATIONS_HASH`, `CI_RUN_REF` e `DESCRIPTOR_SHA256`) comparando o `sha256:` real dos bytes do descritor, todos os campos do descritor e o `migrationsHashOf` recalculado das migrations — divergência de `migrationsHash`, `ciRunRef`, `DESCRIPTOR_SHA256` ou metadado para ali, antes de qualquer compilação. O estágio `build` parte dele e compila o workspace com `WEB_ADAPTER=node`, incluindo o wrapper Node da web (`apps/web/tsconfig.build.json` compila `src/server` e `src/i18n/routes` para `dist/server/*.js`). `start` da web aponta para `dist/server/main.js`; o build estático sem `WEB_ADAPTER` continua igual ao da P3h. No build Docker o estágio `build` também define `WEB_RUM=true` para a imagem de release (o padrão Vercel continua sem RUM), e o `pruneRuntime` remove todos os pacotes `@types` do runtime.

- **Usuários, rootfs e inventário:** `runtime-web` usa `10001:10001`, `runtime-api` `10002:10002`, `runtime-worker` `10003:10003` e `runtime-rum-gateway` `10004:10004`; o `runtime-base` remove `npm`/`corepack` herdados do Node (sem dependências de build no runtime e sem achados de varredura no `tar` do npm). O empacotamento de cada serviço usa `scripts/release-runtime.mts`/`scripts/packaging-runtime.mts` (`pnpm deploy --prod --legacy --no-optional --ignore-scripts` fora de workspace descartável), seguido da limpeza de `*.ts`/`*.mts`/`*.cts` e links externos. API e worker carregam `@portfolio/db` com `migrations`/`sql` e os CLIs empacotados em `node_modules/@portfolio/db/dist/cli/`; entrypoints são JavaScript compilado (`node dist/server.js`, `node dist/main.js`, `node dist/server/main.js`) e não há fontes `.ts`, testes ou costuras de teste no runtime. As imagens definem `ENTRYPOINT ["node"]`, `STOPSIGNAL SIGTERM`, labels OCI (`title`, `version`, `revision`, `source`, `created`) e labels próprias do descritor (`io.portfolio.descriptor.sha256`, `io.portfolio.public-origin`, `io.portfolio.deployment.environment`); nenhum segredo entra em labels, `ENV`, camadas ou argumentos de build. Os contêineres são executados com rootfs somente leitura, `cap_drop: ALL` e `no-new-privileges`; os testes de imagem usam UID/GID esperado e comprovam `CapEff=0` e raiz não gravável.
- **Dependências de runtime da web:** dependências usadas apenas no build da web (React, Tailwind, Radix, `shadcn`, ícones, fontes, `@astrojs/sitemap`, `@astrojs/react`) ficam em `devDependencies`, de modo que `pnpm deploy --prod` leve ao runtime somente `@astrojs/node`, `astro`, `clsx`, `zod`, `@portfolio/runtime-config` e `@portfolio/unix-socket`; `@types/*`, `vitest`, `msw` e `happy-dom` não entram na imagem. Em `pnpm-workspace.yaml`, os overrides `domutils@3.2.2 → 4.1.2`, `fast-uri@3.1.2 → 3.1.9` e `ip-address@10.2.0 → 10.7.8` corrigem os altos corrigíveis reportados pela varredura (T03), que falha fechado em `HIGH`/`CRITICAL` corrigível com o Trivy fixado `aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36` (`scripts/release-scan.mts`).
- **Descritor e manifestos:** [`scripts/release-descriptor.mts`](../scripts/release-descriptor.mts) define o descritor imutável (`version`, `commit`, `publicOrigin`, `deploymentEnvironment`, `createdAt`, `migrationsHash`, `ciRunRef`), valida cada campo, calcula o hash `sha256:` dos bytes exatos e gera `release-descriptor.json` com `generate` (`migrationsHash` é o MD5 dos SHA-256 das migrations na ordem do journal Drizzle, compatível com o baseline de operações). A identidade da execução confiável (usada quando há diretório de artefato, isto é, push à `main`) deriva `commit` de `GITHUB_SHA`, `ciRunRef` de `GITHUB_RUN_ID`/`GITHUB_RUN_ATTEMPT` e `createdAt` do relógio do runner, falhando se qualquer variável obrigatória estiver ausente; a fixture sintética é exclusiva do caminho de PR/sem diretório de artefato e não pode passar com `PORTFOLIO_RELEASE_OUTPUT_DIR` definido. [`scripts/release-manifest.mts`](../scripts/release-manifest.mts) valida o manifesto intermediário (`descriptorSha256`, cinco imagens — as quatro de serviço e a imagem derivada `operations` —, cada uma com `repository`, `digest`, `sbom` e `provenance` `sha256:`; digests/tags mutáveis, campo extra ou imagem ausente são recusados) e o manifesto final selado (`intermediateSha256`, mesmas cinco imagens e evidências `ci`, `heavy-drill`, `t44` e `validation` com digests idênticos aos do manifesto; divergência entre imagens, descritor ou intermediário falha). O `verify --manifest` de manifesto `final` exige `--descriptor` e `--intermediate` e recalcula o hash do intermediário; sem eles, ou com `intermediateSha256` forjado, recusa. Os dois manifestos também precisam estar, byte a byte, na forma que `serializeReleaseArtifact` grava: o SHA-256 impresso é dos bytes, e uma chave repetida teria um valor para o `JSON.parse` e outro para quem lê por linha. O selo final é exclusivo da CI da `main` em etapa posterior; um manifesto de fixture descartável prova o contrato no PR. [`scripts/release-oci.mts`](../scripts/release-oci.mts) funde os cinco `type=oci` gerados pelo buildx preservando os blobs e digests exatos, confere presença, tamanho e SHA-256 de config/camadas/atestações (recusando blob removido ou adulterado), exige cinco digests distintos, a anotação `io.portfolio.service` e o descritor obrigatório com labels comparados, e recusa OCI layout divergente; o CLI `verify` confere o layout baixado na `main` junto do `release-manifest.mts verify`.
- **Imagem com conteúdo de teste (P4r, CA-40):** ela nunca é candidata a release. A regra está em um só lugar, [`image-content.mts`](../infra/deploy/image-content.mts): o rótulo `io.portfolio.content`, com qualquer valor, porque a imagem real não o tem, ou o título `portfolio-web-test-content`. `release-oci.mts` a aplica ao ler a configuração de cada imagem, antes que alguém fique só com os digests, e por isso trocar o nome no manifesto não a esconde. O índice de cada imagem precisa ter exatamente um manifesto executável: tudo o que não se declara atestação conta como imagem, e uma atestação só pode ter camadas `application/vnd.in-toto+json`, como as que o [BuildKit grava](https://github.com/moby/buildkit/blob/master/docs/attestations/attestation-storage.md). Os manifestos recusam a referência `…/portfolio-web-test-content`, mesmo fixada por digest. O descritor e os manifestos não têm campo sobre o conteúdo, e todos os comandos `release-*.mts` recusam opção desconhecida, repetida, sem valor ou com outra opção no lugar do valor, que antes ignoravam: não há como pedir a imagem de teste nem parecer que se pediu, e um `--check` mal escrito em `release-version.mts` não muda mais versões. Os consumidores (o `Dockerfile`, `ci.yml`, `release.yml`, os scripts do `package.json` e os testes) só passam opções conhecidas; `release-options.test.mts` reprova um comando novo sem essa regra. Um digest sozinho não revela a origem; a prova está na imagem dele, pelo layout ou, depois do `pull`, pela [CLI](#cli-de-operação-p3y).
- **Registry descartável e CI (PR):** o job `images` da [CI](../.github/workflows/ci.yml) fixa `PORTFOLIO_DOCKER_CONTEXT=default` (localmente `rootless`) e roda `pnpm test:images` (`infra/docker/test/integration/release-images.integration.test.mts`), sem login/push ao GHCR. O teste constrói as cinco imagens (web, API, worker, gateway RUM e a imagem derivada de operações) com `buildx --sbom=true --provenance=mode=max`, valida o descritor antes/depois do build, publica em um `registry:3` fixado por digest em loopback com credencial descartável e `DOCKER_CONFIG` isolado, resolve/puxa somente por `sha256`, preserva o OCI layout e o manifesto intermediário, exercita promoção/rollback pelas referências fixadas sem reconstruir, cobre UID/rootfs/inventário/migrations/Otel (T02/T26/T39), os quatro modos de runtime da web com HTML byte-idêntico/robots runtime/rejeições de configuração (T33), o encerramento em processo real de API/worker/gateway em contêineres com Postgres descartável e coletor lento (T27) e a varredura Trivy (T03), incluindo `runtime-operations` com `pg_dump`/`pg_restore`, metadados dpkg dos pacotes copiados no `/var/lib/dpkg/status` e UID 10005 no mesmo fluxo de scan, SBOM, OCI e manifesto. O job reaproveita essas mesmas imagens no Playwright de release (`pnpm test:e2e`) via `PORTFOLIO_RELEASE_IMAGE_STATE`, sem reconstruir. On push à `main`, o mesmo job grava `oci-layout/`, `release-descriptor.json` e `release-manifest.intermediate.json` em `release-artifacts` (diretório não oculto, pois `upload-artifact@v4` ignora arquivos em diretórios iniciados por `.`), publica o artefato `release-oci-layout` com `if-no-files-found: error` e baixa o artefato publicado para conferir `oci-layout/index.json`, descritor e manifesto intermediário. A coluna T27 na imagem cobre requisição/job/encaminhamento em andamento concluído uma única vez, sinais repetidos, recusa de nova conexão na API/gateway e recusa de novo job no worker durante a drenagem, e os tetos 4 s/13 s/4 s; pool preso mantendo listener/telemetria até a saída 0, saída 1 com mensagem fixa na falha de encerramento e recusa de tráfego no processo Node continuam cobertos pelas suítes P2/P3b (`apps/api/test/api-process.int.test.ts`, `apps/api/test/api-socket-process.int.test.ts`, `apps/worker/test/worker-process.int.test.ts`, `apps/api/src/context.int.test.ts`, `apps/worker/src/drain-deadline.int.test.ts`, `apps/worker/src/concurrency.int.test.ts`) e do gateway (`apps/rum-gateway/src/process.test.ts`); o ensaio pesado/T44, o selo final e a publicação GHCR continuam fora desta fatia. O tempo de CI do job cresce com o build e o escaneamento; a decisão de orçamento permanece com o proprietário (DP-05/T0).

**Verificar:** `pnpm test` cobre os contratos de descritor/manifesto/OCI/scan e os invariantes estáticos dos Dockerfiles/CI em `scripts/release-*.test.mts`; com Docker, `PORTFOLIO_DOCKER_CONTEXT=rootless pnpm test:images` executa o ciclo completo de imagens (na CI `default`). O teste de imagem falha primeiro no manifesto com tag mutável; a varredura falha fechado em vulnerabilidade alta/crítica corrigível.

### Imagem web com conteúdo de teste (P4r)

O alvo `portfolio-web-test-content` do [`Dockerfile`](../docker/Dockerfile) serve só para testes e medições. Nunca é publicado nem entra no manifesto.

- **Mesmo código, builds separados:** os dois partem do estágio `verified`, que confere os metadados, e usam o mesmo RUM, empacotamento, Node e usuário (`runtime-web-base`). O de teste não herda nada do build real, nem o contrário.
- **Origem dos arquivos:** o `.dockerignore` tira `apps/web/test/content` e `apps/web/test/seo` do contexto. Só o build de teste os recebe, por dois contextos nomeados, montados somente leitura durante a compilação: `web-test-content` sobre `apps/web/content` e `web-test-seo` sobre `apps/web/seo`. Fora de `buildReleaseImages`, acrescente aos argumentos do release `--target portfolio-web-test-content --build-context web-test-content=apps/web/test/content --build-context web-test-seo=apps/web/test/seo`, sem os hashes abaixo. No lugar de cada contexto há um estágio vazio de mesmo nome. Sem um deles, ou com ele vazio, o build para, em vez de usar os arquivos reais ou procurar uma imagem com esse nome em um registro.
- **Hashes do commit:** o build real exige `WEB_CONTENT_SHA256` ([regras](modulos/portfolio.md#conteúdo-versionado)) e `WEB_SEO_SHA256` ([regras](modulos/portfolio.md#textos-de-seo-por-origem)). O de teste não recebe nenhum. O segundo é declarado nele só para o build da web o ver e parar: um argumento não declarado daria apenas um aviso do Docker.
- **Quem constrói:** o `buildx build` de `release-images.integration.test.mts` e o Bake de `buildReleaseImages` ([`fixture.mts`](../infra/compose/test/helpers/fixture.mts)), usado por `compose` e por `release-test-image.mts`. O que o Bake recebe sai de `bakeRequest`, que se testa sem Docker. Todo construtor novo precisa dar os dois hashes ou os dois contextos.
- **Barreiras:** título e rótulo `io.portfolio.content=test`; `<meta name="content-source" content="test">` uma vez em toda página, inclusive a 404, depois do script de tema; e o arquivo `dist/server/test-content`, que não é público. O processo web recusa iniciar com `PORTFOLIO_RUNTIME_ENV=production` se esse arquivo existir, antes de criar o socket e seja qual for o nome da imagem ou o ambiente. Em `isolated` ela sobe com `noindex`. `pages.json` não muda. A Vercel recusa o pedido no build ([regras](modulos/portfolio.md#conteúdo-versionado)), e a promoção, na [CLI](#cli-de-operação-p3y).

**Na CI:** o job `test-image` recebe API, worker e gateway RUM do job `images`, constrói só esta web com o descritor deles, uma única vez, e a sobe direto em `isolated` ([`release-test-image.mts`](../scripts/release-test-image.mts)). O job `images` não a constrói. Fora da pilha, um teste confere que o processo se recusa a iniciar em produção. Depois mede as páginas e as compara com a imagem real ([medições](testes.md#medições-das-páginas-na-ci-p4r)).

**Verificar:** `content.build.test.ts`, `web-adapter.build.test.ts` e `main.test.ts` da web, e `release-images.test.mts` e `release-content.test.mts`, sem Docker; `web-test-content.test.mts`, no projeto `test-image-runtime`, confere e executa a imagem que `release-test-image.mts prepare` construiu. Os únicos builds que ele pede são os que precisam falhar: contexto ausente ou vazio, SEO do site, hash presente no de teste ou ausente no real. A [prova bidirecional](testes.md) salva cada imagem da web uma vez e copia o `dist` dela.

## Configuração da API e do worker

A API e o worker validam o ambiente antes de escutar, pelas regras de [`@portfolio/runtime-config`](../packages/runtime-config/src/index.ts). O inventário completo está em 6.1 da [spec 004](../specs/004-infraestrutura.md). Os erros citam o nome da variável, nunca o valor.

| Regra | Todos os modos | `PORTFOLIO_RUNTIME_ENV=production` |
| --- | --- | --- |
| Modo | Padrão `development`; obrigatório se `NODE_ENV` ou `DEPLOYMENT_ENVIRONMENT` for `production` | `DEPLOYMENT_ENVIRONMENT=production`; recusa `NODE_ENV=test` e `TEST_DATABASE_URL` |
| Escuta da API | `HOST`/`PORT` ou `API_SOCKET_PATH`, nunca ambos; o socket exige `PORTFOLIO_RUNTIME_ENV` | Só `/run/portfolio/api/a.sock` ou `b.sock` |
| Escuta da web | Só `WEB_SOCKET_PATH` em `/run/portfolio/web/{a|b}.sock`, sem TCP, e o socket exige `PORTFOLIO_RUNTIME_ENV` | Só `/run/portfolio/web/a.sock` ou `b.sock`; `PUBLIC_ORIGIN` canônico; `SERVICE_VERSION` e `SERVICE_COMMIT_SHA` |
| Origens | Exatas, sem barra final nem caminho; HTTP só em `development` e em loopback | Somente `https://alfredopetri.dev.br` |
| Segredos da API | 32 caracteres ou mais; em `preview`, `CONTACT_RATE_LIMIT_SECRET` também é obrigatório e os segredos não se repetem | Os três presentes e distintos, mais o par GitHub; recusa `TEST` e `BETTER_AUTH_*` fora do inventário |
| Banco e telemetria | URL PostgreSQL; OTLP opcional, só HTTP(S), sem credenciais, query ou fragmento; barra final é removida | Usuário e senha na URL; OTLP obrigatório |
| Versão | `SERVICE_VERSION` ou a versão da raiz | SemVer sem sufixo e `SERVICE_COMMIT_SHA` com 40 hexadecimais |
| Worker | Saúde só em `127.0.0.1` ou `::1`; `WORKER_CONCURRENCY` de 1 a 4 | `WORKER_BACKGROUND=true` |
| Encerramento | API de 3000 a 4000 ms; worker de 12500 a 13000 ms; web de 3000 a 4000 ms (padrão 4000) | Igual |

Variável `PORTFOLIO_*` desconhecida impede o início. `PORTFOLIO_DOCKER_CONTEXT`, `PORTFOLIO_BACKUP_POSTGRES_IMAGE` e `PORTFOLIO_TEST_PG_CONTAINER` são de ferramentas e ignoradas; uma nova variável de ferramenta com esse prefixo precisa entrar na lista do pacote.

### Limite de envios do contato

Com `CONTACT_RATE_LIMIT_SECRET`, a API conta os envios em `app.contact_rate_limit`, comum a todos os slots; sem ele, na memória do processo (só `development` e `isolated`). As regras estão em 6.2 da [spec 004](../specs/004-infraestrutura.md).

- **Migration:** a tabela é `UNLOGGED`, o que o Drizzle não gera. Se uma migration recriar a tabela, edite o SQL para `CREATE UNLOGGED TABLE`; `pnpm --filter @portfolio/db db:check` recusa a tabela com log. Uma queda do PostgreSQL a esvazia, e as contagens recomeçam.
- **Rotação do segredo:** troque o valor e reinicie a API. As contagens recomeçam, e as antigas somem até 60 s depois da própria janela. Enquanto dois slots usarem segredos diferentes, cada um conta separado.
- **Diagnóstico de `503` no envio:** procure o evento `contact.rate-limit-unavailable`. `store_failed` indica falha do banco, com `error_code` quando houver (`57014`: o banco não respondeu em 2 s, por exemplo por uma trava na tabela); `client_address_missing` indica proxy sem `X-Forwarded-For`.

### Ciclo de vida dos processos

- **Socket Unix (API, web e gateway RUM):** a regra única fica em [`@portfolio/unix-socket`](../packages/unix-socket/src/index.ts), pacote pequeno sem dependências usado pela API, pela web e pelo gateway RUM; não foi para `@portfolio/runtime-config` porque aquele pacote é o schema de configuração importado no build da web e não deve carregar operação de filesystem/rede. O modo é `0660` depois do `bind`. Um socket deixado por queda é removido no início seguinte. Se houver processo vivo no caminho, ou algo que não seja socket, o serviço sai com código 1 e uma mensagem com a variável do serviço (`API_SOCKET_PATH`, `WEB_SOCKET_PATH` ou `RUM_GATEWAY_SOCKET_PATH`), sem apagar nada: confira se outra instância usa o mesmo slot. Rode um processo por slot; inícios simultâneos no mesmo slot não são suportados.
- **Encerramento:** depois do primeiro `SIGTERM` ou `SIGINT`, API, worker e web recusam trabalho novo e concluem o que está em andamento. Sinais repetidos são ignorados. `SHUTDOWN_TIMEOUT_MS` é o teto (API e web 3000–4000 ms, padrão 4000; worker 12500–13000 ms, padrão 13000); só `SIGKILL` interrompe antes.
- **Concorrência do worker:** `WORKER_CONCURRENCY` (padrão 2) limita os jobs simultâneos somando todas as filas. Um job `active` no pg-boss pode estar esperando vaga; a espera conta no prazo do job. Quem perde o prazo nela, ou no fim da drenagem, é descartado sem executar: volta à fila enquanto houver tentativas e, na última, vai para a dead-letter da fila (`operations.purge` não tem: fica `failed`). Procure o evento `job.discarded`; `definitive: true` indica a última tentativa.
- **Eliminação sem job:** se o pg-boss concluir um job que não executou, o worker enfileira o pedido de novo ao iniciar e a cada 60 s, e registra `contact.erase-requeued` com a quantidade. Os jobs registrados com `perJobResults` não são concluídos sem resultado quando a devolução falha no fim da drenagem; `contact.notify` segue a mesma regra.
- **Telemetria no encerramento:** o envio final tem 400 ms, dentro de `SHUTDOWN_TIMEOUT_MS`. Com o coletor lento ou fora do ar, o processo sai no prazo e o que restou na fila se perde; o stdout mantém a cópia dos logs.

### Eliminações esgotadas

Depois de três tentativas sem sucesso, o worker marca `exhausted_at` na operação, em até 60 s, e registra `contact.erase-exhausted` com a quantidade. O pedido continua `pending`, a mensagem não é eliminada e nada tenta de novo sozinho.

1. Liste os pedidos (sem dado pessoal): `select organization_id, id, resource_id as message_id, exhausted_at from app.operation where status = 'pending' and exhausted_at is not null order by exhausted_at;`.
2. Corrija a causa. O código do erro está em `contact.erase.dead` (`source_output`), guardada por 14 dias, e nos logs `job.failed`.
3. Confira se a mensagem já não foi eliminada por outro pedido (`erased_at` em `app.contact_message`).
4. Se a decisão for eliminar, uma pessoa com concessão ativa envia um novo pedido confirmado para a mesma mensagem, com outra `Idempotency-Key`: `POST /v1/admin/contact-messages/{id}/erasure`. Repetir a chave antiga só devolve a resposta original.

O pedido antigo continua `pending` e marcado. Não limpe `exhausted_at` nem reenvie o job pela fila: a decisão precisa passar pela autorização e pela auditoria do novo pedido. Um pedido confirmado continua valendo na restauração, mesmo que a decisão seja não eliminar, e hoje não há como cancelá-lo. Para o alerta da P3s, o worker exporta a gauge `portfolio.erasure.exhausted_pending`, com a quantidade de pedidos `pending` esgotados, sem IDs.

## Borda Nginx versionada (P3n)

A configuração de borda e contingência fica em [`infra/nginx`](../infra/nginx), com a mesma árvore de includes esperada em `/etc/nginx/portfolio/` em produção; nada é aplicado no Nginx real do host por esta fatia. `edge.conf` é o vhost normal (apex/`www`, TLS/Certbot existentes, redirecionamentos, API local, RUM e web), `contingency/contingency.conf` é o artefato web-only mantido fora de sites ativos e do Certbot (web externo congelado, `/v1/`, `/auth/` e `/rum/` locais) e `interim/interim.conf` é a referência do proxy interino pré-corte. `upstreams.conf` aponta o slot ativo (`a` por padrão; a promoção P3o troca o include atomicamente) e `external-target.conf` guarda o alias externo; os testes substituem apenas esses dados por upstreams falsos em sockets Unix. `snippets/redirects.conf` é gerado de `apps/web/src/i18n/legacy-redirects.ts` por `pnpm nginx:redirects` (`infra/nginx/generate-redirects.mts`), sem regra própria.

- **Blocos comuns:** `snippets/http-common.conf` concentra redirects de `$request_uri`, chave de cliente, upstreams, zonas `limit_req` e mapas de Origin; `snippets/apex-common.conf` concentra a matriz de erros/respostas próprias e todas as rotas locais (API, auth, RUM, health, mcp), incluído em borda, contingência e interino sem cópia manual. Os redirecionamentos usam `$request_uri` bruto com `absolute_redirect off`, preservando `%20`, `%3F`, `%23`, `%25`, `%0D` e UTF-8 no `Location` como a Vercel. Cada regra com caminho gera três linhas: o redirecionamento, só para destino que é caminho da mesma origem; o colapso de barras repetidas com `308`, como na Vercel (`//example.com/` responde `/example.com/`); e `400` local para o que sobra (por exemplo, contrabarra). O destino relativo só é seguro por causa disso: `//host` e `/\host` levariam o navegador a outra origem.
- **Caminhos protegidos e codificação:** `reject-dot-segments.conf` aplica o guarda também ao `$uri` decodificado sem parar no primeiro `?` (um `%3f` decodificado não escapa de `/%25%32%65%25%32%65/`); `apex-common.conf` aceita separadores ou codificações antes/depois dos prefixos (`^/+`, contrabarra, `%2f`/`%5c`, `%XX`), impedindo que `/v1%252fcontact-messages` ou `/%5cv1/contact-messages` alcancem o ramo externo. **Cabeçalhos e ramo externo:** `external-proxy.conf` aceita só GET/HEAD sem corpo (`proxy_pass_request_body off`, rejeita `Transfer-Encoding` ou `Content-Length` não zero com 400/405 locais; um GET HTTP/2 com corpo sem tamanho declarado segue sem corpo e sem `Content-Length`, porque o Nginx só mede o corpo depois das regras de recusa), usa `proxy_pass_request_headers off` com allowlist fechada (removendo estruturalmente `Cookie`, `Authorization`, `Proxy-Authorization`, `X-Api-Key`, todos os `X-Forwarded-*`, `Forwarded`, `X-Real-IP` e cabeçalhos internos), remove `Range` e `If-Range` juntos, usa HTTP/1.1, oculta `Set-Cookie`/HSTS do upstream e mantém HSTS próprio. `local-proxy.conf` sobrescreve `X-Forwarded-For: $remote_addr` (nunca `$proxy_add_x_forwarded_for`). `rum-proxy.conf` usa `proxy_http_version 1.1` (o gateway rejeita HTTP/1.0), envia só `Host`, `Content-Type`, `Origin` e `Accept` (sem `Content-Length` manual: corpo chunked/HTTP2 sem tamanho é bufferizado e enquadrado pelo Nginx em uma única requisição upstream) e oculta `Set-Cookie`.
- **Rotas locais e respostas próprias:** regex case-insensitive no bloco comum resolve `/v1/`, `/auth/`, `/rum/`, `/health/` e `/mcp/` em qualquer caixa, barra dupla ou codificação, inclusive separadores percent-decodificados (`%5c`, `%3b`, `%09`) e contrabarra crua, mantendo essas rotas locais; `reject-dot-segments.conf` recusa com 400, antes dos redirecionamentos e das locations, segmentos `.`/`..` com pontos, barras e contrabarras crus ou codificados, inclusive repetidamente (`%252e`) e na codificação dupla mista que Nginx decodifica para `%2e` em `$uri` (`%25%32%65`, `%25%32%66`); a query não é inspecionada, para não quebrar o retorno do OAuth. Respostas próprias do Nginx são JSON com HSTS e `Cache-Control: no-store`: 400 `bad_request`, 403 `origin_not_allowed`, 404 `not_found`, 405 `bad_request`, 413 `payload_too_large`, 415 `unsupported_media_type`, 429 `rate_limited` com `Retry-After`, 503 `unavailable` (destino fora do ar ou que estoura o prazo). Prazos de `connect`/`send`/`read`: `/v1/` 1/2/2 s; `/auth/` 1/2/15 s, porque o callback faz três chamadas em série ao GitHub sem prazo próprio e o código OAuth não pode ser reapresentado; RUM 1/2/5 s; externo 3/5/10 s, com novas tentativas limitadas a 10 s no total. `/v1/`, `/auth/` e RUM usam `proxy_max_temp_file_size 0`.
- **Compressão pública (borda):** `snippets/apex-common.conf` liga o módulo nativo `gzip` no contexto `server` do apex em edge, contingência e interino para HTML, CSS, JS, SVG, JSON, XML, manifest e texto público, nível 5, mínimo de 1.024 bytes, `gzip_vary on` e `gzip_proxied any`; `woff2`, fontes e imagens rasterizadas ficam fora de `gzip_types`. O `gzip on` global do `nginx.conf` do host (padrão Ubuntu 1.28.3) permanece intocado: colocar `gzip` em `http-common.conf` duplicava a diretiva e vazava política para outros sites; esse arquivo fica só com definições http-context namespaced (`$portfolio_*`, mapas, zonas `limit_req` e upstreams `portfolio_*`), sem diretivas de resposta/proxy/compressão/log. `/v1/`, `/auth/`, `/rum/` e respostas próprias (`own-response-headers.conf`) têm `gzip off` explícito para evitar BREACH; resposta externa já comprimida não é recomprimida. `Vary`, `ETag` fraco ao comprimir, 304, `Range`/206 e cabeçalhos de cache/segurança são cobertos em Nginx real (1.28.3 e 1.29) com mutação que liga `/v1`. `text/plain` é exigido na lista unitária de `gzip_types` (mutação que o remove reprova) e exercitado em Nginx real com `/notes.txt` público comprimido e `/auth/session` privado nunca comprimido, ambos acima de 1.024 bytes. A fixture do `nginx.conf` padrão do host Ubuntu (com `gzip on` e `client_max_body_size 1000M`) prova em Nginx real que edge, contingência e interino passam em `nginx -t` inclusive com o candidato real de `infra/deploy` (`stageCandidate`/`testCandidate`), que outro site no mesmo Nginx fica idêntico ao baseline (bytes e cabeçalhos, JSON sem compressão), e que a configuração também passa sem `gzip on` global.
- **Limites:** `limit_req_zone` usa `$portfolio_client_key` (`snippets/client-key.conf`): IPv4 exato e IPv6 agrupado por /64 após expansão de `::` (regras ancoradas por quantidade de hextets à direita; formas desconhecidas caem no endereço bruto). Padrões fixados por teste: contato `12r/m`, burst 5, `nodelay`; RUM `60r/m`, burst 20, `nodelay`; `limit_req_status 429`; `client_max_body_size 64k`; `client_body_buffer_size 128k` evita corpo em `client_body_temp_path` (o teste T42 falha com `1k` ao procurar `buffered to a temporary file` no log sanitizado). O Nginx apaga o arquivo temporário assim que o abre: para provar que ele não existiu, use o aviso no log ou o mtime do diretório, nunca a listagem.
- **Sanitizador de `error_log`:** o vhost envia o log por syslog Unix para `/run/portfolio/log/nginx-error.sock`, em nível `warn` (`access_log off`). [`infra/nginx/sanitizer.py`](../infra/nginx/sanitizer.py) é um processo local em Python 3 stdlib (Node `dgram` não suporta `AF_UNIX`/`SOCK_DGRAM` no Node 26), com `--socket`, `--output`, `--audit`, `--max-bytes` (padrão 10 MiB), `--keep` (padrão 5), `--max-total-bytes` (padrão `max-bytes × keep`) e `--flush-interval-ms` (padrão 1000). Não usa expressão regular sobre conteúdo do cliente: descarta tudo a partir do primeiro `", client:"`, grava só um catálogo fechado de mensagens conhecidas do Nginx, com o errno lido do último `failed (` e só se existir no sistema, e categoria genérica para o resto; falha fechado em UTF-8 inválido/NUL/envelope malformado/tag diferente de `portfolio`. Com o disco cheio, a linha parcial é desfeita e as contagens ficam em memória até haver espaço; se o processo parar antes, elas saem no stderr. Log e auditoria JSONL local (contagens por desfecho/severidade/motivo, sem conteúdo) rotacionam sob o teto total compartilhado; rajadas e descartes agregam por contagem; só o próprio socket é apagado (inode próprio), conflito com socket ativo ou arquivo comum é recusado, reinício com o Nginx ativo funciona e fila cheia não bloqueia o Nginx. Nada vai ao SigNoz.
- **Duplicidade:** [`infra/nginx/validate.mts`](../infra/nginx/validate.mts) exporta `findDuplicateConflicts` e aceita arquivo/`-T`: normaliza `443`/`0.0.0.0:443`/`*:443`, trata servidor sem `listen` como porta 80, recusa apenas `server_name` repetido no mesmo listen e `default_server` duplicado equivalente; outro vhost no mesmo `listen:443` é aceito. O `edge.conf` não usa `default_server`. A inspeção/fixture de `access_log`/`error_log` global e `default_server` do listen do apex fica na fatia T0/P3w; crit/alert e alerta no `error_log` global são testados na P3n.

## Orquestrador de slots e worker (P3o)

O orquestrador de promoção, rollback e aposentadoria fica em [`infra/deploy`](../infra/deploy), sem aplicar nada no Nginx, systemd, firewall ou rede do host real: os testes usam contêineres, redes e diretórios temporários descartáveis com `PORTFOLIO_DOCKER_CONTEXT` explícito (rootless localmente, `default` na CI). `state.mts` guarda os dois slots de cada serviço num único arquivo atômico (`web-state.json`, `worker-state.json`, etc.) escrito com temporário no mesmo diretório + `fsync` + `rename` + `fsync` do diretório, com estados `active`/`draining`/`retired`, geração, digest, contêiner, prazos, `terminationSentAt` e tentativas de aposentadoria; timestamps usam relógio injetável e cada operação adquire uma trava exclusiva de deploy (`DEPLOYMENT_LOCKED`). A trava é um único `flock` não bloqueante sobre `.deploy.flock`, arquivo permanente `0600` do diretório de estado, preso ao descritor do próprio processo (o binário `flock` do util-linux só o aplica ao descritor herdado e sai): o kernel admite um dono por vez e a libera no fechamento ou na morte do dono, então aquisição, recuperação e liberação usam o mesmo mecanismo, sem julgar nem remover caminho. `.deploy.lock` apenas descreve o dono ao operador e pode sobrar após um `SIGKILL` sem bloquear nada; sem o binário a operação falha fechada (`deployment_lock_unavailable`). **Nunca apague `.deploy.flock`**: outro arquivo no lugar seria outra trava. Uma escrita que o disco só aceite em parte falha. Uma falha antes do rename preserva o estado anterior e uma falha pós-rename restaura o estado anterior; `writeAtomic` só retorna sucesso quando o conteúdo em disco é o novo (se o fsync do diretório falhar também na restauração, o arquivo anterior já visível faz a operação rejeitar), mantendo a coerência com o include. Estado ausente ou corrompido é recusado sem inventar slot/ID. Promoção nova é recusada se qualquer slot estiver em `draining` (ou houver processo antigo em drenagem no histórico), exceto rollback que reativa o slot anterior ainda vivo; rollback recusa slot já sinalizado (`ROLLBACK_SLOT_SIGNALED`). `nginx.mts` usa `nginx -t -c <config-candidata>` numa árvore candidata (incluindo `sites-enabled`/`sites-available` quando presentes, com reescrita de caminhos em passe único sem reescrita encadeada), monta essa árvore em diretório privado `0700` preservando o modo de cada arquivo copiado (um arquivo `0600` de `sites-*` continua `0600`), grava o include ativo atomicamente (incluindo via hook de falha antes/depois do rename), roda `nginx -t` e `reload`, prova qual include a geração em vigor carregou e aguarda todos os PIDs que podem ter carregado o anterior sumirem no prazo configurável antes de `SIGTERM`, que é enviado só uma vez após gravar o marcador. **Prova da geração carregada:** o `SIGHUP` é assíncrono e pode ser aplicado muito depois do prazo, portanto PID novo não diz qual include o worker leu. A prova é por ordem, e a mesma em troca, restauração, `retire()` e `recover()`: (1) o include está gravado; (2) o master está ocioso em duas leituras seguidas (`SigBlk`, `SigPnd` e `ShdPnd` zerados em `/proc/<master>/status`: o master só desbloqueia sinais em `sigsuspend`, depois de concluir tudo o que recebeu), logo nenhum reload que tenha lido bytes anteriores está em curso; (3) os workers vivos são listados; (4) um reload é enviado e o master volta a ficar ocioso com todos os workers ativos substituídos, na mesma quantidade. Só os workers da lista, ou que estejam saindo, podem ter outro include. Limite conhecido: se o master recusar o reload logo após `nginx -t` aprovar e, no mesmo intervalo, todos os workers ativos caírem e forem recriados, a recriação se confunde com a troca. O rollback de um slot `draining` grava `retirementBlockedAt` antes de tocar no include, e o marcador só sai junto com a prova; sem ela `retire()` não sinaliza e tenta obtê-la com um reload próprio, assim como quando não há PIDs registrados. `retire()` relê o estado e exige que o include ativo aponte o slot ativo persistido (`STATE_CORRUPT` em divergência), então uma queda entre o rename do include e a gravação do estado nunca sinaliza o slot que o Nginx está servindo. **Regra de saúde:** nenhuma operação deixa um serviço pior do que o encontrou. Slot saudável é o que passa na sonda de prontidão naquele momento; contêiner vivo com sonda reprovada, `paused` ou em laço de reinício não está pronto (depois de um reinício, só volta a contar como pronto com 10 s de execução). Antes de qualquer reload, cada um dos outros serviços precisa estar comprovadamente no slot do include ou já ter o slot pronto nele; senão a operação é recusada com `recovery_required`, com o serviço no detalhe. Essas conferências e a prontidão do alvo são repetidas imediatamente antes do reload, porque o início do contêiner e o `nginx -t` levam tempo: um alvo que parou, ou um vizinho que mudou, faz a troca ser recusada sem reload. Um slot em `draining` só é sinalizado se o ativo estiver pronto, ou se nenhum dos dois servir: com o ativo não pronto e o anterior pronto, a aposentadoria é adiada (`active_slot_not_ready`). `rollback()` recusa um slot anterior vivo que não esteja pronto (`rollback_slot_not_ready`). Se uma troca falha e o slot anterior já não está pronto, ela não é desfeita: o alvo fica no ar e `recover()` conclui. **Conferência final:** sempre resta uma janela entre a última sonda e o reload ou o sinal. Por isso `promote`, `rollback`, `retire` e `recover`, na borda e no worker, terminam sondando de novo o slot ativo do serviço, de qualquer outro que o reload possa ter movido e, em `promote`, `rollback` e `retire` com slot em drenagem, de todo vizinho que respondia no início. Se ele não estiver pronto, saem o alerta `service-unavailable`, `alert: true` e a entrada em `unavailable` no retorno, mesmo com `retired: true`; numa operação que falhou, sai o alerta junto do erro. Falha ao observar um contêiner nunca conta como contêiner parado: a operação recusa ou adia com `slot_observation_failed`/`slot_unobservable`. Alertas de segundo limite (`second-limit-exceeded`, únicos por `alertedAt`, inclusive no histórico de processos vivos do worker) são emitidos quando `docker kill`/`SIGTERM` falha após o marcador, o slot não encerra ou o processo cai entre marcador e sinal; a causa redigida da falha de `terminate` sai em `onLog` (`deploy.nginx.terminate-failed`) e `retire()` propaga `alert`. Falha antes do commit restaura os bytes exatos do include e mantém o slot anterior ativo sem sinalizar o antigo, mas só termina o alvo que falhou com a prova da configuração restaurada e a ausência dos workers que podem tê-lo carregado (ou, sem reload próprio, se nenhum worker surgiu desde antes da troca). Caso contrário o alvo permanece vivo, com `deploy.nginx.restore-unconfirmed` no log e o alerta `failed-target-left-running`, ambos com o ID do contêiner; falha ao limpar a árvore candidata (por exemplo `EACCES`) é registrada em `deploy.nginx.candidate-cleanup-failed` sem perder o erro original nem impedir encerrar o alvo com prova ou alertá-lo com o ID. **Remoção de contêineres:** um único ponto de cada orquestrador faz `rm`, `stop` e `kill` de contêiner e só toca no que o estado registra ou na intenção durável (`retirementBlockedAt`) do slot ainda garante: é da CLI, não de terceiros. `init` chama `recover({ touchUnrecorded: false })`, que não remove nem encerra ID fora do estado, vivo ou parado; um parado não registrado fica, aparece em `orphans`, no problema `orphan_slot_container` com `cause` e no log `container-unproven`. Cada operação de borda e worker começa e termina removendo os contêineres parados do serviço que são comprovadamente da CLI e que o estado não usa como `active`, `draining` ou histórico, inclusive o alvo de promoção falha, cujo ambiente tem segredos (o status e os logs redigidos de todo contêiner removido são coletados antes e saem em `container-removed`). Os rótulos no Docker só dizem o que existe: uma remoção interrompida ou que falhou é retomada pela operação seguinte apenas se o estado ainda registra o contêiner ou se a intenção do slot continua gravada. Sem uma das duas, ele fica e sai como `orphan_slot_container`. Um nome registrado só vale por igualdade; um ID, também pelos seus primeiros dígitos, 12 ou mais ([`container-identity.mts`](../infra/deploy/container-identity.mts)). A remoção usa `docker rm -v`, sem `-f`: o próprio Docker recusa contêiner que não esteja parado. Falha é registrada em `container-remove-failed` e não muda o resultado. As saídas estão em [Recuperação do orquestrador](#recuperação-do-orquestrador). Depois de persistir o novo estado ativo, nenhuma falha de aposentadoria volta o include ou encerra o slot carregado: o novo slot permanece ativo e o antigo fica em `retired`/`draining` conforme o caso, sem segundo `SIGTERM`; `nginx.conf` global, Certbot e demais vhosts ficam intactos. Rollback durante `draining` reativa o slot anterior vivo sem reiniciá-lo e volta a receber tráfego. `worker.mts` exige estado persistido, valida IDs reais, não envia `SIGTERM` a contêiner já encerrado/ausente (marca-o `retired`), persiste o novo ativo/antigo drenando antes do sinal e sonda o novo mais uma vez logo antes de enviá-lo (se ele não estiver pronto, regrava o estado anterior e não sinaliza o antigo), encerra com `SIGTERM` drenante o novo worker se a gravação falhar ou se ele não ficar pronto, e só o remove com a saída confirmada (senão ele fica, com o ID em `deploy.worker.unused-left-running` e no alerta `failed-target-left-running`), mantém o novo ativo registrado se o sinal falhar e emite alerta único de segundo limite em `retire()` se o antigo sobreviver; espera `/health/ready`, drena os jobs já adquiridos no teto real de 13 s sem perda/duplicação sob sinais repetidos e, no rollback durante `draining`, sobe um contêiner novo com digest anterior, ID e geração próprios sem reativar nem sinalizar de novo o processo antigo, preservando processos ainda vivos no histórico. `runtime.mts` fornece os adaptadores Docker explícitos; cada comando Docker roda sem bloquear o processo e é abandonado no limite recebido (`reloadTimeoutMs` nos comandos do Nginx); variáveis de ambiente e segredos vão aos contêineres só por `--env-file` temporário `0600` (nunca em `argv`), cujo diretório leva boot, namespace, PID e início do dono no nome para que o início seguinte apague só os abandonados por processo comprovadamente morto, erros/inspeções são redigidos, falha de `docker kill` em `terminate` gera erro redigido, contêineres de borda e worker recebem rótulos de ambiente (`environmentId` obrigatório, rótulo `io.portfolio.p3o.environment`), serviço, slot, digest e geração, e todos os filtros de órfão, listagem e recuperação incluem o ambiente: duas pilhas no mesmo daemon não listam, não recusam por órfão nem encerram contêineres alheios; `DockerEdgeSlotRuntime` exige `readyCommand` não vazio e sem segredo antes de criar o contêiner e o grava no rótulo `io.portfolio.p3o.ready-command`, de onde qualquer processo o lê (contêiner sem o rótulo usa a sonda configurada em `runSpec` para o mesmo slot e digest); os segredos usados na redação vêm do ambiente do próprio contêiner, e os logs são omitidos se ele não puder ser lido: nenhuma operação depende da memória do processo que iniciou o contêiner. A prontidão distingue sonda reprovada de sonda que não pôde rodar, e o limite externo reserva folga para a coleta do diagnóstico em borda e worker; sonda que trava conta como reprovada; um início para slot com contêiner vivo órfão do próprio ambiente é recusado (`orphan_slot_container`) em ambos, e a lista é refeita depois do `docker start`: se outro contêiner aparecer vivo nela, o recém-criado cede o slot, enquanto contêineres conhecidos em `draining`/histórico do próprio slot são reconciliados no worker; falha ou estouro de prazo de `docker run` encerra o contêiner pelo nome com `SIGTERM`, espera a saída e só então o remove (sem saída confirmada, o erro o nomeia e ele fica), a prontidão revalida o status do contêiner após a sonda, `recover()` limpa resíduos da árvore candidata deixados por `SIGKILL`, e nenhuma operação remove contêiner com `-f`. Os estados/rollback preservam o rate limit compartilhado do contato em PostgreSQL entre os slots (`API_REPLICAS=1`), com chave HMAC e ausência de IP no banco/dump, e o socket órfão só é limpo no próprio slot após prova `ECONNREFUSED`. **Pendências da P3n encerradas na P3t:** `reject-dot-segments.conf` recusa segmentos `.`/`..` mesmo após `%3f` decodificado em `$uri`, `apex-common.conf` mantém locais as variantes `/v1%252f...` e `/%5cv1/...` (incluindo dupla codificação), `http-common.conf` fixa `rate`/`burst` (12r/m burst 5 e 60r/m burst 20, com mutações no teste unitário) e `client-key.conf` expande `::` corretamente, separando `/64` IPv6 distintos; o IP da produção não é publicado no guia (a tabela aponta para a zona Cloudflare e o inventário privado/T0).

**Verificar:** `pnpm test` roda os unitários de `infra/deploy/test/unit` (máquina de estados, falhas por etapa/pré e pós-commit, PIDs/prazos, rollback em draining, protocolo do worker, segredos fora de `argv`/erros redigidos e o título do guia); `PORTFOLIO_DOCKER_CONTEXT=rootless pnpm test:deploy` sobe Nginx, PostgreSQL 18, API e worker descartáveis e exercita tráfego contínuo com HTTP/1.1 keep-alive e HTTP/2 ociosos/GOAWAY, stream lento, falha real em cada etapa sob tráfego contínuo, restauração byte a byte, árvore candidata com `sites-enabled`, rollback durante `draining`, queda real do processo de rollback após rename/reload recusando `SIGTERM`, alvo falho mantido até os workers que o carregaram sumirem, aposentadoria falha pós-commit, socket órfão só no próprio slot, rate limit compartilhado entre duas gerações de API (6º envio em 429, outro cliente aceito, prontidão 200, UNLOGGED e dump sem IP, rajada real simultânea de 12 envios retida no store enquanto prontidão e outro cliente respondem) e fluxo contínuo de jobs no worker (órfão recusado e falha de `docker create` sem contêiner residual) (saída em <13 s, contêiner antigo encerrado em promoção/rollback, prontidão falha com limpeza e diagnóstico redigido). A CI tem o job `deploy` equivalente, em Docker rootful: os contêineres de teste que gravam sockets no bind mount usam o UID/GID do runner no rootful e `0:0` no rootless (`containerUser`), e falhas de prontidão incluem status/logs redigidos sem segredos.

### Recuperação do orquestrador

Execute as operações pela [CLI](#cli-de-operação-p3y); abaixo, `recover()` é o comando `recover`, e assim por diante. Nunca apague o estado, invente IDs nem sinalize um contêiner enquanto include e estado divergirem, e não edite o estado à mão: `nginx -T` lê os arquivos do disco, não a configuração carregada, e não serve de prova.

**Recuperação de `STATE_CORRUPT`, processo morto e alvo órfão (borda):** execute `recover()`. Ele sonda e decide o destino de todos os serviços antes de alterar algo, portanto uma recusa não muda estado, include nem contêiner. A decisão é uma só, por serviço, e depende do que está pronto agora:

| Slot do include | Outro slot | Destino do tráfego |
| --- | --- | --- |
| Pronto | Qualquer | O do include |
| Não pronto | Pronto, com digest e geração e, se estiver em `draining`, sem sinal enviado (`terminationSentAt`) | O outro, que passa a `active` |
| Nenhum pronto | Um contêiner vivo fora do registro ativo ainda pode estar no ar | Recusa: `recovery_slot_not_ready` |
| Nenhum pronto | Parado, ou comprovadamente fora do ar | O slot registrado fica, e o serviço sai em `unavailable` |
| Não observável | O tráfego pode não estar no slot do include | Recusa: `slot_observation_failed` |

**Contêiner e registro:** o estado só vale enquanto cada slot, ativo ou não, tem exatamente os contêineres que ele registra. Toda operação confere os dois slots do serviço antes de agir, e `promote` e `rollback` conferem de novo antes do reload. Um contêiner a mais recusa a operação com `orphan_slot_container` e os IDs. A exceção é um único contêiner vivo num slot aposentado da borda: `recover()` o adota pela tabela acima, se só ele estiver pronto, e só o encerra se a intenção do slot provar que é da CLI. Sem essa prova, como no contêiner que o Compose religa no boot, ele fica, e a saída é a linha de `not_recorded` abaixo.

**Intenção gravada antes de agir:** `promote` e `rollback` gravam `retirementBlockedAt` no slot de destino antes de criar o contêiner ou trocar o include. Só a prova o remove: na borda, a do include carregado com o slot vazio; no worker, o slot visto sem contêiner a mais. Enquanto ele existir, `status` e o timer saem com `3`, mesmo que alguém já tenha parado o contêiner, e a borda recusa outro contêiner no slot com `recovery_required`. O campo é opcional, então estados antigos continuam válidos.

**Diretório candidato:** cada operação que muda algo cria um diretório novo `.portfolio-candidate-XXXXXX`, modo `0700`, dentro de `stateDirectory`, e remove só esse, pela identidade (`dev`/`ino`) que viu ao criá-lo, com `lstat` e sem seguir links. Sobra de execução morta é reconhecida pelo prefixo, dono e modo dentro de `stateDirectory` e só então removida; não há diretório indicado pelo operador nem marcador. Um diretório alheio com o mesmo prefixo e outro modo, ou um link simbólico, fica. O que não pôde ser examinado ou removido também fica, com `deploy.cli.candidate-kept` no log, e a operação seguinte tenta de novo.

**Comando que sobrevive à CLI:** o `docker` ou o reload em curso continua depois de um `SIGKILL`. Todo comando filho herda uma segunda trava, `.deploy.children.flock`, que o kernel só libera quando o último deles termina. A operação seguinte, inclusive `status`, espera por ela até `timing.lateCommandTimeoutMs` (padrão 30 s) e então recusa com `late_command_running` e os PIDs, sem alterar nada. Nunca apague esse arquivo.

**Pedido que o Docker já aceitou:** a trava não cobre o que o daemon ainda executa depois que o cliente morreu. Por isso o início também tem dois passos: `docker create`, que não ocupa socket nem fila, e `docker start` pelo nome. Quem acha um contêiner só criado o remove antes de seguir, e o `start` atrasado falha porque ele não existe mais. Se o `start` chegar antes, o contêiner é visto vivo.

**Onde a CLI pode morrer, e o que fica:**

| Operação e ponto | O que fica | `status` | Saída |
| --- | --- | --- | --- |
| `promote` ou `rollback` para slot aposentado, antes da intenção | Nada | `0` | Repita |
| Depois da intenção, com o `create` pendente ou nem enviado | A intenção. Um `create` atrasado deixa um contêiner que nunca roda | `3`: `loaded_include_unproven` (borda) ou `operation_unfinished` (worker) | Borda: `recover`. Worker: `retire` ou a nova operação. O contêiner só criado some na operação seguinte do serviço enquanto a intenção estiver no slot; se ela já saiu, siga a linha de `it was created and never started` abaixo |
| Com o `start` pendente ou concluído, até a troca do include (borda) ou a gravação do estado (worker) | A intenção e um contêiner fora do registro, criado ou vivo | `3`: também `orphan_slot_container` | Borda: `recover`. Worker: se `retire` recusar, sinalize o ID do erro e repita |
| Borda, entre a troca do include e a gravação do estado | Include no destino e estado no anterior | `3`: `include_diverges_from_state` | `recover`, que conclui a troca se o destino estiver pronto |
| Borda, `rollback` para slot em `draining`, da intenção à gravação do estado | A intenção no slot em `draining`; o include pode divergir | `3` | `recover` |
| Borda, ao desfazer uma troca, ou desfeita sem prova | Include anterior, e o Nginx pode usar o destino, vivo ou já parado | `3`: `loaded_include_unproven` | `recover` |
| Estado gravado, antes do marcador `terminationSentAt` | Anterior em `draining` | `0` até o segundo limite | `retire` |
| Entre o marcador e o sinal, ou com o sinal pendente (no worker, desde a gravação do estado) | Anterior em `draining`, com sinal incerto | `0` até o segundo limite | Linha de `termination_pending` abaixo |
| Depois da saída do anterior, antes de `retired` ou da remoção | Contêiner parado | `0` até o segundo limite | `retire` |
| `retire` | As três linhas anteriores, ou só um reload a mais | Igual | `retire` |
| `recover`, em qualquer ponto | Estado e include já no destino, sem prova, ou um contêiner fora do registro por encerrar | `3` até a prova | `recover` |
| `init`, entre dois arquivos | Parte dos estados, com a intenção no slot vazio | `3`: `state_missing` | `init` |
| `init`, no `recover` final | Os quatro estados, sem prova | `3`: `loaded_include_unproven` | `recover` |
| Qualquer operação que muda algo, entre criar e remover o diretório candidato | Um `.portfolio-candidate-*` privado em `stateDirectory` | `0` | Segue; a próxima operação reconhece e remove |

Limite conhecido: um `docker kill` já aceito pelo daemon, com o cliente morto antes da resposta, ainda pode parar um alvo de troca falha que `recover` adotou porque o ativo caiu. O comando seguinte acusa `active_slot_stopped`, e a saída é `promote`. Os demais efeitos tardios são inofensivos: `create` nunca roda, `start` é anulado ou visto, e a prova do include já conta com um reload atrasado.

**Dois slots prontos:** vale o include, que guarda a última intenção do operador. Uma promoção ou um rollback interrompido depois da troca do include é concluído; interrompido antes dela, ou desfeito por falha, continua desfeito.

**Um serviço pode impedir o reparo de outro:** o reload vale para todos, então a recusa de um serviço (linhas "Recusa" da tabela) interrompe o `recover()` inteiro, sem alterar nada. Resolva o contêiner do detalhe do erro, em geral com `docker stop <containerId>`, e repita: o serviço dele sai em `unavailable`, e os demais são reparados. Só não impede os outros o serviço que está comprovadamente onde o include diz, mesmo parado.

Depois ele recarrega, prova a geração, sonda de novo e, só com o destino ainda pronto, encerra o contêiner vivo fora do estado que a intenção do slot prova ser da CLI. Remove os parados e aposenta o slot em `draining` cujo contêiner já parou. Pode ser repetido e interrompido em qualquer ponto. **`unavailable` não é sucesso:** cada serviço listado gera o alerta `service-unavailable`, o retorno traz `alert: true`, e o log é `deploy.nginx.recovery-incomplete` em vez de `deploy.nginx.recovered`. Se `recover()` falhar, o mesmo alerta sai para cada serviço que pode estar fora do ar: quando o Nginx pode estar em mais de um slot, basta um deles não estar pronto. O roteiro completo é:

1. `recover()` até concluir, seguindo a tabela de sinais se ele recusar.
2. Se a versão que ficou no ar for defeituosa apesar de pronta, e o slot anterior ainda estiver em `draining`, `rollback(<serviço>)`.
3. `retire(<serviço>)` até `retired: true`.
4. `promote(<serviço>, <digest>)`, que também substitui um serviço listado em `unavailable`.

| Sinal | Causa | Saída |
| --- | --- | --- |
| `STATE_CORRUPT` em qualquer operação | Queda entre a troca do include e a gravação do estado | O roteiro acima |
| `orphan_slot_container` ou alerta `failed-target-left-running` na borda | Alvo de uma troca que falhou ou foi interrompida ainda vivo; o ID está no log. **Não o pare à mão:** o Nginx pode estar usando só ele, e pará-lo tira o serviço do ar. Com `previous_slot_not_ready`, ele está no ar de propósito. Com `recovery_required`, desfazer a troca tiraria do ar o serviço vizinho | `recover()`. Se devolver `terminated: false`, `reason` diz por quê: `old_worker_pids_alive`, repita quando as conexões longas terminarem; `active_slot_not_ready`, corrija o slot ativo e repita; `termination_failed`, confira o Docker e repita; `not_recorded`, siga a linha seguinte. Sem `reason`, repita |
| `orphan_slot_container` em slot aposentado da borda, com `reason: not_recorded` em `orphans` de `recover` | Um contêiner que a CLI não prova ser dela, em geral o que `portfolio.service` religou no boot. `recover` nunca o encerra, por mais que seja repetido. O motivo só sai quando o slot ativo está pronto e nenhum worker do Nginx pode usar o contêiner, ou quando ele já está parado: encerrá-lo não tira o serviço do ar | `docker stop <containerId>`, depois `docker rm <containerId>`, sem `-f`, e `recover()` até sair com `0`. Então repita a operação |
| `orphan_slot_container` com `cause` `it was created and never started` | Um `docker create` atrasado de uma operação morta, ou do Compose; ele nunca rodou. Com a intenção no slot, a operação seguinte o remove. Sem ela, nem `retire` nem `docker stop` o tiram | Confira que `docker inspect --format '{{.State.Status}} {{.Name}}' <containerId>` mostra `created` e o nome citado em `problems`. Então `docker rm <containerId>`, sem `-f`: se ele tiver iniciado nesse meio-tempo, o Docker recusa, e vale a linha anterior |
| `orphan_slot_container` na borda, com `that the state does not record` | Contêiner a mais no slot ativo ou em `draining` (`containerIds` no detalhe). Os dois disputam o mesmo socket, e a sonda não diz qual atende | Se o slot do detalhe estiver aposentado, rode `recover()` e siga a linha de `not_recorded`. Senão, pare o do detalhe com `docker stop <id>`. Se `status` acusar o registrado, ou o site não responder, `docker restart <id registrado>` refaz o socket. Depois, repita a operação |
| `loaded_include_unproven` em `status`, ou `recovery_required` com `did not end` | Uma operação da borda morreu, ou foi desfeita sem prova; o Nginx pode estar num slot que ninguém registra, até com o contêiner já parado | `recover()` |
| `orphan_slot_container` em `recover()`, com `more than one container runs in` | Dois contêineres vivos num slot que o estado dá como aposentado (`containerIds` no detalhe). `recover()` não escolhe entre eles | Compare `docker inspect --format '{{.State.StartedAt}} {{index .Config.Labels "io.portfolio.p3o.digest"}}' <id>`. Pare com `docker stop` o de `StartedAt` mais recente: os processos do Portfolio recusam assumir um socket em uso, então quem atende é o mais antigo. Se o mais antigo reprovar na sonda ou tiver um digest que não deve ir ao ar, pare-o também; a sonda passa pelo socket comum, portanto só diz algo sobre um deles com o outro parado. Depois, `recover()` |
| `retire-deferred` com `loaded_include_unproven` | Falta a prova da geração carregada | Corrija o que impede o reload (`nginx -t`, `error_log`, master parado ou lento) e repita `retire()` |
| `retire-deferred` com `old_worker_pids_alive` | Conexão longa em worker antigo, ou PID registrado reutilizado após reinício do Nginx | Aguarde a conexão; se persistir sem conexão longa, `recover()` renova a lista e depois `retire()` |
| `recovery_required`, em recusa ou em `retire-deferred` | O serviço do detalhe (`blocking_service` no log) pode estar no ar em outro slot, e um reload mudaria isso; não é defeito do reload | `recover()` e repita a operação |
| Alerta `service-unavailable`, ou `unavailable` não vazio no retorno | O slot ativo não estava pronto no fim da operação; `reason` diz se ele parou, não está pronto ou não pôde ser observado. Numa promoção ou rollback, a versão nova caiu depois da última sonda. O serviço listado pode ser um vizinho que respondia no início da operação | Borda: roteiro acima; `recover()` leva o tráfego ao slot anterior se ele ainda estiver pronto. Worker: `retire()` e `promote()` de uma versão boa; os jobs esperam na fila. Se foi só falha de observação, restabeleça o Docker e repita |
| Falha em `readiness` com `is no longer ready` | O alvo parou entre a prontidão e o reload, ou o worker novo parou antes do sinal | Nada foi trocado, e a versão anterior segue em serviço: corrija a nova e promova de novo |
| `recovery_slot_not_ready` | Nenhum slot está pronto, e o do detalhe está vivo e pode receber o tráfego, mas reprovou na sonda, pode ter sido sinalizado ou não tem digest e geração (`reason` no detalhe) | Corrija-o e repita `recover()`; ou inicie o ativo registrado com `docker start <id>`; ou desista dele com `docker stop <containerId do detalhe>` e siga o roteiro até promover uma versão nova. **Exceção:** se o ativo registrado foi parado por causa de `image_refused`, ele não pode voltar, então não use `docker start` nele: corrija ou pare o contêiner do detalhe. Parar é decisão sua, a CLI nunca o faz aqui |
| `slot_observation_failed` | O Docker não respondeu, ou a sonda não pôde rodar no contêiner do detalhe; nada foi alterado | Rode `docker inspect <id>` e `docker exec <id> true`. Se ambos falham, restabeleça o Docker e repita. Se só o `exec` falha, o contêiner não voltará a ser observável: `docker stop <id>` e `recover()`, que leva o tráfego ao outro slot se ele estiver pronto. O serviço fica fora do ar entre os dois comandos se era esse contêiner que respondia |
| `late_command_running` | Um comando de uma operação morta ainda não terminou (`commands` no detalhe, com PID e linha de comando). Nada foi feito | Aguarde e repita. Se persistir, confira se o Docker responde (`docker info`) e encerre o comando com `kill <pid>`; depois siga a tabela de quedas pela operação que morreu |
| `rollback_slot_not_ready` | O slot anterior está vivo, mas não pronto | Corrija-o, ou `retire()` e promova outra versão |
| `image_refused` em `rollback` da borda, com o slot anterior em `draining` | O contêiner do slot anterior ainda roda, e o `rollback` só lhe devolveria o tráfego. A imagem dele tem conteúdo de teste, não é a do digest registrado ou não pôde ser lida; nada foi alterado, e o ativo segue como estava | Se o erro for de leitura, restabeleça o Docker e repita. Senão, com o slot ativo pronto, `retire()`: o anterior não deve voltar. Com o ativo fora do ar, siga a linha de `recover()` |
| `deployment_failed` na etapa `startup`, em `promote` ou em `rollback` que cria um contêiner | A operação cria um contêiner novo e parou antes de ele entrar em serviço. É o caso de `promote`, do `rollback` da borda para um slot já aposentado e do `rollback` do worker **sempre**, também com o anterior em `draining`: o worker nunca reativa um contêiner. A recusa da imagem é só uma das causas, e quem diz qual é a mensagem. O tráfego, o contêiner ativo, um em `draining`, os digests registrados e as imagens ficam como estavam; o contêiner **parado** do slot aposentado já pode ter sido removido, o que não tira o caminho de volta | `has test content`, `is the image with test content` ou `does not have the digest`: não repita com esse digest; se era um `rollback`, a versão anterior não deve voltar. Se era o do worker com o anterior ainda em `draining`, `promote()` recusa com `promotion_blocked_by_draining` até terminar toda a drenagem, também a de processos mais antigos: antes, `retire(worker)` até `retired: true`, seguindo as linhas de `retire-deferred` se ele adiar. Só então `promote()` de outro digest aprovado. `is not on this machine`: baixe a imagem com `docker pull` pelo digest e repita. Outra falha do Docker, como a do `create`: restabeleça-o e repita |
| `image_refused` em `recover()` | O `recover` levaria o tráfego ao contêiner do detalhe, que tem a imagem recusada ou ilegível: é o do include, o único pronto, ou o registrado que o Nginx pode já ter deixado. Nada foi alterado. Se o include e o estado divergirem, `retire()` e `promote()` também recusam (`STATE_CORRUPT`) | Se o erro for de leitura, restabeleça o Docker e repita. Senão, a CLI não para o contêiner por você: ele pode ser o que responde agora. Veja se o outro slot está pronto e pare o recusado com `docker stop <containerId>`; confirme `exited` com `docker inspect --format '{{.State.Status}}' <containerId>` e rode `recover()`. Com o outro slot pronto e admitido, o tráfego vai a ele; com os dois parados, o serviço sai em `unavailable`. Se o outro estiver vivo, mas não pronto, e a rota não estiver provada, `recover()` recusa de novo, agora com `recovery_slot_not_ready` sobre ele: siga essa linha, sem religar o recusado, e repita `recover()`. **Só promova depois da reconciliação:** `recover()` terminou sem `error`, e `problems` não traz `include_diverges_from_state` nem `loaded_include_unproven` (`active_slot_stopped` pode ficar). Antes disso `promote()` recusa. O serviço fica fora do ar entre os comandos se era o recusado que respondia |
| `retire-deferred` com `active_slot_not_ready` | A versão nova não está pronta e a anterior ainda está, em `draining` | `rollback(<serviço>)`, ou `recover()`, que também leva o tráfego à anterior; ou corrija a nova e repita `retire()` |
| `retire-deferred` com `slot_unobservable` | O Docker não respondeu sobre um dos slots | Como em `slot_observation_failed`, e repita `retire()` |
| `recover-generation` | O Nginx não aplicou o reload no prazo | Nada foi sinalizado; corrija o Nginx e repita |
| `retire-deferred` com `termination_pending` e contêiner vivo além da drenagem (borda ou worker) | Queda, ou falha do Docker, entre o marcador `terminationSentAt` e o sinal; o orquestrador nunca repete um sinal incerto | Confirme que o contêiner ativo está pronto (sem alerta `service-unavailable`) e então `docker kill --signal SIGTERM <container_id do log>` uma vez, aguarde a saída e execute `retire()`. O marcador só é gravado depois que os workers do Nginx saíram do slot, e um segundo `SIGTERM` não interrompe a drenagem |
| O processo morreu na última sonda do worker: `worker-state.json` traz o novo como `active` e o antigo em `draining`, mas o antigo nunca recebeu o sinal | `SIGKILL` ou queda entre gravar o estado e sinalizar | Se o novo está pronto, siga a linha de `termination_pending`. Se não está, `rollback(worker)` sobe um contêiner novo com o digest anterior; depois envie `docker kill --signal SIGTERM` uma vez ao antigo, aguarde a saída e execute `retire(worker)` |
| `orphan_slot_container` ou alerta `failed-target-left-running` do worker | Queda antes de registrar o worker novo, ou saída dele não confirmada; ele já pode ter adquirido jobs. Todas as operações do worker recusam enquanto ele existir | Confirme que o ID não está em `worker-state.json`, `docker kill --signal SIGTERM <id>`, aguarde a saída (até 13 s) e `docker rm -v <id>` |

### CLI de operação (P3y)

`node infra/deploy/cli.mts [--config <arquivo>] <comando>` executa uma operação por processo, com a trava de deploy. Roda no host, por [exceção à regra dos jobs](decisoes.md) que vale só para a CLI e para o timer do `retire`, porque precisa dos processos do Nginx: exige Node 26 instalado no host com versão fixada e verificada, fora do `PATH` geral, o cliente Docker e `flock`, e nenhuma dependência npm.

| Comando | Efeito |
| --- | --- |
| `status` | Lê estado, include e saúde atual, sem alterar nada. Também usa a trava |
| `init` | Só na primeira instalação: grava os `<serviço>-state.json` que faltam |
| `promote <serviço> <sha256:...>` | Promove o digest no outro slot. A imagem já precisa estar no host (`docker pull`) |
| `rollback <serviço>` | Volta ao slot anterior em `draining`, ou ao digest anterior em um contêiner novo |
| `retire [<serviço>]` | Conclui aposentadorias pendentes; sem serviço, percorre os quatro. Repetir é seguro |
| `recover` | Repara a borda inteira. O worker não tem `recover`: use `retire`, `rollback` e `promote` |

| Saída | Significado |
| --- | --- |
| `0` | Concluído, e a conferência final não achou nada errado na instalação |
| `1` | Falhou ou foi recusado; `error.code` é o sinal da tabela de recuperação |
| `2` | Argumento ou configuração inválida; nada foi feito |
| `3` | Terminou, mas gerou alerta ou a conferência final achou algo, listado em `problems` |
| `75` | Outra operação tem a trava; nada foi feito, e `error.details.owner` diz qual |

**Conferência final:** todo comando termina nela, ainda com a trava, e é ela que decide entre `0` e `3` ([`command.mts`](../infra/deploy/command.mts)). Ela não confia no retorno da operação: observa de novo o Nginx, o include, os quatro estados, os contêineres, os prazos e os órfãos. O que não pode ser observado conta como problema. Por isso, uma promoção correta de um serviço sai com `3` se outro estiver fora do ar; `problems` diz qual.

| `problems[].code` | Significado |
| --- | --- |
| `nginx_unobservable`, `nginx_without_workers` | O master não foi identificado, ou não há worker atendendo |
| `active_slot_stopped`, `active_slot_not_ready`, `active_slot_unobservable` | O slot ativo não responde, ou não pôde ser sondado |
| `include_diverges_from_state`, `include_without_slot`, `loaded_include_unproven` | Não há prova de que o Nginx usa o slot ativo: `recover` |
| `orphan_slot_container` | Contêiner que o estado não registra, criado pelo orquestrador ou pelo Compose, em qualquer dos dois slots. Com `cause`, foi só criado (linha de `it was created and never started` na [recuperação](#recuperação-do-orquestrador)) ou está parado e tem rótulos nossos (`docker rm -v <id>` depois de conferir que não é da operação em curso; `recover` o relata como `orphans` com `terminated: false` sem removê-lo sem prova) |
| `operation_unfinished` | Uma operação do worker morreu depois de começar: `retire worker` |
| `second_limit_exceeded` | Slot ou processo antigo além do segundo limite: `retire` |
| `state_missing`, `state_corrupt`, `state_unreadable`, `slot_unobservable`, `inspection_failed` | Estado ou Docker não puderam ser lidos |

O stdout tem uma linha JSON com o resultado; logs e alertas saem em JSON no stderr. `retired: false` sem nada em `problems` sai com `0`: o slot anterior segue em `draining` dentro do prazo, novas promoções do serviço são recusadas e `retire` conclui depois. `retire` sem serviço mantém a trava do primeiro ao último. Se um serviço falhar, os demais são percorridos, `error` traz a primeira falha e `result` traz todos. Os segredos do Compose são redigidos, e a mensagem de um `docker compose config` que falha é omitida, porque cita linhas dos arquivos de ambiente.

**Interrupção:** `SIGINT`, `SIGTERM`, `SIGHUP` e `SIGQUIT` não interrompem uma operação em curso, nem quando atingem o grupo de processos, como no Ctrl-C ou na queda do SSH: todo comando filho roda em sessão própria ([`process.mts`](../infra/deploy/process.mts), único lugar que cria processos). Só `SIGKILL` interrompe, e a [recuperação](#recuperação-do-orquestrador) cobre esse caso.

**Imagem admitida (CA-40):** antes de criar um contêiner, a CLI lê a imagem do digest pedido, não a que o Compose nomeia, e recusa se ela não tiver esse digest em `RepoDigests`, tiver a [marca de conteúdo de teste](#imagens-de-release-e-artefatos-oci-p3l) ou o nome dela. Isso vale para `promote` e para o `rollback` que sobe o digest anterior: na borda, só com o slot já aposentado; no worker, sempre. Um contêiner que já roda não passa por esse início, então `init`, o `rollback` da borda para slot em `draining` e o `recover` conferem a imagem que ele roda de fato (`.Image`) e se a referência dele é a do digest registrado; nos dois últimos, a recusa é `image_refused`. O `recover` confere todo contêiner vivo a que o reload daria tráfego, **inclusive o registrado como ativo**: se o include, um contêiner fora do registro ou a intenção gravada mostram que o Nginx pode tê-lo deixado, ele não conta como em serviço. Só fica sem conferência o ativo cuja rota está comprovada, porque o reload não muda nada para ele. O mesmo vale para um vizinho que o reload de outro serviço moveria (`recovery_required`). A recusa não cria contêiner nem deixa mudança no estado ou no include. No `promote`, e no `rollback` que sobe o digest anterior, ela sai como `deployment_failed`, na etapa `startup`, e vem **depois da limpeza** com que toda troca começa: se sobrou o contêiner **parado** do slot aposentado, ele já foi removido. Isso não tira o caminho de volta: o contêiner ativo, o que está em `draining`, os digests registrados e as imagens ficam, e o `rollback` depois da aposentadoria sempre cria um contêiner novo. Rótulo do serviço ou do contêiner não serve de prova.

**Digest não verificado:** além disso, `promote` confere só os rótulos de versão e commit da imagem. Ele avisa em `warnings` (`release_manifest_not_verified`) que o digest não foi comparado com o manifesto final selado, que ainda não é gerado. Compare-o à mão com a release aprovada.

**Configuração:** `/etc/portfolio/deploy.json`. `dockerContext` e `environmentId` são obrigatórios; os demais padrões, com os caminhos de produção e os prazos, estão em [`config.mts`](../infra/deploy/config.mts). Opção desconhecida é recusada, assim como valor vazio (salvo `nginx.cgroup`, `nginx.configFile` e os dois `*VirtualDir`, em que ele tem sentido próprio), com espaço nas pontas ou caminho relativo. `dockerContext`, `environmentId`, `compose.projectName` e `nginx.includeName` são nomes sem espaço. Nunca mude `environmentId` depois da instalação: os contêineres existentes deixariam de ser reconhecidos. `nginx.configPath` não pode ter espaço: o Nginx só mostra os argumentos do master unidos por espaços. `nginx.candidateDir` não existe mais e é recusada como opção desconhecida, com o motivo: cada operação cria o próprio diretório dentro de `stateDirectory`. Arquivo comum onde se espera diretório, diretório onde se espera arquivo, ou caminho que o sistema não deixa examinar (sem permissão, em laço, abaixo de um arquivo) sai com `2` ao ler a configuração, sem tocar em nada.

**Caminhos de confiança:** `stateDirectory`, `nginx.portfolioDir`, `compose.file`, `compose.envFile`, `compose.signozEnvFile`, `nginx.binary`, o programa de `nginx.command` (o primeiro item), `nginx.configPath`, `nginx.configFile` e o próprio `deploy.json` só valem se ninguém além de root e do usuário da CLI puder trocar o que há neles. A CLI percorre o caminho como foi escrito, link a link, e recusa com `2`:

- diretório, link ou arquivo de outro usuário em qualquer ponto, mesmo `0755` ou com sticky: o dono de um diretório pode trocar o que está dentro dele;
- diretório do caminho com escrita de grupo ou outros sem o bit sticky (`/tmp` de root é aceito), e nome que ainda não existe num diretório compartilhado, porque outro usuário poderia criá-lo antes;
- link pendente, laço de links e, nos campos de `deploy.json`, `..` (em `--config` ele é resolvido antes de conferir e ler).

No fim do caminho, `stateDirectory` (se já existir) e `nginx.portfolioDir` são diretórios do usuário da CLI, não links, e nenhum dos dez aceita escrita de grupo ou outros: com umask `002`, crie os arquivos com `0644` e os programas com `0755`, ou menos.

**Instalação padrão:** os arquivos da [tabela de implantação](#compose-redes-e-boot-p3m) são de root, então a CLI só os aceita quando executada como root. O `tmpfiles.d` cria `/var/lib/portfolio` como `root:root` `0755`, e a CLI cria `deploy/state` com `0700` na primeira operação. Copie como root, com umask `022` e sem preservar dono nem modo (`cp -r`, não `cp -a`): um checkout feito com umask `002` tem arquivos `0664`, que a CLI recusa.

**Recusa numa emergência:** ela vale para todos os comandos, inclusive `status` e `recover`. `error.message` traz a opção, o caminho que falhou e o motivo, com o `uid` ou o modo encontrado: por exemplo, `nginx.binary must not be writable by group or others: /opt/x/nginx has mode 0775`. Corrija o dono ou o modo desse caminho (`chown root`, `chmod go-w`) e repita. Se outro usuário podia escrever nele, confira o conteúdo antes.

**Só visto pelo Nginx:** com `nginx.command` e `nginx.configFile` definidos, `nginx.configPath` é o caminho no ambiente do comando (um contêiner, por exemplo) e a CLI não o confere; ela lê e confere `configFile`. Nos demais casos `configPath` é do host e é conferido. Se `nginx.command` rodar no próprio host, como `sudo`, deixe `configFile` vazio para manter a conferência. `nginx.binary` absoluto é sempre conferido no host, mesmo com `nginx.command`; se não existir ali, é aceito.

**O que a verificação de confiança não cobre** é responsabilidade do operador. Os caminhos padrão de produção da tabela ficam em diretórios de root; ao trocá-los, mantenha isso. Os efeitos marcados com † foram deduzidos por leitura do código e do comportamento documentado do Nginx, do Docker e do sistema, sem reprodução.

| Caminho | O que pode fazer quem o troca |
| --- | --- |
| Programa sem barra em `nginx.binary` ou `nginx.command`, e `docker`, `flock`, `sh` e os demais achados no `PATH` | Executar código como o usuário da CLI †. Caminho relativo com barra é recusado, mas o `PATH` do operador não é conferido |
| Argumentos de `nginx.command`: em `sudo`, `env` ou `docker`, só esse primeiro programa é conferido | Executar o programa trocado com os privilégios que o primeiro lhe der † |
| Arquivos que o `nginx.conf` inclui, `nginx.stagedDirs` e o `nginx.configPath` só visto pelo Nginx | O `nginx -t` os lê: `load_module` no contexto principal carrega código como quem o executa, e as diretivas de log criam arquivos † |
| `nginx.candidateVirtualDir` | Se não levar ao `stateDirectory`, o `nginx -t` lê outra configuração, com o mesmo efeito † |
| `nginx.pidFile` | Com `nginx.cgroup` vazio, um processo que imite o título do Nginx pode falsear a prova de reload e antecipar a parada do slot anterior †. O padrão define o cgroup |
| `compose.projectDirectory` | É a base dos caminhos relativos do Compose; o de produção só usa absolutos |
| Caminhos citados no Compose (`env_file`, montagens) | Mudar o ambiente e os arquivos dos contêineres e, com isso, o que eles executam † |
| `HOME` e `DOCKER_CONFIG` do operador, que a CLI repassa ao Docker | Trocar os plugins, como o `docker compose`, e executar código como o usuário da CLI †. São ambiente do operador, como o `PATH`, e não configuração da CLI |
| `TMPDIR` do operador, se definido | Trocar o arquivo de ambiente temporário de um contêiner novo †. O padrão é `/tmp`, de root com sticky |

Exemplo mínimo de `deploy.json`:

```json
{
  "dockerContext": "default",
  "environmentId": "production",
  "stateDirectory": "/var/lib/portfolio/deploy/state",
  "nginx": { "candidateVirtualDir": "/var/lib/portfolio/deploy/state" }
}
```

`nginx.candidateVirtualDir` diz onde o Nginx vê o `stateDirectory` (vazio significa o mesmo caminho). Um vhost com include relativo exige o diretório dele em `nginx.stagedDirs`. Diretório declarado ali precisa existir, senão a CLI sai com `2`; só os dois padrões podem faltar, e o que faltar é ignorado.

`dockerContext` precisa ser o mesmo contexto das unidades, que usam `PORTFOLIO_DOCKER_CONTEXT=default`. Se `portfolio.env` trocar essa variável, troque os dois: em contextos diferentes, a CLI não vê os contêineres que o Compose iniciou.

**Variáveis do Compose:** a CLI renderiza o arquivo inteiro, como `portfolio.service`, e um teste reprova se os arquivos lidos por ela e pela unidade divergirem.

| Arquivo | Quem lê | Obrigatório |
| --- | --- | --- |
| `portfolio.env` (`compose.envFile`) | CLI e todas as unidades que chamam o Compose | Sim: o Compose recusa a falta |
| `signoz.env` (`compose.signozEnvFile`) | CLI e as mesmas unidades | Não, mas quatro variáveis `SIGNOZ_*` são obrigatórias e precisam estar nele ou em `portfolio.env` |
| `alerts.env` | Só `portfolio-telemetry.service` (no Compose) e `portfolio-alerting.service` | Não para a CLI: só o serviço de alertas do SigNoz usa essas variáveis, todas com padrão |
| `env_file` de cada serviço (`api.env`, `worker.env`, `local-backup.env` e os demais) | O próprio Compose, ao renderizar, na CLI e nas unidades | Não: todos são `required: false` |

Com a mesma variável nos dois primeiros, vale `signoz.env`, mesmo vazia. O ambiente do operador não conta. Se faltar uma variável, a mensagem diz qual e em quais arquivos foi procurada; `init`, `promote` e `rollback` recusam com `compose_unavailable`, e os reparos seguem. Nenhum contêiner de slot recebe variável que o próprio serviço não declara.

**Formato desses dois arquivos:** nas unidades quem os lê é o systemd, e na CLI, o Compose. Eles divergem em `$`, `\`, comentário depois do valor, `export` e valor em várias linhas. A CLI só aceita o que os dois leem igual e recusa o resto com o arquivo e a linha, sem citar o conteúdo. Escreva `NOME=valor` em uma linha; se o valor tiver `$`, `\` ou `#` depois de espaço, use aspas simples. A comparação foi feita com o leitor do systemd 259 e o Compose 5.8.

**O que cada contêiner recebe:** a especificação vem do próprio [`compose.production.yml`](../infra/compose/compose.production.yml), renderizado a cada comando, sem cópia: política de reinício, CPU, memória, logs, redes, montagens, usuário e ambiente. [`compose-spec.mts`](../infra/deploy/compose-spec.mts) recusa opção que não sabe expressar. `SERVICE_VERSION` e `SERVICE_COMMIT_SHA` vêm dos rótulos da imagem, porque um rollback roda uma versão diferente da descrita em `portfolio.env`. A montagem usa `--mount`, que falha se a origem não existe. Sem o Compose, `promote`, `rollback` e `init` recusam; `status`, `retire` e `recover` seguem, mas os contêineres criados pelo Compose, sem o rótulo da sonda, ficam `unobservable`. A sonda do worker lê a porta do ambiente do próprio contêiner, então não depende do Compose atual.

**Laço de reinício:** com `unless-stopped`, o contêiner que falha fica `restarting`. Ele conta como vivo, ocupa o slot e nunca fica pronto; depois de uma queda, volta a contar como pronto com 10 s de execução. O `SIGTERM` enviado pelo Docker encerra o laço, e o contêiner não volta, seja qual for o código de saída.

**Nginx do host:** [`host-nginx.mts`](../infra/deploy/host-nginx.mts) só aceita o master do PID file se ele executa o arquivo configurado, está neste namespace de PID e no cgroup `nginx.cgroup`; um PID file trocado ou velho é recusado sem sinal. Contam como workers os filhos dele, os do outro master de uma atualização de binário (`USR2`) e os que um master morto deixou no mesmo cgroup. Limite: um worker abandonado por outra instância no mesmo cgroup também conta, o que só adia a aposentadoria.

**Primeira instalação:**

1. Com o Nginx rodando e um só slot de cada serviço no ar, o do include, execute `init`. Ele registra o ID e o digest reais de cada contêiner e recusa slot vazio, os dois slots vivos, contêiner não pronto ou imagem sem digest. Depois executa `recover`, que recarrega o Nginx e prova que ele carregou esse include.
2. Se `init` for interrompido antes de gravar os quatro estados, execute-o de novo: ele confere que os serviços já gravados continuam como estavam, completa os que faltam e não altera os existentes. Se um dos gravados estiver parado, não pronto ou com contêiner a mais em qualquer slot, ele recusa sem gravar nada: inicie o contêiner registrado (`docker start <id>`), pare o que sobra e repita. O `recover` que ele executa não adota nem encerra contêiner vivo fora do registro; recusa com `orphan_slot_container`. Se todos já existirem, ele recusa com `state_exists`; use `recover`. Enquanto a prova faltar, todo comando acusa `loaded_include_unproven`.

**Contrato do timer de `retire`** (a unidade entra na segunda etapa): serviço `oneshot` que executa `retire` a cada 5 minutos, com `SuccessExitStatus=75`, porque outra operação em curso não é falha, `TimeoutStartSec=15min`, `KillMode=mixed` e `TimeoutStopSec=15min`. O padrão `KillMode=control-group` envia o `SIGTERM` a todo o cgroup e mataria o `docker` ou o reload em curso, mesmo em sessão própria. Com `mixed`, só a CLI recebe o sinal, e ela termina a operação antes de sair. Um slot além do segundo limite gera o alerta uma vez, mas o comando continua saindo com `3` até a aposentadoria terminar, para a unidade seguir falha. Como a conferência final cobre os quatro serviços, a unidade também falha se um deles estiver fora do ar. O timer usa o Node 26 do host (pré-requisito e liberação da unidade nas pendências abaixo).

**Verificar:** `pnpm test` e `PORTFOLIO_DOCKER_CONTEXT=rootless pnpm test:deploy`.

### Pendências obrigatórias antes do uso em produção (P3o)

A CLI existe, mas **não use o orquestrador em produção** antes de fechar os itens abaixo:

- **Rótulos no Compose:** `web-a`/`web-b`, `api-a`/`api-b`, `rum-a`/`rum-b` e `worker` não têm os rótulos de ambiente, serviço, slot, digest, geração e sonda. A CLI reconhece um contêiner sem rótulos só pelo projeto e serviço do Compose. O avaliador de alertas faz o contrário: identifica os contêineres pelos rótulos do Compose e precisa reconhecer também os do orquestrador.
- **Um só serviço `worker`:** o Compose não tem os slots `a` e `b` do worker.
- **`portfolio.service` e os slots:** a unidade executa `docker compose up -d` com os dois slots de cada serviço, então o boot e o `reload` sobem slots que o orquestrador considera aposentados. Definir quem inicia os contêineres dos slots.
- **Timer do `retire`:** sem ele, uma aposentadoria adiada não termina e bloqueia novas promoções.
- **Node 26 no host:** a [exceção à regra dos jobs](decisoes.md) cobre só `infra/deploy/cli.mts` e o timer do `retire` que a executa; os demais jobs continuam em contêiner. Antes do uso em produção, instale o Node 26 no host em versão fixada e verificada, fora do `PATH` geral, e aponte a CLI e o timer para ele. Na segunda etapa, o validador das unidades (`infra/systemd/validate.mts`, outra branch) deve liberar Node apenas para a unidade do `retire`, com teste que recuse nas demais; até essa liberação, a unidade do timer não pode ser habilitada.
- **Manifesto final selado (P3u):** a [spec 004](../specs/004-infraestrutura.md) recusa promoção sem ele, e ele ainda não é gerado. `promote` precisa exigir o manifesto e conferir o digest contra ele antes do primeiro uso em produção; até lá, só avisa.
- **Implantação da CLI:** falta incluir `infra/deploy` e `deploy.json` nos arquivos do host.

`compose-spec.test.mts` mantém a lista exata das divergências do Compose: fechar uma, ou criar outra, reprova o teste.

**Troca borda/contingência no Nginx isolado:** o teste T16 cobre a parte de proxy da P3n trocando o include ativo (`active.conf`) por `rename` atômico entre o vhost de borda e o de contingência, com `nginx -t` e `reload` sob tráfego contínuo; uma requisição em andamento termina na geração anterior sem erro e as novas conexões recebem a outra configuração. Candidato inválido reprova no `nginx -t`, o include anterior é restaurado byte a byte sem `reload` e o tráfego continua na configuração carregada. A promoção/rollback por slots (`infra/deploy`), o congelamento/smoke público, a aposentadoria da contingência e o corte real permanecem nas fatias P3o, P3v e P3w.

**Verificar:** `pnpm test:nginx` exige `PORTFOLIO_DOCKER_CONTEXT` explícito (localmente `rootless`; na CI `default`), ignora `DOCKER_HOST`, usa `nginx:1.28.3-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236` (mesma versão 1.28.3 de produção; a CI também roda a suíte na 1.29-alpine fixada por digest via `PORTFOLIO_NGINX_IMAGE`), portas altas em loopback e um contêiner com nome único por execução removido ao final; a prontidão é uma resposta HTTP real (`/health/live`). `nginx -t` é exercitado com o `external-target.conf` real e um alvo HTTPS falso com verificação de certificado (CA de teste montada em `/etc/ssl/certs/ca-certificates.crt`); nunca toca o Nginx do host. Os testes unitários (`infra/nginx/test/unit`) rodam em `pnpm test`.

## Web com adapter Node

Sem `WEB_ADAPTER`, o build da web continua estático (`output: "static"`, sem adapter) para a Vercel e preserva HTML, `robots.txt`, sitemap, metadata, redirecionamentos e indexação. `WEB_ADAPTER=node` (qualquer outro valor falha o build) ativa `@astrojs/node` 11.2.2 em modo `middleware`, compatível com Astro 7.5.2, mantendo `output: "static"` e todas as rotas pré-renderizadas; emite `dist/client` e `dist/server` sem rota SSR/dinâmica e desativa sessões para não escrever no rootfs. O build Node lê apenas o contrato explícito `PUBLIC_ORIGIN` (canônico HTTPS ou loopback HTTP de build local), `SERVICE_VERSION` (SemVer sem sufixo) e `SERVICE_COMMIT_SHA` (40 hex) para canonical/metadata, sem variáveis da Vercel. Os quatro modos de runtime do mesmo digest compartilham o HTML byte-idêntico: `/` e `/pt-br` sem `<meta name="robots">`, 404 com `noindex` estático e canonical do build.

O processo [wrapper](../apps/web/src/server/main.ts) (`pnpm --filter @portfolio/web start`) valida a configuração com [`@portfolio/runtime-config`](../packages/runtime-config/src/index.ts) — a web declara `zod` direto, na mesma versão dos demais serviços, só para o schema estrito do objeto curado — antes de escutar: `WEB_SOCKET_PATH` em `/run/portfolio/web/{a|b}.sock` (exige `PORTFOLIO_RUNTIME_ENV` explícito, no padrão da API), `PUBLIC_ORIGIN` canônico em produção, `SERVICE_VERSION`/`SERVICE_COMMIT_SHA`, `NODE_ENV=test` e `TEST_DATABASE_URL` recusados em produção, e `SHUTDOWN_TIMEOUT_MS` de 3000 a 4000 ms (padrão 4000). Escuta somente em socket Unix pela regra comum de `@portfolio/unix-socket` (órfão só com `ECONNREFUSED`, arquivo movido e testado de novo antes de apagar, recusa de link/diretório/arquivo comum, modo 0660 e mensagens com `WEB_SOCKET_PATH`); não mantém limpeza própria e nunca abre TCP. Serve `dist/client` com MIME types corretos (HTML com cache curto; `/_astro/` imutável), fechando o descritor mesmo em aborto do cliente, 404 bilíngue pré-renderizado sem fetch externo, `/health/live` e `/health/ready` no mesmo socket; `/robots.txt` e sitemap são gerados em runtime (produção: `Allow` + sitemap; fora de produção: `X-Robots-Tag: noindex`, `Disallow: /` e sitemap 404) e barra final/redirecionamentos legados ficam exclusivamente no Nginx (o wrapper não redireciona nem aceita segmentos `.`/`%2e`). `SIGTERM`/`SIGINT` persistentes e idempotentes são registrados antes do carregamento do entry e do bind e drenam requisições em andamento até `SHUTDOWN_TIMEOUT_MS`, saindo com 0 (falha escreve mensagem fixa em stderr e sai com 1); o processo não grava em `dist` nem no rootfs.

**Endurecimento da P3h (P3j):** o wrapper responde `404` apenas quando o arquivo está ausente (`ENOENT`/`ENOTDIR`); qualquer outro erro de abertura ou leitura responde `500` com `Cache-Control: no-store`, inclusive o callback do middleware. Alvos com `#` cru ou decodificado no path (`/pt-br/#`, `/foo/#a`, `/x/%2e#a`) respondem `400` sem `Location`, `/_server-islands/*` (inclusive com barras iniciais repetidas ou decodificação simples/dupla, como `//_server-islands/x`, `%2f_server-islands/x`, `%255fserver-islands/x`, `%252f_server-islands/x`, `%2573erver-islands/x`, `%255fserver%252dislands/x` e `%25255fserver-islands/x`) responde o 404 bilíngue para GET e POST, e os testes de processo cobrem ausência de listener TCP, segundo processo no mesmo socket sair com código 1 nomeando `WEB_SOCKET_PATH` enquanto o primeiro continua respondendo, abortos na página 404, drenagem por eventos, descritores consultados até zero com prazo nas duas raízes e arquivo maior que o buffer do socket, e sockets de teste em `tmpdir()`. `ENAMETOOLONG` em segmento de 256 bytes responde o 404 bilíngue, não 5xx.

**RUM no navegador (P3j):** o script [rum-client.ts](../apps/web/src/rum/rum-client.ts) segue o contrato fechado da matriz 10.3 e só entra no build com `WEB_RUM=true` (valor diferente de `true` falha o build; ausente é o padrão da Vercel). A integração em [astro.config.ts](../apps/web/astro.config.ts) emite um asset `_astro/rum-client.<hash>.js` e injeta a tag module no HTML somente com a flag ligada, de modo que o build estático padrão, a lista de arquivos, o CSS (com `@source not "../rum"` e `@source not "../../CHANGELOG.md"` no `global.css`, para que o `CHANGELOG.md` gerado por `release:version` não altere o CSS) e o HTML ficam byte-idênticos aos anteriores; com a flag ligada, os builds estático e Node continuam equivalentes. O navegador lê `service.version` sem `+sha` e `vcs.revision` (40 hex) do `<meta name="version">`, gera `service.instance.id` 32 hex efêmero por carregamento, envia LCP/INP/CLS e erros JS via `POST` same-origin `/rum/v1/traces` com keepalive, `mode: "cors"` (preserva `Origin` no Firefox/WebKit), `credentials: "omit"` e `referrerPolicy: "no-referrer"`, sem cookie/referrer e sem `deployment.environment`; o erro vira SHA-256 de tipo+asset relativo+linha/coluna, sem mensagem ou stack. Vitals reenviam valores alterados após voltar à aba, ignoram LCP em página carregada oculta e descartam entradas de LCP posteriores ao primeiro `hidden` (inclusive nos `takeRecords` lidos ao esconder), só enviam CLS quando `PerformanceObserver.supportedEntryTypes` inclui `layout-shift` e a página já esteve visível (Firefox/WebKit não emitem CLS; carga oculta nunca exibida não envia CLS; Chromium visível sem deslocamentos ainda emite CLS 0), usam janela de sessão CLS (1 s/5 s), limitam timestamps à janela D-059 e limitam erros a 20 spans/3 envios com lote atrasado. Sem endpoint OTLP direto ou exporter no cliente/servidor web. Orçamento da Home medido no Playwright com RUM: 102.945 B gzip (teto 105.624 B). Firefox e WebKit rodam contra servidor HTTP real no Playwright e são instalados na CI com Chromium. O CSS padrão da Vercel é comparado nos testes de build com o build que recebe o `CHANGELOG.md` gerado por `release:version` (que precisa ficar igual), com a cópia sem `*.test.ts`/`*.test.tsx` e `e2e/` (que só pode diferir nas classes já presentes na main: `visible`, `table` e `sepia`) e com a remoção de `@source not "../rum"` (que precisa mudar), sem hash absoluto; o build padrão sem `WEB_RUM` fica byte-idêntico à main `6382ec4` (CSS `routes.COx0WSVl.css`, SHA-256 `dc21f945…`); para o p75/alerta da P3s, agregar o último `web_vital.value` por `service.instance.id` e `web_vital.name`, não todas as amostras do carregamento. Antes de qualquer build de release ou produção com `WEB_RUM=true` (não só antes de ativá-la por padrão), a medição Lighthouse mobile de laboratório com `WEB_RUM=true` (desempenho/acessibilidade ≥95 e CLS de laboratório 0 em `/` e `/pt-br`, com versão, ambiente e método registrados no PR) é obrigatória; a mesma exigência, com três execuções em `/` e `/pt-br`, passa a valer também para a imagem web de release atrás do Nginx de teste, sem retirar a medição do build estático.

## Gateway RUM

O processo [`apps/rum-gateway`](../apps/rum-gateway/package.json) (`pnpm --filter @portfolio/rum-gateway start`) é a quarta imagem de release e escuta apenas no socket Unix de `/run/portfolio/rum/{a|b}.sock` por `RUM_GATEWAY_SOCKET_PATH`, validado por `@portfolio/runtime-config` antes do bind. `HOST` e `PORT` são recusados em qualquer modo. A configuração exige `WEB_ORIGINS` como lista exata de origens (produção só `https://alfredopetri.dev.br`; `preview`/`isolated` aceitam hostname de teste HTTPS explícito; `development` aceita origem local de loopback), `SERVICE_VERSION` sem sufixo (lida do `package.json` da raiz só quando ausente fora de produção), `SERVICE_COMMIT_SHA` de 40 hex, `RUM_SAMPLE_RATIO` de 0,1 a 1 (padrão 1), `TRACE_SAMPLE_RATIO` de 0,01 a 1 (padrão 1), `RUM_VERSION_ALLOWLIST` opcional (pares `version:SHA-40` separados por vírgula, validados sem ecoar valores, acrescentados ao par local sem combinações cruzadas), `OTEL_EXPORTER_OTLP_ENDPOINT` obrigatório em produção (opcional fora dele) e `SHUTDOWN_TIMEOUT_MS` de 3000 a 4000 ms (padrão 4000). `PORTFOLIO_RUNTIME_ENV` é obrigatório com o socket; `NODE_ENV=test` e `TEST_DATABASE_URL` são recusados em produção. A allowlist de pares `(service.version, vcs.revision)` da contingência ativa entra por `RUM_VERSION_ALLOWLIST` (ou `extraVersionPairs` no configurador) sem combinações cruzadas; a ligação do passo de ativação e remoção na aposentadoria ficam com a operação de borda/promoção.

- **Contrato HTTP fechado:** o gateway implementa um parser HTTP/1.1 próprio sobre o `net.Server` do socket, sem Fastify. Ele aceita somente HTTP/1.1 e responde `400` genérico a HTTP/1.0; o vhost Nginx deve usar `proxy_http_version 1.1` no upstream do gateway RUM (requisito da P3n). Ele limita cabeçalhos (16 KiB e 64 linhas), rejeita `Content-Length` com `Transfer-Encoding`, cabeçalhos repetidos, limites inválidos, corpo além do declarado, pipelining, `Expect`/`Upgrade` e chunked malformado, com `400` genérico `{ "error": { "code": "invalid_request" } }`; corpo acima de 64 KiB ou lote acima de 64 spans responde `413 payload_too_large`. O parser JSON é fechado, recusa um BOM UTF-8 inicial com `400` genérico e recusa chaves duplicadas, `__proto__`, surrogates isolados, UTF-8 inválido, números não finitos e aninhamento profundo; os timestamps precisam ficar entre 24 h no passado e 5 min no futuro em relação ao relógio injetado (`RUM_TIMESTAMP_PAST_WINDOW_MS=86_400_000`, `RUM_TIMESTAMP_FUTURE_WINDOW_MS=300_000`, fim >= início), e `0`, uint64 máximo ou lote com span inválido respondem `400` genérico. Um método válido diferente de `POST` (inclusive minúsculo ou longo) responde `405` com `Allow: POST`; `Content-Length` decimal acima de 64 KiB responde `413` mesmo com muitos dígitos e sintaxe inválida segue `400`. Só aceita `POST` exato em `/rum/v1/traces` sem query (`405`/`415`/`403`/`400` conforme a matriz 10.3), descarta cabeçalhos automáticos de transporte inclusive quando não ASCII ou repetidos (rigor mantido em framing, `Host`, `Origin` e `Content-Type`), valida `Origin` exatamente contra `WEB_ORIGINS` sem CORS e responde `200 application/json` `{}` sem `Set-Cookie` e com `Cache-Control: no-store` em todas as respostas. O corpo validado é reconstruído a partir dos campos permitidos (nunca repassado), com `deployment.environment` recebido removido/substituído pelo ambiente efetivo da regra única e contado em `portfolio.rum.deployment_environment_replaced`; conteúdo rejeitado nunca é ecoado em resposta, log, métrica ou coletor. O limite de taxa por cliente e o corte de corpo são do Nginx (P3n).
- **Amostragem e coletor:** `RUM_SAMPLE_RATIO` é aplicado no gateway por lote depois da validação; lote não amostrado responde `200 {}` sem encaminhar. O encaminhamento ao coletor usa `POST` direto em `${OTEL_EXPORTER_OTLP_ENDPOINT}/v1/traces` com `Content-Type`/`Content-Length` e `Connection: close`, sem cabeçalhos do cliente, prazo de 1 s, cancelamento no fechamento do cliente, limite de 64 encaminhamentos simultâneos (excedente responde `503` sem fila) e uma tentativa só; coletor lento, fora do ar, não-2xx ou redirecionamento resulta em `503 unavailable` sem afetar `/health/live`/`/health/ready`. Corpo de resposta do coletor é descartado em `close`/destruição sem leitura nem eco. O gateway exporta os próprios logs, spans e métricas pelo mesmo caminho OTLP e allowlist de `@portfolio/telemetry`, com `service.name=portfolio-rum-gateway`, versão/SHA do descritor e `deployment.environment` pela regra única; os logs locais e exportados carregam `trace_id`/`span_id` do span HTTP.
- **Ciclo de vida e limites:** timeouts de cabeçalho e de corpo são prazos totais (5 s padrão, configuráveis apenas no construtor de teste), sem reset por byte; conexões ociosas fecham com resposta genérica, o cliente que cancela ou estoura o prazo tem timers e buffers limpos e conexões simultâneas são limitadas (128 padrão). Acima do limite de conexões, o gateway responde `503` curto com prazo de 250 ms, não retém o socket (os rejeitados são destruídos na drenagem e não contam como conexões aceitas) e registra a recusa em `http.server.request.duration` com método `OTHER`, rota `unmatched` e status `503`, sem dados do cliente. `/health/live` e `/health/ready` respondem `{ status, version }` no mesmo socket; na drenagem novas conexões são recusadas e conexões ociosas ou com cabeçalho/corpo ainda não aceito são fechadas (não há promessa de `ready` `503` em conexão recusada). `SIGTERM`/`SIGINT` persistentes e idempotentes registram-se antes do bind, param de aceitar novas conexões, deixam concluir requisições aceitas com corpo em curso, cabeçalho já aceito ou encaminhamento em andamento até `SHUTDOWN_TIMEOUT_MS`, e encerram com 0 dentro do teto; falha de fechamento escreve `RUM gateway shutdown failed.` em stderr e sai com 1. O span HTTP do gateway registra o início real e o fim pelo relógio monotônico, de modo que sua duração acompanha a métrica de duração mesmo sob salto do relógio de parede. As dependências de runtime são `@portfolio/runtime-config`, `@portfolio/unix-socket`, `@portfolio/telemetry` e `zod`; não há Fastify, banco nem exporter fora do pacote comum.

## E2E sobre as imagens de release (P3t)

O E2E de release roda sobre as cinco imagens construídas uma vez pelo job `images`: o teste `release-images.integration.test.mts` grava os IDs locais em `PORTFOLIO_RELEASE_IMAGE_STATE` e `pnpm test:e2e` (`scripts/release-e2e.mts`/`scripts/release-e2e-stack.mts`) sobe web, API, worker, PostgreSQL 18, gateway RUM e um coletor OTLP descartáveis, atrás do Nginx versionado de teste (com `user root` e `server_name 127.0.0.1` apenas no harness de teste; o mapa de `Origin` aceita o hostname de teste somente nos modos `preview`/`isolated`). A saída do Playwright não é publicada: a CI guarda só o [diagnóstico refeito](testes.md#diagnóstico-do-playwright-p4b). `astro preview` não é mais usado na validação de release e os testes de build Vercel/robots ficam no projeto `process`. O Playwright cobre T17 (páginas, 404, tema, teclado/foco, axe/contraste, idioma sem JS, orçamento de JS e o fluxo real de contato pela API, pg-boss e worker), T20 (RUM de navegador no mesmo digest em production/preview/isolated, `deployment.environment` carimbado e métrica de substituição capturada no coletor, payloads inválidos/PII/cabeçalhos/Origin genéricos) e T33 (HTML byte-idêntico nos quatro modos, canonical/meta version/SHA, `X-Robots-Tag`, robots/sitemap/404). O teste de imagens valida o mesmo digest em HTTP nos quatro modos e o descritor/OCI com todos os blobs e anotações; o `release-oci.mts verify` e o `release-manifest.mts verify` confirmam o artefato baixado na `main`. O `runtime-operations` mantém no `/var/lib/dpkg/status` o metadado dos pacotes PostgreSQL copiados para que o Trivy/SBOM os associe aos binários em `/opt/pg-tools`; o fixture nftables usa o snapshot datado do Debian bookworm verificado com `signed-by` pelo keyring Debian. O teste de empacotamento de integração compila apenas a closure da API/worker/db e reaproveita o pacote de banco já presente no deploy da API, reduzindo (não eliminando: 103 s no SHA da revisão) o tempo do hook sob concorrência do runner de dois núcleos. O harness registra a stack antes de iniciar, limpa contêineres, rede, sanitizador e temporários em sinais de término durante a subida, espera a rede do host ficar estável após trocar contêineres antes de abrir o Chromium e roda o Playwright com `retries: 0`; `release-e2e.mts` usa `spawn` assíncrono em grupo próprio com token por execução e repassa `SIGINT`/`SIGTERM`/`SIGHUP` ao grupo do Playwright só quando há membro vivo comprovadamente seu em `/proc`, com `SIGKILL` após 5 s para líder/filho/neto que ignora o sinal, espera o grupo vazio antes de `stop()`, limpa o grupo quando o líder termina normalmente ou com falha deixando neto vivo, mantém `stop()` único e saída 130/143/129 sem resíduo, inclusive quando o sinal chega ao PID ou ao grupo do processo, enquanto falha do Playwright mantém o passo vermelho; fora do Playwright, `runStage` aborta `verifyContactFlow`/`stopGatewayAndAssertMetric`/`setMode`, inicia `stop()` prontamente uma vez, sem iniciar novo modo nem deixar a etapa interrompida recriar contêiner; `startNginx` repete uma vez em `address already in use` ou `port is already allocated` com portas novas e sem resíduo; `waitFor` propaga falhas fatais com logs do contêiner e a checagem da métrica RUM de substituição falha quando ela está ausente. A borda versionada comprime com `gzip` o texto público da web (sem `/v1`, `/auth`, `/rum` nem respostas próprias) e não recomprime resposta externa já comprimida; o teste de compressão em Nginx real (1.28.3/1.29) e a mutação de `/v1` guardam essa política, e `text/plain` é coberto na unidade (exigido com mutação) e em Nginx real com `/notes.txt` público comprimido e `/auth/session` privado nunca comprimido. A imagem web de release atrás do Nginx de teste passa a ser medida no mesmo Lighthouse mobile (≥95 em desempenho/acessibilidade e CLS 0 em `/` e `/pt-br`, três execuções), junto com o build estático.

## Hospedagem transitória

Até a P3/P7, a web é publicada pela Vercel (plano Hobby) a partir da `main`, com prévias protegidas por login. A configuração e a reversão estão na [spec 002](../specs/002-web-astro.md#deploy-na-vercel). Depois de um Instant Rollback, a publicação automática só volta ao desfazer o rollback. A URL de verificação da produção é o alias público `https://portfolio-gules-omega-42.vercel.app`, sem SSO; confirme o deploy pelo SHA em `<meta name="version">`. As demais URLs da Vercel exigem login. O endereço público canônico é `https://alfredopetri.dev.br`, servido pelo proxy interino descrito abaixo.

### Domínio `alfredopetri.dev.br` (interino até a P3)

O domínio aponta para a VPS, e o Nginx do host faz proxy reverso para o alias de produção da Vercel. Não há segredos nesta configuração.

| Item | Configuração |
| --- | --- |
| DNS | Registros A do apex e de `www` apontam para o IP público da VPS, sem AAAA nem CAA. O IP real não é versionado neste repositório (o endereço `203.0.113.73` é apenas exemplo fictício de documentação); confira-o na zona DNS do domínio no Cloudflare e no inventário privado do proprietário/T0 antes do corte |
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

**Trocar as senhas dos papéis:** repita `pnpm db:provision-roles` com as senhas novas. As antigas deixam de valer para conexões novas; reinicie API e worker com as novas. `DATABASE_ADMIN_URL` precisa também de acesso ao banco `postgres`, onde fica a trava que serializa provisionamentos do mesmo servidor.

**Índices das filas:** o worker não os reconstrói, porque não é dono deles, e o aviso de inchaço do pg-boss ainda não é registrado em log. Se uma fila ficar lenta, confira o tamanho dos índices de `pgboss.job_common` e, com o login de migração e fora de transação, execute `REINDEX INDEX CONCURRENTLY pgboss.<índice>`. Um índice `_ccnew` inválido deixado por uma falha deve ser removido com `DROP INDEX CONCURRENTLY` antes de repetir.

## Operações e backups locais (P3p)

O pacote [`@portfolio/operations`](../packages/operations/package.json) concentra snapshot/baseline PostgreSQL, backup local cifrado, manifesto assinado, exportação de eliminações, destino durável local do lote e retenção local; a P3q acrescentou o envio ao R2, as cópias GFS, o pacote `config/` e a verificação pública (seção [Envio ao R2](#envio-ao-r2-gfs-pacote-de-configuração-e-verificação-p3q)). A P3p em si não acessava a rede externa. A cifra usa `age` (X25519 + ChaCha20-Poly1305) pelo pacote `age-encryption@0.4.0` em vez de formato artesanal; a assinatura usa Ed25519 por `node:crypto`. Os pares de chaves são distintos, inclusive nos testes, e nenhum segredo de produção é usado nos ensaios. O pacote segue o empacotamento da P3k (`exports` com `types`/`development`/`production` para `src/*.ts` e `default` para `dist/*.js`, `files: ["dist"]`, `tsconfig.build.json`); os scripts diretos usam `--conditions=development` e o CLI não depende de `@portfolio/db` em runtime (`@portfolio/db` é apenas devDependency de testes; `pnpm deploy --prod` executa `dist/cli/local-backup.js`).

- **Relógio único:** `snapshotAt` e `coverageAt` usam o `Clock` injetado (`PostgresClock` em produção, que lê o relógio do PostgreSQL; controlado nos testes da §8.2), e os prazos de retenção/cobertura usam a mesma fonte injetada. Nenhum job chama `new Date()` para esses instantes; o CLI cria o `PostgresClock` a partir do cliente PostgreSQL.
- **Snapshot e baseline:** `openSnapshot` abre `REPEATABLE READ READ ONLY`, chama `pg_export_snapshot()`, lê `snapshotAt`, contagens por tabela de `app`/`auth`/`pgboss` (exceto a tabela `UNLOGGED` `app.contact_rate_limit`), hash `md5` de `drizzle.__drizzle_migrations` (hash de conjunto vazio se o schema existir sem registros), `max(sequence)` de `app.erasure_registry` e presença da tabela. O `pg_dump -Fc --snapshot=<id> --exclude-table-data=app.contact_rate_limit` roda com o login `portfolio_backup` enquanto a transação fica aberta; senha só em `PGPASSWORD`, nunca em argumento, e o ambiente passado a `pg_dump`/`pg_restore` é uma allowlist sem segredos da aplicação. Erro de escrita ou aborto encerra o processo filho (SIGTERM com escalonamento para SIGKILL após 1 s) antes de rejeitar a execução, então o CLI sai com código 1 em prazo limitado; no sinal, o CLI espera o encerramento (inclusive o SIGKILL de um filho que ignora SIGTERM) antes de sair com 129/130/143, com um watchdog de 5 s para o restante do job.
- **Provisionamento e banco legado:** `pnpm db:provision-roles` aplica também [`packages/db/sql/backup-access.sql`](../packages/db/sql/backup-access.sql), que dá ao `portfolio_backup` apenas `USAGE`/`SELECT` nos schemas/tabelas documentados já existentes (e `MAINTAIN` somente em `app.contact_rate_limit`, se houver), sem antecipar objetos futuros. Assim o backup pré-migration funciona num banco 0.4.2 provisionado antes do `grants.sql` do `db:migrate`; em banco novo, `grants.sql` continua repondo a matriz exata. O gate reconhece como vazio o banco sem objetos em `app`/`auth`/`pgboss`/`public` e sem migration registrada, inclusive quando uma primeira migration interrompida deixou só o schema `drizzle`/`__drizzle_migrations` sem linhas; repetir o deploy roda `db:provision-roles` (que concede `USAGE`/`SELECT` em `drizzle` já criado) e volta ao caminho vazio/migra. Tabela de migrations ilegível com objetos/registros possíveis falha fechado (`migration registry is unreadable`), sem gerar evidência de banco vazio. Se a primeira migration commitou o Drizzle mas falhou antes de `installQueues`/`grants.sql`, o gate falha com a orientação de repetir `db:provision-roles` (tradução de `42501` sem SQL/segredo); repetir o provisionamento concede os acessos existentes e o gate prossegue com backup e migração. `readMigrationsHash` devolve o hash do conjunto vazio quando a tabela acessível tem zero linhas.
- **Backup local (manual e pré-migration):** fica em diretório próprio `0700`, criado com `umask 077` (o CLI define `process.umask(0o077)` e os arquivos são `0600`); não vai ao R2. Cada conjunto `<id>/` tem `database.dump.age`, `baseline.json.age` e `backup-manifest.json` claro assinado Ed25519, com hashes/tamanhos/timestamps, `snapshotAt`, `erasureSequence`, `configVersion`/`configSha256`/tamanho e `keyRef`. A ordem é: verificar dump claro e rascunho de baseline → cifrar dump e apagar o claro → consolidar e verificar baseline claro → cifrar baseline e apagar o claro → assinar manifesto → verificar localmente hashes/assinatura → expor o conjunto por `rename` atômico. O manifesto só aparece depois de tudo; nenhuma cópia clara fica no diretório final. `verifyLocalBackup` recebe o histórico de chaves públicas por `keyRef` (`signingPublicKeys`), só precisa das públicas Ed25519 e recusa arquivos extras, permissões amplas, chave desconhecida ou hashes divergentes. O estado do pré-migration é gravado em `.tmp` do diretório pai e renomeado atomicamente, então uma interrupção não deixa `.tmp` dentro do conjunto; temporários antigos `pre-migration-state.json.*.tmp` no conjunto são ignorados e limpos por marcação/prune. A remoção de um backup vencido é atômica por `rename` para `.tmp/removing-*` antes do `rm`; se a remoção falhar depois de apagar parte, o restante permanece em `.tmp` (nunca volta parcial ao diretório final) e é eliminado no ciclo seguinte.
- **Destino durável da exportação:** `createLocalBackup` e o gate exigem `erasureDestination` (`write` e `read`); sem destino durável, o CLI e o gate falham sem publicar manifesto e sem rodar `migrate`. O destino local (`createLocalErasureDestination`) grava cada lote em `<destino>/<objectKey>/envelope.json` e `ciphertext.age` (`0700`/`0600`, chave única com `coverageAt` + aleatório, sem sobrescrita); o job relê o objeto, verifica assinatura/hash/tamanho e recusa outro envelope válido/assinado que difira do exportado (comparação canônica) antes de seguir para o dump/manifesto. O adapter R2 da P3q implementa o mesmo contrato.
- **Exportação de eliminações:** `exportErasureBatch` abre transação nova `REPEATABLE READ READ ONLY` logo após fixar o snapshot e lê tudo o que o banco sabe por `readKnownErasures` ([quem lê as eliminações](#quem-lê-ou-reduz-as-eliminações)). Cifra as entradas com `age` e assina o envelope claro Ed25519 (`version`, `sequence`, `coverageAt`, tamanho e SHA-256 do ciphertext, `keyRef`). `coverageAt` vem do `Clock` injetado e precisa ser `>= snapshotAt`; o envelope é verificado com envelope/hash/chave pública sem decifrar. `runErasureExportCycle` é o ciclo do timer: mesmo sem novidade, publica objeto novo com `coverageAt` novo e a mesma `sequence`. Falha na exportação/destino impede o manifesto e a migração; a P3q publica o mesmo lote no destino R2 configurado e o backup pré-migration exige essa verificação no R2 antes de migrar.
- **Gate pré-migration:** `runPreMigrationGate` aceita somente `kind: "pre-migration"`, exige destino durável e só dispensa o backup no primeiro deploy comprovadamente vazio, registrando a checagem; em qualquer banco não vazio cria o backup local, exige a exportação persistida/verificada e só então chama `migrate`. Falha do backup/exportação não chama `migrate`; falha da migration rejeita o gate para o deploy não trocar tráfego.
- **Temporários, concorrência e sinais:** cada execução usa `<diretório>/.tmp/portfolio-backup-*` (`0700`) sob uma trava exclusiva `.operation.lock` (diretório criado por `mkdir` atômico, `owner.json` gravado por temp+rename e socket Unix `holder.sock` de posse; a liveness é provada por conexão ao socket, via referência curta `/proc/self/fd/<fd>/holder.sock` para caber no limite de path e funcionar entre contêineres/host no volume compartilhado; PID, namespace, host e início do processo ficam só como identificação de auditoria). Um job ativo em outro namespace continua recusado; somente `ECONNREFUSED` prova abandono (timeout, `EACCES` ou outro erro recusa a operação; `ENOENT`/ausência é tratada à parte e não apaga trava nova), e uma trava abandonada (PID 1 de contêiner/host, socket sem listener, ou trava antiga sem dono/`owner.json` vazio sem listener) é recuperada após reivindicação serializada por `.operation.reclaim` que confere identidade e token antes do `rename` atômico. `owner.json` é gravado por temp+rename com `fsync` do arquivo e do diretório da trava antes de ficar visível; `release` confere o token e renomeia a trava para fora do caminho **antes** de fechar o socket (evitando que um concorrente receba `ECONNREFUSED` e crie outra trava no intervalo). Caminho que não seja diretório é recusado, não removido. Os CLIs de backup, retenção e marcação imprimem a causa específica para falhas de trava conhecidas (por exemplo `local backup failed: <causa>`, sem caminho/SQL/segredo) e mantêm a mensagem genérica para erros inesperados.
  - **Roteiro de recuperação da trava:** se o CLI reportar `another local backup operation is already running`, aguarde o job ativo ou investigue o processo/contêiner. Se reportar `local backup operation is not safe to start: ...` (permissão/`EACCES`, dono/token ilegível, socket inválido ou liveness inconclusiva), não remova a trava enquanto houver job ativo: confirme que nenhum processo/contêiner do backup está em execução e que nenhum listener atende o `holder.sock`; se a trava for antiga sem dono/`owner.json` vazio e o socket não tiver listener, uma nova execução de backup/prune a recupera automaticamente; se o caminho não for diretório ou continuar indeterminado (por exemplo dono de outro UID), pare os jobs, confirme a ausência de processo ativo e só então remova manualmente `<diretório>/.operation.lock` e repita backup/prune. `SIGINT`/`SIGTERM`/`SIGHUP` abortam o `pg_dump`, esperam o grupo encerrar (inclusive SIGKILL após 1 s se ignorar SIGTERM), removem temporários/lock e só então saem com 129/130/143; um watchdog de 5 s cobre o restante. Resíduos de `SIGKILL` são removidos (e alertados) pelo ciclo de retenção seguinte, que também apaga resíduos `.tmp`; um erro/aborto normal remove os temporários no `finally`.
- **Retenção local e pré-migration:** `pruneLocalBackups` remove backups vencidos após 7 dias por padrão (configurável), usando o relógio injetado e o histórico de chaves públicas por `keyRef`. O backup `pre-migration` é protegido até `pre-migration-state.json` registrar `deployValidated: true` **e** `observationClosed: true`; vencido e protegido, é mantido e gera alerta; cumpridas as duas condições, pode sair mesmo antes do prazo. Manifesto inválido/adulterado/chave desconhecida é mantido com alerta, sem seguir symlink. O CLI `prune-local-backups` usa `DATABASE_URL`, `PORTFOLIO_BACKUP_DIRECTORY`, `PORTFOLIO_SIGNING_PUBLIC_KEYS` (JSON `keyRef -> publicKey`; ou `PORTFOLIO_SIGNING_KEY_REF` + `PORTFOLIO_SIGNING_PUBLIC_KEY`) e opcional `PORTFOLIO_LOCAL_RETENTION_DAYS`; alertas saem em stderr sem chaves nem URL e falhas de remoção/invalidez saem com código diferente de zero (`retentionFailed`). `operations:mark-pre-migration --backup-id <id> [--deploy-validated] [--observation-closed]` verifica o manifesto assinado com o histórico e grava o estado. A P3p entrega a biblioteca, os CLIs e a lógica de retenção local; **o timer versionado em contêiner one-shot na rede do PostgreSQL (rede própria do job, sem porta publicada nem host→contêiner) é item obrigatório da P3m** e não faz parte desta fatia (`infra/systemd` pertence à P3m).
- **Comandos:** `pnpm operations:backup` (`node --conditions=development src/cli/local-backup.ts`; no runtime empacotado `node dist/cli/local-backup.js`) exige `DATABASE_URL`, `PORTFOLIO_BACKUP_DIRECTORY`, `PORTFOLIO_ERASURE_DESTINATION_DIRECTORY`, `PORTFOLIO_AGE_RECIPIENT`, `PORTFOLIO_SIGNING_PRIVATE_KEY`, `PORTFOLIO_SIGNING_KEY_REF`, `PORTFOLIO_CONFIG_VERSION`, `PORTFOLIO_CONFIG_SHA256`, `PORTFOLIO_CONFIG_SIZE` e opcional `PORTFOLIO_BACKUP_KIND=manual|pre-migration` (padrão `pre-migration`); imprime apenas o ID ao concluir e categoria fixa em erro. `pnpm operations:mark-pre-migration` e `pnpm operations:prune-local-backups` completam o ciclo local. `pg_dump`/`pg_restore` vêm da imagem PostgreSQL 18 fixada por digest no contêiner/job; o host não precisa deles.

**Verificar:** `pnpm --filter @portfolio/operations test` (unitários), `pnpm --filter @portfolio/operations test:integration` com `TEST_DATABASE_URL` e `PORTFOLIO_DOCKER_CONTEXT` explícito (PostgreSQL real; os ensaios usam pares de chaves de teste gerados no teste), `pnpm --filter @portfolio/operations type-check`, `lint` e `build`. Os testes cobrem snapshot consistente, baseline sem a tabela `UNLOGGED`, cifra/assinatura, exportação legada em transação nova (inclusive banco 0.4.2 real só com migration 0000 e provisionamento), primeiro deploy vazio após migration interrompida, destino durável relido/verificado, reenvio por ciclo, falha que não publica manifesto/migra, lock entre dois processos, retenção de 7 dias/proteção de pré-migration/histórico por `keyRef`, resíduos de `SIGKILL`, limpeza em erro/`SIGTERM`/`SIGHUP`, CLI empacotado via `pnpm deploy --prod`, corrida de barreira entre processos, falha de permissão recusada, sincronização/fsync antes de `migrate`, fixture 0.4.2 com `pgboss` sem `grants.sql` e migrations parciais recuperadas por `db:provision-roles`. O timer versionado de retenção local é entregue na P3m (`infra/systemd/portfolio-local-retention.*` e `local-retention` no Compose, na rede do PostgreSQL, sem porta publicada nem host→contêiner).

## Compose, redes e boot (P3m)

Os arquivos versionados da P3m ficam em [`infra/compose`](../infra/compose), [`infra/tmpfiles.d`](../infra/tmpfiles.d), [`infra/systemd`](../infra/systemd) e [`infra/firewall`](../infra/firewall). Nada nesta fatia é aplicado na VPS: o T44 de dois reboots reais roda apenas no ensaio pesado, em VM limpa; a CI essencial valida o contrato e a topologia de rede descartável.

- **Produção (`infra/compose/compose.production.yml`):** sem `build` e sem nenhuma porta TCP publicada (nem em loopback), com imagens do manifesto fixadas por `@sha256` via variáveis obrigatórias (`PORTFOLIO_*_IMAGE`, `SIGNOZ_*_IMAGE`, `PORTFOLIO_OPERATIONS_IMAGE`, `SIGNOZ_CLICKHOUSE_USER`, `SIGNOZ_CLICKHOUSE_PASSWORD`, `SERVICE_VERSION`, `SERVICE_COMMIT_SHA`). O `ClickHouse` exige `CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD` na renderização (sem credencial o `docker compose config` falha) e cada serviço declara `deploy.resources.limits` de CPU/memória (valores conservadores provisórios: 0,25–1 CPU e 128 MiB–1 GiB por serviço; o T0 revisa dentro do orçamento do host). Segredos e URLs de banco entram por arquivos do host fora do Git (`/etc/portfolio/{api,worker,web,rum,migration,local-retention,backup,local-backup,pre-migration-backup,erasure-export,config-upload,backup-verify,heartbeat,alerts,signoz}.env`), com `env_file` opcional para permitir a renderização da topologia nos testes. Slots `a`/`b` de API, web e gateway RUM montam `/run/portfolio/{api,web,rum}` e usam `API_SOCKET_PATH`, `WEB_SOCKET_PATH` ou `RUM_GATEWAY_SOCKET_PATH`; web usa `network_mode: none` (sem rede de backend). Worker escuta saúde em `127.0.0.1` interno; API/worker/RUM exportam OTLP ao coletor interno; serviços de release/jobs usam UIDs `10001`–`10005` (e o encaminhador `10006`), rootfs somente leitura, `cap_drop: ALL`, `no-new-privileges`, `init: true`, tmpfs `/tmp`, healthcheck, `stop_grace_period` acima do teto de encerramento e logs `json-file` 10 MB × 5. Na P3q o serviço `backup` executa o backup externo para R2 (`dist/cli/external-backup.js`) com `PORTFOLIO_TEMP_DIRECTORY=/var/lib/portfolio/backups/.tmp` e o timer/serviço o descrevem como backup externo R2; os backups locais têm jobs próprios (`local-backup` e `pre-migration-backup`) e são removidos pelo `local-retention` após 7 dias. Todos os serviços, inclusive `postgres`, usam `no-new-privileges`. A composição SigNoz (UI, coletor, Keeper, banco de metadados, ClickHouse e encaminhador mínimo da UI) fica só em `net-signoz`/redes internas e sem portas publicadas.
- **Redes e firewall:** redes internas por função (`net-api-pg`, `net-worker-pg`, `net-migration-pg`, `net-gateway-collector`, `net-signoz`) usam `internal: true`, `com.docker.network.bridge.gateway_mode_ipv4=isolated`, IPv6 desligado e rótulos `io.portfolio.network.class=internal`/`io.portfolio.network.function`; as redes de saída próprias (`net-egress-api`, `net-egress-alerts`, `net-egress-r2`, `net-egress-heartbeat`) não são `internal: true` e levam `io.portfolio.network.class=egress`/`io.portfolio.network.destination`. Cada rede usa sub-rede fixa `172.30.*` para o firewall versionado [`infra/firewall/portfolio.nft`](../infra/firewall/portfolio.nft), carregado por `portfolio-firewall.service` antes do stack e do Nginx: `output` bloqueia o host para qualquer IP de contêiner; `forward` aceita só o mesmo sub-rede, bloqueia API→SigNoz administrativo e tráfego entre redes de serviço/saída, e restringe cada rede de saída ao seu destino/porta (GitHub OAuth 443, R2 Cloudflare 443, heartbeat configurável 443 e SMTP/relay 25/465/587). O arquivo aplica substituição atômica (`add table inet portfolio` + `delete table inet portfolio` + `table inet portfolio` no mesmo batch), de modo que recarregar remove destinos retirados e não duplica regras; `portfolio-firewall.service` usa `AssertPathExists` (sem `ConditionPathExists`, que pularia a unidade e deixaria o stack subir sem filtro). A validação estática compara as listas exatas e ordenadas das chains `input`/`output`/`forward` (recusando accept antes do drop e `return`), cobre as cinco mutações e o job `compose` executa `nft -c`, carrega/recarrega o ruleset e atravessa pacotes reais em um netns descartável (host↔contêiner negados, mesma sub-rede/GitHub permitidos, cruzada/API-admin/externo negados). O teste de `CONNECT` sem privilégio no host e a coleta de firewall ficam no T44; os conjuntos de GitHub/Cloudflare/Healthchecks e o relay SMTP são atualizados no T0 quando mudarem. **DNS (pré-requisito T0/T44):** o ruleset não cria exceção de DNS e o resolvedor do host precisa ficar em loopback (`systemd-resolved` em `127.0.0.53`). No Docker 28/29 o DNS embutido resolve consultas de contêineres no processo do host, então um resolvedor não-loopback é consultado a partir do host (fora das regras `forward` dos contêineres) e contornaria o allowlist de saída e a política de privacidade; no Docker 27 ou anterior, as consultas de contêiner atravessam `forward` e um resolvedor não-loopback seria bloqueado por lá — uma indisponibilidade de DNS, não um bypass. O T0 verifica a versão do Docker e o resolvedor e o T44 coleta a configuração, bloqueando o corte até tratar DNS não-loopback.
- **Desenvolvimento (`infra/compose/compose.development.yml`):** PostgreSQL 18 fixado em porta `127.0.0.1` e volume nomeado `postgres-dev-data`, `init` one-shot que provisiona os papéis e aplica `db:migrate`, e serviços `api`, `worker` e `web` no estágio `dev` do Dockerfile com `develop.watch` (sync para `pnpm --watch`/Astro dev); somente API/web publicam portas em loopback e `worker` não publica porta. Credenciais do arquivo são sintéticas e exclusivas de desenvolvimento; subir de novo reutiliza o volume e não recria o schema. Alternativa nativa com pnpm continua suportada.
- **tmpfiles.d e sockets:** [`infra/tmpfiles.d/portfolio.conf`](../infra/tmpfiles.d/portfolio.conf) (instalado em `/etc/tmpfiles.d/portfolio.conf`) cria `/run/portfolio` `root:root` `0755` e `web`/`api`/`rum` `0750` com os UIDs/GIDs dos serviços; ACL de acesso `g:www-data:--x` (travessia única para o worker do Nginx, mantendo o modo 0750 pela mask `r-x`) e ACL padrão `d:u::rw-,d:g::---,d:o::---,d:g:www-data:rw-,d:m::rw-`. O binário já faz `chmod 0660` após o bind; o teste de tmpfiles prova o modo, as ACLs e a herança no socket com systemd-tmpfiles real. Em rootless, os UIDs/GIDs do host são os mapeados em `/etc/subuid`/`/etc/subgid` declarados no T0 (o arquivo versionado usa a referência rootful 10001/10002/10004). `/run/portfolio/log` e `/var/log/portfolio` pertencem a `www-data` para o sanitizador; `/run/portfolio/signoz-ui` usa o grupo `sudo` como operador padrão no ACL do socket do encaminhador. O arquivo também cria `/var/lib/portfolio` (`root` `0755`), `/var/lib/portfolio/backups` e `/var/lib/portfolio/erasures` (`0700`, `10005:10005`), então o job de retenção conclui numa árvore limpa após apenas `systemd-tmpfiles --create`. `/var/lib/portfolio/restoration` e `/var/lib/portfolio/origins` (`0700`, `root`) guardam o trabalho das restaurações e o estado de cada origem isolada; o operador cria dentro desses dois um diretório por tentativa, com o dono dos jobs. `/var/lib/portfolio/start-guard` (`0700`, `root`) guarda o [marcador de partida](#partida-sem-confirmação-b2): só a guarda escreve nele, e nenhuma linha do arquivo o limpa. As chaves em claro não têm diretório versionado, porque ficam em memória sem swap só durante a restauração.
- **systemd e jobs:** [`portfolio-firewall.service`](../infra/systemd/portfolio-firewall.service) usa `AssertPathExists` do `.nft` e antecede Docker, stack e Nginx. Ele inicia depois de `systemd-tmpfiles-setup.service`, que esvazia `/tmp` no boot enquanto o systemd prepara ali o `/dev` privado da unidade; em paralelo, o firewall falhava e o stack não subia. [`portfolio.service`](../infra/systemd/portfolio.service) sobe só o produto (`up -d --pull never --remove-orphans` com os serviços nomeados), depois de [conferir as imagens](#imagens-antes-de-iniciar-ou-recarregar-p4r), e a guarda espera os oito serviços ficarem saudáveis. Ela termina antes dos 300 s de `TimeoutStartSec`, a unidade exige a montagem do [diretório do marcador](#partida-sem-confirmação-b2), e nada a reinicia sozinho. [`portfolio-telemetry.service`](../infra/systemd/portfolio-telemetry.service) sobe o SigNoz depois, sem que sua falha afete o produto. O drop-in [`nginx.service.d/portfolio.conf`](../infra/systemd/nginx.service.d/portfolio.conf) mantém o Nginx compartilhado independente do stack. [`portfolio-nginx-error-sanitizer.service`](../infra/systemd/portfolio-nginx-error-sanitizer.service) roda o sanitizador como `www-data`; [`portfolio-signoz-ui-forwarder.service`](../infra/systemd/portfolio-signoz-ui-forwarder.service) mantém o encaminhador do socket da UI e acompanha a parada e o início da telemetria.
  - **Timers, todos habilitados:** `portfolio-backup` (backup externo no R2, 03:00 UTC), `portfolio-local-retention` (04:00 UTC), `portfolio-backup-verify` (04:30 UTC), `portfolio-erasure-export` (15 min), `portfolio-heartbeat` (5 min) e `portfolio-alerting` (1 min). Nenhum tem `Requires=portfolio.service`, então parar o stack não os desliga.
  - **Jobs:** os serviços one-shot usam `Requisite=portfolio.service` + `After=portfolio.service`, sem `Requires`/`Wants`/`BindsTo`: com o stack parado, falham sem iniciá-lo. Eles rodam em contêiner (`docker compose ... --profile jobs run --rm --no-deps <job>`), nunca com Node no host. `backup`, `backup-verify` e `erasure-export` passam por `evaluator.py run <job> --`, que registra o resultado usado pelos alertas e pelo heartbeat. `config-upload` é executado pelo operador a cada mudança de configuração ou segredo. A avaliação dos alertas é a exceção: roda no host em Python, para funcionar com o Docker ou o SigNoz parados ([observabilidade](observabilidade.md#quem-avalia-cada-alerta)).
  - **Imagem de operações:** os jobs usam o alvo derivado `runtime-operations` do `docker/Dockerfile`, quinta imagem `operations` do descritor/manifesto/OCI/SBOM/varredura, promovida para `PORTFOLIO_OPERATIONS_IMAGE`. Ela carrega os CLIs de `@portfolio/operations` e `pg_dump`/`pg_restore` do PostgreSQL 18 de `postgres:18-bookworm@sha256:...`, sem montar código do host. O `backup` produz manifesto assinado verificável; o `local-retention` grava em `/var/lib/portfolio/backups` só pela rede `net-migration-pg`, com o `PostgresClock` (D-059).
- **Implantação (T44):** copie os arquivos da tabela sem `mkdir`, `chown` ou `setfacl` manuais: diretórios e ACLs vêm do tmpfiles.d. `PORTFOLIO_OPERATIONS_IMAGE` recebe o digest da quinta imagem `operations` do manifesto; em rootless, os UIDs são os mapeados do T0. Um teste compara a tabela com o Compose e as unidades.

| Origem no repositório | Destino no host |
| --- | --- |
| `infra/compose/compose.production.yml` | `/opt/portfolio/infra/compose/compose.production.yml` |
| `infra/compose/release-images.sh` | `/opt/portfolio/infra/compose/release-images.sh` |
| `infra/compose/start-guard.py` | `/opt/portfolio/infra/compose/start-guard.py` |
| `infra/compose/frozen-config.py` | `/opt/portfolio/infra/compose/frozen-config.py` |
| `infra/compose/postgres-volume.sh` | `/opt/portfolio/infra/compose/postgres-volume.sh` |
| `infra/compose/postgres-lock.sh` | `/opt/portfolio/infra/compose/postgres-lock.sh` |
| `infra/compose/signoz-ui-forwarder.mjs` | `/opt/portfolio/infra/compose/signoz-ui-forwarder.mjs` |
| `infra/alerting/` | `/opt/portfolio/infra/alerting/` |
| `infra/signoz/` | `/opt/portfolio/infra/signoz/` |
| `infra/nginx/sanitizer.py` | `/opt/portfolio/infra/nginx/sanitizer.py` |
| `infra/nginx/` | `/etc/nginx/portfolio/` |
| `infra/firewall/portfolio.nft` | `/etc/portfolio/firewall/portfolio.nft` |
| `infra/tmpfiles.d/portfolio.conf` | `/etc/tmpfiles.d/portfolio.conf` |
| `infra/systemd/nginx.service.d/portfolio.conf` | `/etc/systemd/system/nginx.service.d/portfolio.conf` |
| `infra/systemd/portfolio.service` | `/etc/systemd/system/portfolio.service` |
| `infra/systemd/portfolio-telemetry.service` | `/etc/systemd/system/portfolio-telemetry.service` |
| `infra/systemd/portfolio-firewall.service` | `/etc/systemd/system/portfolio-firewall.service` |
| `infra/systemd/portfolio-nginx-error-sanitizer.service` | `/etc/systemd/system/portfolio-nginx-error-sanitizer.service` |
| `infra/systemd/portfolio-signoz-ui-forwarder.service` | `/etc/systemd/system/portfolio-signoz-ui-forwarder.service` |
| `infra/systemd/portfolio-alerting.service` | `/etc/systemd/system/portfolio-alerting.service` |
| `infra/systemd/portfolio-alerting.timer` | `/etc/systemd/system/portfolio-alerting.timer` |
| `infra/systemd/portfolio-backup.service` | `/etc/systemd/system/portfolio-backup.service` |
| `infra/systemd/portfolio-backup.timer` | `/etc/systemd/system/portfolio-backup.timer` |
| `infra/systemd/portfolio-backup-verify.service` | `/etc/systemd/system/portfolio-backup-verify.service` |
| `infra/systemd/portfolio-backup-verify.timer` | `/etc/systemd/system/portfolio-backup-verify.timer` |
| `infra/systemd/portfolio-erasure-export.service` | `/etc/systemd/system/portfolio-erasure-export.service` |
| `infra/systemd/portfolio-erasure-export.timer` | `/etc/systemd/system/portfolio-erasure-export.timer` |
| `infra/systemd/portfolio-heartbeat.service` | `/etc/systemd/system/portfolio-heartbeat.service` |
| `infra/systemd/portfolio-heartbeat.timer` | `/etc/systemd/system/portfolio-heartbeat.timer` |
| `infra/systemd/portfolio-local-retention.service` | `/etc/systemd/system/portfolio-local-retention.service` |
| `infra/systemd/portfolio-local-retention.timer` | `/etc/systemd/system/portfolio-local-retention.timer` |
| `infra/env/alerts.env.example` | `/etc/portfolio/alerts.env` |
| `infra/env/heartbeat.env.example` | `/etc/portfolio/heartbeat.env` |
| `infra/env/signoz.env.example` | `/etc/portfolio/signoz.env` |
| Preenchido pelo operador | `/etc/portfolio/portfolio.env` |
| Preenchido pelo operador | `/etc/portfolio/api.env` |
| Preenchido pelo operador | `/etc/portfolio/worker.env` |
| Preenchido pelo operador | `/etc/portfolio/web.env` |
| Preenchido pelo operador | `/etc/portfolio/rum.env` |
| Preenchido pelo operador | `/etc/portfolio/migration.env` |
| Preenchido pelo operador | `/etc/portfolio/local-retention.env` |
| Preenchido pelo operador | `/etc/portfolio/backup.env` |
| Preenchido pelo operador | `/etc/portfolio/backup-verify.env` |
| Preenchido pelo operador | `/etc/portfolio/local-backup.env` |
| Preenchido pelo operador | `/etc/portfolio/pre-migration-backup.env` |
| Preenchido pelo operador | `/etc/portfolio/erasure-export.env` |
| Preenchido pelo operador | `/etc/portfolio/config-upload.env` |
| Preenchido pelo operador | `/etc/portfolio/config-payload.json` |

O T44 limpo executa dois reboots reais e coleta `systemctl is-enabled/is-active`, ordem/journal, `getfacl`/`stat`, firewall ativo antes do stack, sockets `/run/portfolio/{web,api,rum}/{a,b}.sock`, respostas HTTP e hashes dos arquivos versionados.

**Verificar (P3m):** `pnpm test` inclui `infra/compose/test/unit`, `infra/tmpfiles.d/test/unit`, `infra/systemd/test/unit` e `infra/firewall/test/unit` (validação do Compose via `docker compose config` — inclusive as mutações de `ports:`, `build`, IPv6, `init`, logs, credencial ClickHouse e limites; ACLs/árvores com `systemd-tmpfiles`; calendários com `systemd-analyze`; inventário de unidades/timers com mutações de `ConditionPathExists`, `Requires=` e dependência do Nginx; política de destinos e cinco mutações do firewall); `pnpm test:compose` exige `PORTFOLIO_DOCKER_CONTEXT` explícito (rootless localmente, `default` na CI) e exercita com Docker real as redes renderizadas do Compose versionado, `nft -c` + recarga atômica em netns descartável, o Compose de desenvolvimento iniciado e reiniciado (T04), o serviço `backup` contra PostgreSQL 18 com manifesto assinado verificado e o `local-retention` sobre árvore criada só por `systemd-tmpfiles --create`; a revisão 2 prova o backup `manual` de 8 dias removido pela retenção (`removed=1 kept=0`), as listas exatas do firewall e a travessia real de pacotes em netns descartável (host↔contêiner negados, mesma sub-rede/GitHub permitidos, cruzada/API-admin/externo negados). O job `compose` da CI roda essa suíte; os dois reboots reais, a coleta de firewall/unidades e o `CONNECT` sem privilégio no host ficam no ensaio pesado T44, nunca no PR.

### Imagens antes de iniciar ou recarregar (P4r)

`portfolio.service` não baixa imagem nenhuma. Em cada `start` e `reload`, um só processo, [`release-images.sh`](../infra/compose/release-images.sh) `up`, faz tudo em ordem e para na primeira recusa. Ele entrega a execução a [`start-guard.py`](../infra/compose/start-guard.py), que impõe os prazos e [suspende a próxima partida](#partida-sem-confirmação-b2) quando esta não se confirma. As recusas dos passos 1 a 3 vêm antes de tocar no stack:

1. **Lê a configuração uma vez** (`portfolio.env`, o Compose e os `env_file` dos serviços) e guarda o projeto inteiro na memória do processo. `signoz.env` não é lido aqui: a unidade só recebe os valores dele pelo ambiente (abaixo). Ainda neste passo, confere nesse texto que o `postgres` [monta de fato o volume do banco](#volume-ativo-do-postgresql).
2. Confere as imagens locais dos oito serviços do produto, inclusive `postgres`.
3. Confere o [volume do banco](#volume-ativo-do-postgresql), com a imagem já conferida.
4. Sobe **esse mesmo projeto**, com `up -d --pull never`, espera os oito serviços ficarem saudáveis e depois confere o volume de novo.

As etapas recebem o projeto pela entrada padrão. Mudar um arquivo depois da leitura não altera o que sobe, e nenhum segredo vai a disco, argumento ou log. Antes eram comandos separados da unidade, e o systemd relia os arquivos a cada um: uma imagem podia ser conferida e outra subir. O validador recusa voltar a esse desenho. Toda conferência nova que dependa da configuração entra nesse script, nunca em `ExecStartPre`. SigNoz e jobs não são conferidos, mas continuam no projeto, para seus contêineres não virarem órfãos. A mensagem fica em `journalctl -u portfolio.service`:

| Recusa (`release images: ...`) | Saída |
| --- | --- |
| `... is not on this machine: download it first` | Baixe a imagem pelo preparo abaixo e repita |
| `... could not be read` | O Docker não respondeu, ou a imagem está danificada: confira `docker info` e baixe de novo |
| `... has test content (label ...)` ou `... is the image with test content` | A referência aponta para a imagem de teste (CA-40): corrija o digest em `portfolio.env` |
| `... does not have the digest of its reference` ou `... is not pinned by digest` | Corrija a referência em `portfolio.env` |
| `... must have a valid name and an exact sha256 digest` | O `prepare` recusou o nome, a tag ou o digest do serviço antes de qualquer acesso ao registry: corrija a referência |
| `the effective database volume name is invalid: use a Portfolio database volume` | O `prepare` recusou o nome do volume que o `postgres` montaria. Use `portfolio_postgres-data` ou `portfolio-` seguido de 1 a 54 letras minúsculas ASCII, dígitos ou hífens |
| `... could not be downloaded: check the registry and the pinned image` | Um pull do `prepare` falhou. Confira o acesso ao registry e a existência do digest indicado na configuração. O texto do Docker não aparece |
| `Compose did not name an image for each service` | Resposta incompleta do Compose: repita; se persistir, confira a versão dele |
| `the Compose file did not render: ...` | A mensagem diz a categoria: variável ausente ou linha inválida de um arquivo de ambiente, com o nome do arquivo e o número da linha só quando o Compose informa os dois. Um `${` sem fim, por exemplo, vem sem linha, e a mensagem para na categoria: confira os valores com `$`. O texto do Compose não aparece, porque pode repetir um segredo |
| `<arquivo>, line <n>: Compose would replace the $ there, so use single quotes` | Ponha o valor entre aspas simples, na linha indicada |
| `Compose did not confirm that it keeps every $ of the environment files` ou `Compose did not prove that it tells when it replaces a $...` | A prova do `$` falhou ou veio incompleta: repita; se persistir, confira a versão do Compose |
| `the start failed, and containers may have changed: check them before you repeat` | O `up` falhou. O texto do Docker não aparece: veja os contêineres como descrito abaixo. O código de saída é o do `up`, e a conferência do volume roda mesmo que a mensagem não possa ser escrita |
| `the database of the project does not mount its own volume, whole and alone` ou `the volume that the database mounts is not the one that the project declares` | O Compose instalado não é o versionado: o `postgres` ficaria sobre outro volume, ou com algo a mais no lugar do banco. Reinstale o arquivo; nada foi tocado |
| `the database volume is not declared external` | O JSON do projeto não declara `external: true` para `postgres-data`. A guarda recusa antes de inspecionar imagens, consultar o registry, sondar o volume ou entregar o projeto |
| `the project does not have exactly the services of the versioned file` | O Compose instalado tem serviço a mais ou a menos, ou a resposta do cliente veio incompleta. Reinstale o arquivo versionado e repita; se persistir, confira a versão do Compose |
| `<arquivo> changed while it was read` | O arquivo mudou durante a captura, também quando ele tem outro nome por link. Termine a edição e repita |
| `the Compose file reads files in a way that is not known` | O Compose instalado não é o versionado, ou usa uma forma que a captura não conhece (abaixo) |

**Como a captura decide** ([`frozen-config.py`](../infra/compose/frozen-config.py), chamado pelo script):

- **Forma do Compose:** o arquivo versionado só pode citar arquivos de ambiente na forma longa atual de `env_file`, com `path` e `required: false`, um por serviço. Recusam **antes** de abrir os arquivos de ambiente: segundo arquivo ou outro campo no mesmo `env_file`, mesmo depois de comentário ou linha vazia; `include`, `extends` e `label_file`; chave entre aspas, explícita (`?`), por alias ou com tag. Acentos e outros caracteres visíveis só valem em comentário de linha inteira; tabulação, retorno de carro, separador de linha do Unicode, BOM e texto que não seja UTF-8 recusam em qualquer lugar. O YAML deixa escrever a mesma chave de vários modos, e um deles faria o Compose abrir o original.
- **Um só nome por arquivo:** o caminho de `-f`, de cada `--env-file` e de cada `env_file` precisa ser absoluto e canônico. `/./`, `//`, `/../`, barra ou ponto no fim recusam antes de abrir os arquivos de ambiente, assim como citar o próprio Compose entre eles. Essa conferência é só do texto.
- **Uma captura por arquivo, mesmo com links:** o descritor aberto diz qual é o arquivo (`st_dev` e `st_ino`), antes de qualquer leitura. Se ele já foi lido por outro nome, link simbólico ou físico, valem os bytes da primeira captura, sem ler de novo. Recusa se tamanho, data de modificação ou data de mudança forem outros, ou se o arquivo for o próprio Compose. Os descritores ficam abertos só até o fim da captura, e o cliente não os recebe.
  - **Limite:** um arquivo trocado por outro entre duas aberturas, como faz um editor que grava e renomeia, é outro arquivo e é lido como tal. A captura não é um instantâneo do conjunto.
- **Prova do `$`:** quando algum arquivo tem `$` antes de um nome, o Compose lê também cópias marcadas. Terminar bem não basta: essa leitura precisa devolver o mesmo projeto inteiro, a menos dos marcadores. Vazia, parcial ou diferente recusa, e o projeto dela nunca é usado. A comparação é em JSON, byte a byte, com o projeto que segue relido pelo próprio Compose: a versão 5.8 quebra as linhas longas do YAML, e um marcador alonga a linha. Antes, um projeto de controle prova que o Compose instalado recusa o marcador. Essa recusa só vale sozinha, em uma linha, e sobre a cópia certa: um aviso ou uma linha em branco ao lado dela recusa tudo, sem mostrar o texto.
- **Montagem do banco:** o modo `mount` não abre arquivo nenhum. Ele recebe o texto congelado, pede ao Compose o JSON desse mesmo texto e exige nele exatamente os serviços da lista do script, que um teste compara com o arquivo versionado: falta ou sobra recusa, também na partida. Depois, exige uma só montagem em `/var/lib/postgresql`: o volume `postgres-data`, com escrita, sem opção e sem nada no mesmo caminho, acima ou abaixo. Além de tipo, origem e destino, a montagem só pode trazer `volume: {}` e `read_only: false`, com esses valores e tipos exatos. Chave desconhecida recusa mesmo com valor vazio ou `false`, e `volume: []` ou `null` também. `volumes_from`, `configs` e `secrets` no `postgres` recusam até vazios, porque o arquivo versionado não os usa. O nome efetivo lido no JSON precisa ser o que as outras conferências usam. Uma forma nova do Compose recusa, e nunca aprova. Um teste com o cliente real prova a forma de cada versão.
- **Imagem por serviço:** a mesma leitura JSON que confere a montagem dá as referências de `prepare`, `check`, `up` e `project`, sem confundir as aspas do YAML com parte da referência, inclusive com registry IPv6 e tag. `config --images` continua sendo uma consulta independente: exige uma referência por serviço, também quando vários compartilham a mesma. `project` confere a lista completa. A validação prévia para baixar continua exclusiva de `prepare` e dos oito serviços do produto.
- **Projeto para a restauração (interno, só para `read_project` do roteiro):** o modo `project` do script não é comando de operação. Ele entrega o volume do banco e o projeto conferido só pelo descritor 9, que precisa ser um pipe anônimo de escrita, separado da entrada e das saídas; arquivo, journal ou saída comum recusam antes de qualquer leitura. O volume do projeto precisa ser o da linha de `portfolio.env` já capturada. Antes da entrega, o Compose lê de novo o próprio texto congelado, com todos os perfis, e precisa nomear a imagem de cada serviço, sem aviso: um corte no meio de uma chave pode ter todos os serviços e o volume, e só essa leitura o recusa. Um corte que ainda forme um projeto válido e completo não é detectável. Um pipe não prova quem está na outra ponta: quem chama guarda a resposta em memória e a descarta inteira se o script falhar.
- **Ambiente e rastreio:** a primeira linha do script desliga `-a`, `-x` e `-v`, e ele retira a exportação das próprias variáveis que guardam o projeto. Sem isso, uma variável de mesmo nome já exportada levaria os segredos ao ambiente do cliente, e `sh -x` os mostraria no stderr.

**De onde vêm os valores na unidade.** `portfolio.service` passa só `portfolio.env` ao script, por `--env-file`. O systemd lê `portfolio.env` e `signoz.env` por conta própria (`EnvironmentFile`), logo antes do comando, e entrega os valores pelo ambiente, que no Compose prevalece sobre `--env-file`. Três consequências, até o M2 da [spec 004, 8.5](../specs/004-infraestrutura.md#85-guardas-de-partida-imagens-locais-e-entrega-da-restauração) unificar a resolução:

- Se um arquivo mudar entre a leitura do systemd e a do script, vale o valor antigo.
- A prova do `$` não alcança `signoz.env` na unidade, porque o Compose nunca abre esse arquivo.
- O preparo abaixo e o roteiro de restauração passam os dois arquivos por `--env-file`. Aprovar ali não prova a mesma configuração que a unidade vai usar.

**Bloqueio de produção.** A unidade com a nova guarda não está liberada para uso em produção antes do M2. Concluir o M2 é pré-condição, não autorização: continuam valendo as restrições da [§8.5](../specs/004-infraestrutura.md#85-guardas-de-partida-imagens-locais-e-entrega-da-restauração). `pronto` confirma apenas o preparo das imagens; não autoriza partida, recarga, primeira instalação nem ativação da unidade.

**Num `reload` recusado antes do `up` (passos 1 a 3), nada muda:** os contêineres seguem os mesmos e a unidade continua ativa.

**Uma falha no passo 4 é outra coisa:** o `up` pode já ter trocado ou parado parte dos contêineres, e a conferência final do volume, que roda também quando o `up` falha, para o contêiner alheio e, se não conseguir, também o PostgreSQL. **A unidade continua `active` mesmo assim**, porque o `reload` que falha não a derruba. Depois de todo `reload` com erro, leia a mensagem em `journalctl -u portfolio.service`, confira os contêineres com `docker ps -a --filter label=com.docker.compose.project=portfolio`, [reconcilie](#partida-sem-confirmação-b2) e só então repita ou volte aos digests de retorno.

**`restart` também é diferente:** ele para tudo antes de conferir, e uma recusa deixa o produto fora do ar. Prefira `reload`, e só pare ou reinicie depois do preparo.

**Preparo em ambiente autorizado, antes de `start`, `reload`, `stop` ou `restart`** (como root):

1. Anote os digests atuais de `portfolio.env`: são os de **retorno**. Não os remova, nem com `docker image prune`, antes de a troca estar validada.
2. Escreva os digests novos em `portfolio.env`. O stack no ar não muda até o `reload`.
3. Rode `prepare` explicitamente. O script valida o projeto e a referência inteira de cada um dos oito serviços antes de acessar o registry. Usa as referências do JSON do projeto capturado, vinculadas aos serviços, e só baixa esses digests no contexto escolhido. Depois do último pull bem-sucedido, confere localmente digest e rótulos de todas elas. É essa conferência que permite `pronto`. Aqui `signoz.env` vai como arquivo, e não pelo ambiente. Mantenha a função `compose` para a [primeira instalação](#volume-ativo-do-postgresql):

   ```sh
   context=default
   services="postgres api-a api-b worker web-a web-b rum-a rum-b"
   compose() {
     docker --context "$context" compose --project-name portfolio --project-directory /opt/portfolio \
       --env-file /etc/portfolio/portfolio.env --env-file /etc/portfolio/signoz.env \
       -f /opt/portfolio/infra/compose/compose.production.yml "$@"
   }
   sh /opt/portfolio/infra/compose/release-images.sh prepare docker --context "$context" compose \
     --project-name portfolio --project-directory /opt/portfolio \
     --env-file /etc/portfolio/portfolio.env --env-file /etc/portfolio/signoz.env \
     -f /opt/portfolio/infra/compose/compose.production.yml -- $services && echo pronto
   ```

   Se a unidade usar outro `PORTFOLIO_DOCKER_CONTEXT`, ajuste `context` uma vez. Na primeira instalação, mantenha esse valor e a função `compose` no mesmo shell do preparo. Sem `signoz.env`, retire a opção dos dois comandos.
4. O `pronto` é uma condição do preparo. Só prossiga para `systemctl reload portfolio.service` quando a recarga estiver autorizada e as demais pré-condições forem cumpridas. A unidade captura e admite as imagens de novo e recusa se uma delas já não estiver no host. Para voltar em ambiente autorizado, restaure os digests de retorno e recarregue, se as imagens ainda estiverem no cache; se faltarem, prepare esses mesmos digests primeiro.

O preparo confere o nome efetivo do volume no projeto capturado antes de inspecionar ou baixar qualquer imagem. O volume ainda pode não existir, como na primeira instalação. O preparo não cria, para ou substitui contêineres, não toca no volume e não limpa o cache. Mesmo com a imagem já local, um erro tardio do pull recusa; pode restar um cache parcial ou com uma imagem que a guarda recusou pelos rótulos. `check`, `up` e `project` nunca baixam.

**Restauração:** este preparo é só da partida, da recarga e da troca de release comuns. Ele não serve ao [roteiro de restauração](#roteiro-de-restauração-e-descarte-da-origem-p3x), que ainda não está disponível para uso em produção: lá, a exportação final roda com as imagens da origem depois da primeira parada, então `portfolio.env` não pode mudar antes dela. O que a restauração exige está em [imagens locais em toda a restauração](#imagens-locais-em-toda-a-restauração).

**Limites:**

- **Boot:** o Docker religa sozinho os contêineres `unless-stopped` que já existiam, antes da unidade. A conferência não os para: ela só impede criar ou recriar.
- **`docker compose up` manual** não passa por ela, e pode baixar.
- **Jobs e telemetria** continuam como estavam.
- **A CLI de deploy** tem a própria conferência, com a [mesma regra](#cli-de-operação-p3y).

### Partida sem confirmação (B2)

**Implementado, com a evidência na CI. Nada disto está instalado nem ativo em host**, e a unidade continua [bloqueada em produção](#imagens-antes-de-iniciar-ou-recarregar-p4r). Regras, prazos e mensagens na [spec 004, 8.5](../specs/004-infraestrutura.md#b2-prazo-de-partida-e-marcador-de-tentativa).

Antes do primeiro pedido que pode mudar algo no Docker, a sonda do volume, a guarda grava `/var/lib/portfolio/start-guard/attempt.json`. Só o sucesso confirmado o remove. Enquanto ele existir, `start`, `reload`, boot e ativação por outra unidade recusam com `a previous start was not confirmed (attempt <id>, stage <etapa>)`, sem chamar o Docker. `systemctl stop` de uma unidade `active` continua a funcionar. Cada `start` ou `reload` termina sozinho em até 290 s, antes dos 300 s do systemd.

#### Consultar e reconciliar

Como root, no host. A consulta só lê:

```sh
/usr/bin/python3 -I -B /opt/portfolio/infra/compose/start-guard.py status
```

1. Anote `attempt` e `stage`, e veja o que fazer na [etapa](#o-que-fazer-em-cada-etapa).
2. Corrija a causa, que está em `journalctl -u portfolio.service`, e confira os contêineres com `docker ps -a --filter label=com.docker.compose.project=portfolio`.
3. Com a prova que a etapa pede, reconcilie a tentativa que você leu. O comando recusa outra:

   ```sh
   /usr/bin/python3 -I -B /opt/portfolio/infra/compose/start-guard.py reconcile <attempt>
   ```

4. Peça a partida de novo, se ela estiver autorizada: `reload` com a unidade `active`, `start` com ela parada ou em falha. `reconcile` não inicia nada nem diz que o stack está saudável.

- **Nunca apague o marcador à mão**, nem o diretório dele. Não há opção de forçar.
- **Marcador ilegível:** `reconcile unreadable` o troca por um válido, em `unknown`, e continua a recusar até um novo boot. Se houver um diretório no lugar do marcador, ele recusa: chame o responsável pela máquina.
- **`reconcile` saiu com 1:** a remoção pode não estar em disco. Confira o disco e repita o mesmo comando. Se houver um diretório no lugar de `reconciled-<attempt>.json`, repetir não resolve: chame o responsável e não mexa nele.
- **Registros:** cada reconciliação deixa um `reconciled-<attempt>.json`, que é a auditoria da sua decisão. Não há limpeza automática, e nenhum deles libera uma partida.

#### O que a consulta responde

| Código | Significado | O que fazer |
| --- | --- | --- |
| `0` | `no pending start`: a última partida foi confirmada ou reconciliada | Seguir |
| `76` | Há marcador, válido ou ilegível | Reconciliar, como acima |
| `75` | Uma partida ou reconciliação está em curso | Esperar que termine e consultar de novo. Nunca encerrar o processo para passar |
| `1` | O diretório falta ou não é seguro, ou não deu para saber | Conferir a instalação do `tmpfiles.d` e o disco. Não criar o diretório à mão |

Outro código, ou o comando ausente, também é dúvida: não peça partida.

#### O que fazer em cada etapa

| Etapa | O que pode estar pendente | O que fazer |
| --- | --- | --- |
| `probe` | A sonda do volume. Não houve `up` | Reinício planejado da máquina e `reconcile`. O produto está como antes do comando |
| `start` | O próprio `up`: um contêiner ainda pode aparecer, parar ou ser trocado | Conferir os contêineres. Se não der para esperar, [parada manual](#parada-manual). Depois, reinício planejado e `reconcile` |
| `protection` | Uma parada pedida para proteger o volume, ou o fim da conferência | Conferir quem usa o volume e se o PostgreSQL está no ar. Depois, reinício planejado e `reconcile` |
| `ended` | Nada: todo pedido teve resposta. O stack ainda pode estar errado | Corrigir a causa e `reconcile`, no mesmo boot |
| `unknown` | Não se sabe: o marcador estava ilegível | Reinício planejado e `reconcile` |

O reinício é planejado e autorizado, porque afeta os outros projetos da máquina. Reiniciar só o Docker, esperar ou ver tudo saudável não prova nada, e o comando recusa. Um volume sem banco legível já deixa `ended`.

#### Enquanto houver marcador

- **Não use `restart`:** ele para o stack e depois recusa a partida.
- **Antes de reiniciar a máquina:** com a unidade `active`, o desligamento derruba o stack, e o boot seguinte fica sem o produto até você reconciliar e pedir a partida. Com ela em falha, o Docker pode religar sozinho os contêineres que já existiam.
- **Produto no ar com a unidade em falha é urgente.** A API volta a aceitar pedidos de eliminação, mas exportação, backup e heartbeat não rodam, porque exigem a unidade. Reconcilie e parta logo ou, se não puder, faça a parada manual. O alerta de unidade inativa cobre esse caso; num `reload` recusado, a unidade segue `active`, e o aviso é só o erro do comando.
- **`systemctl stop` durante uma partida** dá 90 s à guarda, menos do que a proteção do volume pode precisar. O marcador fica: confira os contêineres depois.

#### Parada manual

Depois de um `start` que falhou, `systemctl stop` não derruba o que o `up` deixou. Com a função `compose` e o `context` do [preparo](#imagens-antes-de-iniciar-ou-recarregar-p4r), pare os oito serviços e confira que nenhum aparece:

```sh
compose stop postgres api-a api-b worker web-a web-b rum-a rum-b
docker --context "$context" ps --filter label=com.docker.compose.project=portfolio
```

Contêiner parado assim não volta sozinho no boot. A parada não passa pela guarda, não muda o marcador e não prova nada: um efeito tardio do `up` ainda pode religar algo. Confira outra vez depois do novo boot.

#### Instalar ou trocar a guarda

**A unidade com esta guarda não está liberada para produção:** faltam o M2, o T0 e a autorização. Quando houver, a troca é de tudo junto, sem restauração em andamento e sem partida em curso:

1. Confirme que não há marcador: `/usr/bin/python3 -I -B /opt/portfolio/infra/compose/start-guard.py status` precisa sair com 0. Com qualquer outra resposta, resolva antes com a guarda que está lá. Só na primeira instalação, sem a guarda nem o diretório dela, não há o que consultar.
2. Copie, da mesma versão do repositório:
   - os scripts `/opt/portfolio/infra/compose/release-images.sh`, `/opt/portfolio/infra/compose/start-guard.py`, `/opt/portfolio/infra/compose/frozen-config.py`, `/opt/portfolio/infra/compose/postgres-volume.sh` e `/opt/portfolio/infra/compose/postgres-lock.sh`;
   - a unidade, `/etc/systemd/system/portfolio.service`;
   - o `/etc/tmpfiles.d/portfolio.conf`.
3. Crie o diretório e releia a unidade: `systemd-tmpfiles --create /etc/tmpfiles.d/portfolio.conf` e `systemctl daemon-reload`.
4. Consulte de novo: precisa responder `no pending start`.
5. O roteiro de restauração é desta mesma versão do guia: `~/portfolio-restore.sh` nasce dele a cada restauração. Um script anterior não consulta a guarda e não pode fechar nem abrir o stack. O de uma restauração já no ar serve só para [registrar e descartar a origem](#9-registrar-a-origem) dela.

Nada disso inicia ou recarrega o stack.

**É proibido voltar a uma guarda anterior com marcador pendente**, válido ou ilegível: ela não o lê e repetiria uma partida em dúvida. Reconcilie primeiro com a guarda atual, confirme a resposta 0 e só então volte o conjunto inteiro. O diretório e os registros ficam.

### Volume ativo do PostgreSQL

`PORTFOLIO_POSTGRES_VOLUME`, em `/etc/portfolio/portfolio.env`, diz qual volume tem o banco. Sem a variável, vale `portfolio_postgres-data`. É assim que o stack volta depois de uma restauração, que deixa o banco em um volume novo.

- **O Compose nunca cria nem remove esse volume** (`external: true`). A guarda exige esse booleano no JSON de `postgres-data` em todos os modos; nome e montagem certos, sozinhos, não bastam. Um nome errado falha, em vez de subir um banco vazio.
- **Declarar o volume não basta:** antes de olhar imagem ou volume, subir ou entregar o projeto à restauração, a guarda exige que o `postgres` monte esse volume, e só ele, em `/var/lib/postgresql`. Sem isso, um Compose que declarasse o volume certo e montasse outro só seria percebido depois da subida. O `signoz-metadata-db` usa o mesmo caminho com o volume dele e não interfere. Que nenhum **outro serviço** monte o volume do banco novo ainda é do M4.
- **[`postgres-lock.sh`](../infra/compose/postgres-lock.sh) é o entrypoint de todo contêiner PostgreSQL sobre um volume do Portfolio:** o serviço `postgres` do Compose e o contêiner avulso do roteiro de restauração. Antes do servidor, ele toma `flock` exclusivo em `/var/lib/postgresql/.portfolio-database.lock`, grava `container <id>` no arquivo e mantém a trava até o processo terminar; o kernel a solta mesmo em `SIGKILL`, sem limpeza. Quem chega depois sai com `postgres volume: already in use by container <id>`. Um contêiner alheio que não use esse entrypoint não é impedido pela trava. No roteiro de restauração, só [`start_restored`](#5-criar-o-banco-novo) inicia o avulso, com esse mesmo entrypoint.

  O arquivo da trava fica no volume depois do descarte da origem, ao lado do diretório `18`. A [conferência final](#10-descartar-a-origem) aceita só esses dois.
- **[`postgres-volume.sh`](../infra/compose/postgres-volume.sh) lista quem usa o volume antes e depois de cada `start` e `reload` de `portfolio.service`,** chamado por [`start-guard.py`](#partida-sem-confirmação-b2), que recebe a execução de `release-images.sh`, com o volume do projeto que sobe. Ele só lê: a busca do banco dentro do volume, que cria um contêiner, e as paradas abaixo são do próprio `start-guard.py`, depois do marcador. Cada parada tem o próprio prazo, e o tempo de parar o banco fica reservado mesmo que um intruso demore. Antes, recusa sem alterar nada e a mensagem fica em `journalctl -u portfolio.service`. Depois, confere de novo que só o contêiner `portfolio/postgres` monta o volume; para e falha com o identificador completo de qualquer outro, e para também o esperado se não conseguir pará-lo. Se o `up` falhou, a mesma conferência só acrescenta o que achar de alheio, e a falha original continua valendo. O texto do Docker e o nome do contêiner nunca aparecem: veja de quem é o identificador com `docker ps -a --filter id=<id>`. O próprio Docker compara os rótulos e responde só o identificador e se o contêiner é o do produto. O identificador é sempre o completo, de 64 dígitos: o Docker procura primeiro por nome, e um curto poderia ser o nome de um contêiner de fora do volume. Uma lista que falha, ou com uma linha fora desse formato, não conta como lista vazia: recusa sem usar nada dela. Em um `reload` recusado **antes** do `up`, o banco no ar continua o mesmo; recusado depois, o PostgreSQL pode ter sido trocado ou parado com a unidade ainda `active`:

| Recusa | Causa |
| --- | --- |
| `PORTFOLIO_POSTGRES_VOLUME must be ...` | Só valem o nome padrão e `portfolio-<a-z, 0-9 e ->`, com até 64 caracteres. Isso exclui os outros volumes do projeto e do host |
| `... does not exist` | Nome errado, ou host novo sem a primeira instalação |
| `... is also used by a container to remove first` | Outro contêiner monta o volume, mesmo parado. Dois servidores sobre os mesmos arquivos os corrompem, e um não enxerga o outro |
| `unexpected container(s) mount ... and were stopped` | O contêiner apareceu depois da conferência prévia e foi parado; a unidade falha |
| `expected one portfolio/postgres container on ..., found <n>` | Não há exatamente um contêiner do produto no volume; a unidade falha. Com `and did not stop the other(s): <ids>`, há também contêiner alheio, que **não** é parado: confira de quem é e remova-o, porque a próxima partida o recusa |
| `Docker did not list the containers` | O Docker não respondeu, ou a resposta não é uma lista válida. Depois do `up`, nada se sabe do volume: confira com `docker ps -a --filter volume=<volume>` |
| `could not stop the unexpected container(s) ...` | A parada do contêiner alheio falhou ou não pôde ser confirmada; a unidade falha e manda parar também o PostgreSQL. A mensagem diz se o Docker confirmou essa parada. Com `was not confirmed`, os dois podem estar gravando nos mesmos arquivos: confira com `docker ps --filter volume=<volume>` e pare os dois à mão |
| `no time was left to stop: <ids>` | Esses contêineres não couberam no prazo da proteção e continuam no volume: o PostgreSQL foi parado em seguida, se possível. Pare-os à mão antes de reconciliar |
| `... has no PostgreSQL 18 database that the server can read` | Volume vazio, de outra versão, já descartado, ou origem de uma restauração, que fica ilegível de propósito |

**Primeira instalação.** A instalação com a nova guarda permanece bloqueada em produção até o M2, que é pré-condição, não autorização. `pronto` não autoriza criar o volume, subir o banco nem ativar a unidade. Em ambiente autorizado, com o firewall do Portfolio carregado e as imagens [baixadas e conferidas](#imagens-antes-de-iniciar-ou-recarregar-p4r), a criação explícita do banco usa a função `compose` do preparo:

```sh
docker --context "$context" volume create portfolio_postgres-data
compose up --detach --wait postgres
```

Depois provisione os papéis e rode `migration`. Execute `systemctl enable --now portfolio.service` somente quando a ativação estiver autorizada e as pré-condições da §8.5 forem atendidas.

**Depois de uma restauração.** O [roteiro](#roteiro-de-restauração-e-descarte-da-origem-p3x) ainda não está disponível para uso em produção. A unidade não baixa nada: sem a imagem local, não sobe nem o destino, nem a origem de volta. O [passo 8 do roteiro](#8-conferir-e-liberar) remove o contêiner avulso, mantém o volume e muda `portfolio.env`: as imagens e os metadados da release, se forem outros, o volume, `portfolio-restored-<ID>`, e a senha administrativa, que é a do cluster novo e que o healthcheck usa. O banco ativo passa a ser o contêiner `postgres` do Compose, sobre o mesmo volume, e esse volume é a origem da restauração seguinte. Escreva a variável em uma linha só, sem aspas nem espaços: o roteiro recusa outra forma, porque o systemd e o Compose a leriam de modos diferentes. Para voltar à origem antes da liberação, veja [Abandonar a restauração](#abandonar-a-restauração).

**Limites:** a conferência prova que há um banco PostgreSQL 18 legível, não que a restauração terminou; isso é papel do `verify`. Um `docker compose up` manual não passa pela conferência prévia do volume nem das imagens, e só recusa volume inexistente, mas o `postgres` do Compose continua com a trava. Um contêiner alheio que monte o volume sem `postgres-lock.sh` só é parado depois da subida, quando a unidade já o detecta; entre a subida e a parada, dois servidores podem coexistir por instantes. Ao trocar o nome, quem recria o contêiner é o Compose, conferido com a versão 5.8: confirme a do host no T0.

### Restauração isolada, fusão de eliminações e origem (P3r)

**Extensão planejada na [P4, aprovada](../specs/005-site-publico.md#cópia-pelo-operador):** o cliente no equipamento do operador usa SSH para acionar o controlador de execução única na VPS. A prova editorial cumulativa fica fora da VPS, separada dos backups R2. Consultar o inventário independente vigente antes de confirmar intenção e resultado. A prova não pode reconstituir seu próprio inventário.

Na [sucessão editorial](../specs/005-site-publico.md#referência-entre-ciclos), preservar intenção e vetos se a comunicação cair. Com `$DONE` comprovado, reconciliar só o destino verificado. Em host limpo, não depender de arquivos da VPS perdida. Sem prova atual, manter o blog bloqueado mesmo com declaração de perda. Isso não impede `close`, revogação ou recuperação dos demais serviços, nem dispensa a exportação final obrigatória de eliminações com origem legível.

O pacote [`@portfolio/operations`](../packages/operations/src/restoration.ts) concentra a restauração local da Spec 004, 8.1/8.2 (T31/T41), sem acessar R2 nem receber a chave privada Ed25519 do host. `validateRestorationBundle` valida o conjunto local pela assinatura Ed25519 com intervalos de validade/revogação das chaves públicas no formato estrito único (`string` ou `{publicKey, validFrom, validUntil, revokedAt}`) na emissão do manifesto, de cada lote e do pacote config, hashes/tamanhos do dump e baseline cifrados (`age`), baseline contra o manifesto, integridade histórica do ciphertext de configuração registrado no manifesto (`configSha256`/tamanho, sem decifrar versão revogada), lote cumulativo `erasures/` e `hold/` (envelope assinado, hash/tamanho do ciphertext, decriptação com o par `age` de teste ou do proprietário), cobertura e autorização, e exporta, grava e relê o lote final quando o banco original está acessível. `inspectRestorationBundle` faz as mesmas conferências sem efeito nenhum, para a simulação e as etapas do CLI: o lote final já precisa estar entre os de `erasures/`, onde é só lido, e a exceção de perda total volta na resposta para a execução auditar. Uma execução não aceita essa leitura no lugar da exportação. `restoreIsolatedDatabase` adquire a trava do `tempRoot` (recusando chamada concorrente sem apagar o dump ativo) e varre resíduos `portfolio-restore-*` no início, antes de qualquer recusa ou validação, inclusive a de um chamador que peça a execução sem os efeitos (auditoria e exportação final), e restaura em banco novo, vazio e já provisionado usando o login `portfolio_migration` com `pg_restore --no-owner --no-acl --exit-on-error`, confere contagens por tabela de `app`/`auth`/`pgboss`, hash de migrations e tabela `UNLOGGED` vazia antes de qualquer mutação, executa as migrações da release de destino até o hash esperado, aplica a fusão de 8.1 e depois apaga sessões/verificações/tokens OAuth de `auth.account`, revoga todas as concessões e executa o `bootstrap-owner` explícito obrigatório pelo callback `bootstrapOwner`. O dump claro decriptado fica em diretório `0700` com arquivo `0600` apenas durante a restauração e é apagado em sucesso, erro, aborto ou sinal real de término (`SIGTERM`/`SIGINT`/`SIGHUP`, que abortam o `pg_restore` inclusive durante a verificação `--list`, encerram o grupo do filho e limpam os diretórios temporários ativos antes de sair com o código do sinal); a restauração exige o callback explícito de bootstrap do owner e recusa concluir sem ele. Na fusão, `pending` sobre operação terminal `succeeded` é reconciliado para `done`/`state_version 2`; conflito com operação terminal negada/falha falha fechado.

- **Fusão única:** une por `(organization_id, operation_id)` o que as [quatro testemunhas](#quem-lê-ou-reduz-as-eliminações) do banco restaurado dizem e todos os lotes válidos (inclusive `hold/`): `done` vence qualquer outro estado, de versão igual ou maior, em qualquer fonte; depois vence o maior `stateVersion`. Dois estados terminais diferentes geram o alerta `erasure-conflict`, e duas mensagens para a mesma operação recusam. O lote só desempata entradas do mesmo estado: vence o snapshot (mesmo mais antigo que ele) e, entre lotes, vale o maior `(sequence, coverageAt)`. A `sequence` final de cada entrada é sempre a maior entre as entradas (nunca a sequência máxima de outro lote) e o gerador `app.erasure_registry_sequence` é ajustado acima do maior valor do snapshot, do manifesto e dos lotes antes das mudanças de estado; quando duas entradas têm o mesmo número, como o 0 dos pedidos legados ou lotes que sumiram depois do `load`, a primeira o mantém e as outras recebem números acima de toda a união, do manifesto, dos lotes e do que o gerador do backup já deu. O gerador nunca recua. `done` e `pending` eliminam a mensagem e apagam o registro de envio (`contact-message.submit`), inclusive em pedido posterior ao snapshot sem criação de operação; a mensagem já sem conteúdo que nenhum pedido nomeia, ou só um evento sem operação, recebe o mesmo tratamento, com auditoria própria (`erased_without_request`); `denied` não elimina; `failed` mantém o motivo e vai ao relatório separado para decisão do owner; jobs de `contact.erase` e `contact.erase.dead` são localizados por organização e `operationId` do payload e descartados; toda decisão é auditada sem PII. Mensagem ausente conta como já eliminada. Um lote rejeitado bloqueia toda a união mesmo quando outro lote cumulativo válido existe e dispara `alert` `erasure-batch-rejected` com origem e chave, sem perda silenciosa de cobertura. Registro lesado/regredido é recusado frente à evidência externa; quando o banco de origem está acessível, o caminho auditado opcional `recomposeFinal` + `auditRecomposition` une todos os lotes válidos e as entradas do próprio export final regredido (pela mesma regra), jamais descartando uma eliminação que só exista no export regredido; exige que o lote assinado corresponda exatamente à união e registra `final-export-recomposition` antes de persistir o export final; sem ambos falha fechado.
- **Resíduo de envio:** um lote só com `ciphertext.age` nunca entra na união, mas sempre gera o alerta `erasure-batch-incomplete` com a chave. Se for mais novo que o último lote válido, ou se a chave não tiver data, conta como cobertura inválida e bloqueia; só a exceção auditada de perda total o aceita. Qualquer outro lote incompleto, inclusive envelope sem ciphertext, bloqueia a restauração.
- **Lote assinado que perdeu uma parte:** o R2 não remove nada antes do fim do lock, então a falta é dano. `fetch-backup` só o trata como expirado se estas três provas existirem: está em `erasures/`; a idade medida pelo próprio R2 (`Last-Modified` do objeto e `Date` da listagem) chegou aos 100 dias do lock, pela mesma função da verificação remota ([`object-locks.ts`](../packages/operations/src/object-locks.ts)); e um lote completo mais novo, de sequência igual ou maior, o substitui. Sem uma delas, ele fica em `WORK`, aparece com a chave e o motivo, e bloqueia, mesmo com lote completo mais novo, que pode vir de um registro também danificado. A data na chave não serve de prova: ela é do início da exportação, e o objeto pode ter sido criado depois. Em `hold/` nada expira.
- **Aquisição dos lotes ([`batch-acquisition.ts`](../packages/operations/src/batch-acquisition.ts)):** o diretório de cada lote em `WORK` é o único registro do que se viu dele, e a restauração recusa todo diretório que não seja um lote completo. Cada etapa confere `.comparing` e lê os lotes e `rejected/` dentro da mesma trava que o download e o `--set-aside` tomam: o que eles mudaram até ali entra na cobertura e no código.
  - Antes do primeiro pedido, cada lote cujo envelope está na listagem ganha o seu diretório, com `.acquiring` e a data que o R2 deu ao objeto. Cada parte vai para o disco quando chega, sem depender da outra. Uma queda ou um erro do R2 deixa o lote incompleto, nunca com a aparência de um envio que parou.
  - `.acquiring` sai quando o lote fica completo ou quando falta uma parte com o lock ainda valendo, o que grava a perda de vez. Se o lock já tinha acabado, valem as três provas acima.
  - A chave não prova que o lote é o mesmo. A cada download, o envelope do R2 é comparado também com o de uma cópia íntegra; o ciphertext não é baixado de novo, porque o envelope fixa o hash dele. Um envelope diferente vira outra versão, em `<key>.2`, e bloqueia até o proprietário escolher.
  - **Conflito não expira.** As três provas de expiração só valem para uma chave com uma única versão. O fim do lock, um lote mais novo, a ordem de chegada ou o desaparecimento de uma das versões não o resolvem. O que já expirou fica em `WORK/expired`, só para comparar: se outra versão da chave aparecer depois, em qualquer fonte, ele volta como conflito.
  - **Todas as cópias contam.** Em `hold/`, o lote é lido de qualquer diretório que termine em `<key>/`. Cada cópia que a listagem mostra com envelope responde por si: ou o envelope dela assina o mesmo conteúdo que o de uma versão que está em `WORK`, com as duas assinaturas conferidas, ou ela fica como outra versão, ou como perda. Uma cópia íntegra não responde por outra que deu 404 ou veio vazia, inclusive quando a íntegra é a de `WORK`, de um download anterior.
    - Antes do primeiro pedido, a cópia ainda não comparada ganha o seu diretório (`<key>.2`, ...), e `.places` diz de onde ela é. Ele só sai se a cópia responder com um envelope conhecido ou se o proprietário decidir sobre ela. Só a própria cópia se repara: o envelope de outro lugar não ocupa o diretório dela.
    - Os lugares cujo lote já está completo em `WORK` ficam em `.comparing`, um arquivo por fonte, até o fim da comparação. Se o download parar antes, `load`, `merge`, `verify` e `recompose` recusam, e o que a próxima listagem não mostrar mais vira perda.
    - A única falta explicada é a do ciclo de vida: 404 em `erasures/`, com o lock vencido pela data do R2 e o lote já completo em `WORK`. Um envelope vazio nunca é.
    - Quando o envelope é igual, o ciphertext da cópia não é pedido. Um ciphertext que a listagem nunca mostrou com envelope não é uma cópia assinada.
  - **O que o R2 tem e onde foi parar.** O download classifica cada chave completa da listagem: na união, só retirada pelo proprietário, ou expirada no meio. O que não cabe em nenhuma das três é uma recusa. A contagem é por chave, como a de `--list`, então duas cópias em `hold/` valem uma.
  - A mesma chave em duas fontes (`erasures/`, `hold/` e `local/`) precisa ter o mesmo conteúdo assinado, o que o `load` confere de novo. Só a serialização do JSON pode mudar.
  - **Lotes do host.** Os backups locais gravam o seu lote em `/var/lib/portfolio/erasures`, e o manual não o envia ao R2. Eles entram pela mesma aquisição, como a fonte `local/`. O envelope é o primeiro arquivo gravado ali: um diretório sem ele perdeu uma parte.
- **Falhas fechadas e perda total:** lote ausente ≠ lote vazio válido (`entries: []`, `sequence: 0` assinado), assinatura/hash inválidos, `sequence` menor que o manifesto, `coverageAt` anterior ao snapshot, intervalo residual acima do limite e `hold/` antigo são recusados. Com o banco original acessível a exportação final é obrigatória após parar escritas e sua falha recusa a restauração mesmo com confirmação; o proprietário só pode aceitar intervalo sem cobertura em perda total simulada, com confirmação explícita cuja auditoria registra motivo e intervalo (nunca assinatura/envelope inválidos). Em perda total a restauração exige `incident` com evidência de revogação GitHub confirmada ou declaração explícita `noIncident: true`; omitir `incident` falha antes de tocar o alvo.
- **Configuração e incidente:** o inventário externo do proprietário escolhe somente a versão vigente (`activeVersion >= minimumVersion`), exige publicação concluída e nunca retrocede para versão anterior quando a nova falta ou está adulterada; um backup v4 com v5 vigente usa apenas v5, mantendo a prova de integridade histórica de v4. Em incidente, a evidência da revogação das autorizações GitHub é exigida antes da restauração; depois da fusão, o owner só volta pelo bootstrap explícito.
- **Origem isolada:** [`origin-isolation.ts`](../packages/operations/src/origin-isolation.ts) registra a origem parada com prazo padrão de 7 dias, configurável até 366. O estado fica em `/var/lib/portfolio/origins/<id>/origin.json`, o diretório que o avaliador lê para o alerta `erasure-origin-expiry`; o `tmpfiles.d` cria a raiz `origins`. O roteiro mascara `portfolio.service` e deixa o volume ilegível para o PostgreSQL; a permissão original fica em `/var/lib/portfolio/origins`, fora do `WORK`. `discardIsolatedOrigin` exige prazo vencido e confirmação do owner própria dessa origem (`origin-discard`), e audita sem PII toda recusa, falha e remoção. O CLI audita também o que recusa antes de chamá-la, uma vez por tentativa com `--confirm`.
  - **Invariante:** nada alcançável pela remoção pertence ao banco ativo, e a remoção não atravessa montagens. Na dúvida, recusa. O registro, a recuperação de identidade e o descarte fazem a mesma inspeção ([`filesystem-isolation.ts`](../packages/operations/src/filesystem-isolation.ts)).
  - **Inspeção:** cada caminho é traduzido para onde o dado está de fato (dispositivo e caminho no filesystem, por `/proc/self/mountinfo` e `mnt_id`) e comparado nos dois sentidos. Contam como banco ativo o diretório, as submontagens e o destino de cada link simbólico, como tablespaces e `pg_wal`. Os inodes das duas árvores também são comparados, inclusive hardlinks.
  - **Recusas:** `target_is_active_database`; `target_contains_mount` (há montagem na origem, a origem é ponto de montagem, ou outro processo visível a monta, inclusive em outro namespace); `target_invalid` (contém o estado do isolamento); `target_in_use` (outro processo monta o volume que contém a origem, há PostgreSQL com diretório de trabalho nela, ou existe `postmaster.pid` nela ou acima); `target_not_removable` (o usuário do job não pode remover tudo, conferido antes da primeira remoção); `target_isolation_unverifiable` (não foi possível provar a separação, inclusive link do banco ativo que não leva a lugar nenhum).
  - **Cluster ativo:** com `activeSystemIdentifier`, lido pela conexão, o identificador em `global/pg_control` do caminho ativo precisa ser o mesmo (`active_target_mismatch`), o da origem precisa ser outro, e o servidor ativo precisa estar visível ao job (`active_server_not_visible`). A CLI sempre o informa.
  - **O que se consegue provar:** dentro do mesmo filesystem, em ext2/3/4, XFS, Btrfs, F2FS, tmpfs e overlay. Entre filesystems diferentes, só tmpfs e disco local apoiado em hardware. Loop, FUSE, NFS e ZFS são recusados, assim como overlay ou Btrfs combinado com outro filesystem.
  - **Remoção:** a origem é renomeada para `.portfolio-discard-<aleatório>` no mesmo diretório, inspecionada de novo com esse nome e só então apagada, por descritores que conferem a montagem de cada diretório. Recusa ou falha devolve o nome original. O estado grava `quarantinePath` antes de renomear, e a tentativa seguinte retoma dali. Se a origem e a quarentena existirem ao mesmo tempo, o descarte responde `removal_state_incomplete`: retire o diretório recriado no caminho da origem e repita.
  - **Identidade:** o registro grava `dev`, `ino`, instante de criação e uma impressão do conteúdo do primeiro nível, e outro diretório no mesmo caminho é recusado (`target_identity_mismatch`), mesmo que reaproveite o inode. Sem instante de criação no filesystem, vale a impressão. `recoverLegacyOriginIdentity` cobre três casos, todos auditados: estado antigo sem identidade (`origin-identity`), estado com `dev`/`ino` mas sem instante de criação e `st_dev` alterado por reboot ou remontagem (ambos `origin-identity-change`). Nos dois últimos, o inode precisa ser o registrado e o owner confirma `targetDev`/`targetIno`, lidos com `stat -c '%d %i' <origem>`. Recuperar limpa `removalStartedAt`.
  - **Queda e auditoria:** estado, auditoria e remoção passam por `fsync` (arquivo e diretório) antes do efeito seguinte. Com a origem ausente, o descarte só conclui se `removalStartedAt` estiver gravado (senão, `target_missing`), se houver identidade registrada (`target_identity_unavailable`), se o diretório que a continha for o mesmo (`removal_unproven`, por exemplo com o volume desmontado) e se a confirmação for posterior a ele. O audit de sucesso (`audit.jsonl`, `0600`) vem antes de `discardedAt` e não se repete na retomada. Fragmento deixado por escrita parcial é mantido, e a entrada nova começa em linha própria.
  - **Recusa sem horário:** o prazo e a auditoria usam só o relógio do banco ativo. Se ele não responde, `discard --confirm` e `recover --confirm` recusam com `clock_unavailable` e gravam `"clock":"unavailable"`, sem `occurredAt`: a hora do host não serve de instante. Nenhuma outra entrada vem sem instante, e essa não conclui uma retomada nem prova um descarte. Sem a trava, ou com `origin.json` ausente ou de permissão ampla, nada é gravado, porque não há estado confiável que diga de qual origem se trata.
  - **Limites:** `activeTargetPath` é declarado pelo operador; sem `activeSystemIdentifier`, o módulo não o confere com o banco em uso. Execute com permissão de leitura nas duas árvores e com os processos do host visíveis: contêiner parado não aparece, e um processo que o job não pode inspecionar só é visto pelas montagens ou, se for PostgreSQL do mesmo dono da origem, recusado como dúvida. Um processo privilegiado que descubra o nome aleatório e monte a origem durante a remoção não é impedido. Tablespaces externos da própria origem não são apagados. O parâmetro `removeOrigin` substitui a remoção padrão e perde a quarentena.
- **CLI (P3x):** `fetch-backup`, `restore-backup`, `erasure-recompose` e `isolated-origin`, no [roteiro abaixo](#roteiro-de-restauração-e-descarte-da-origem-p3x). A restauração é dividida em `load`, `merge` e `verify` porque as migrações e o `bootstrap-owner` pertencem à imagem da API; `restoration.json` prende as etapas ao mesmo banco, por identificador do cluster e OID. Fusão e limpeza de acesso ficam em uma só transação. Os lotes entram na união um a um, então a memória não cresce com a quantidade deles.
- **Nota sobre slots:** a CLI de slots de `infra/deploy` (`promote`, `rollback`, `retire`, `recover`) não faz parte deste roteiro: `portfolio.service` e os filtros do Compose não enxergam os contêineres que ela inicia, e a integração dela com o Compose é a próxima fatia (P3y).
- **Pendente em outras fatias:** jobs versionados no Compose para estes comandos; `backup-verify` acusar um lote de `erasures/` que sumiu dentro do lock, o que exige um inventário dos lotes esperados; e o avaliador avisar por e-mail os códigos `erasure evidence`. O vencimento da origem já gera o alerta `erasure-origin-expiry`.
- **Worker (P3r):** o worker consulta `app.erasure_registry_state(uuid, uuid)` (`SECURITY DEFINER`, dono `portfolio_erasure_trigger`, execução só para worker e migração) e recusa, sem eliminar nem reabrir, operação `pending` cujo registro já esteja `done`/`denied` (`outcome: "refused"`, `reason: "registry_closed"`); a recuperação de eliminações sem job também ignora esses pedidos para não reenfileirar um registro encerrado. API e worker continuam sem privilégio direto na tabela e na sequência do registro.

**Verificar:** `pnpm --filter @portfolio/operations test:integration` cobre `restoration*.int.test.ts` com PostgreSQL real e chaves de teste distintas, `pg_restore`/`pg_dump` da imagem fixada por digest, casos (a) a (g), precedência/tie/sequência, configuração v4→v5, falhas fechadas e `hold/` antigo, backup legado 0.4.2 restaurado após migração, duas restaurações com relógio injetado compartilhado e limpeza do dump claro em interrupção; `pnpm --filter @portfolio/worker test:integration` cobre a recusa do worker e da recuperação com registro encerrado; `pnpm --filter @portfolio/db db:check` e `src/roles.int.test.ts` confirmam a nova função e os privilégios exatos.

#### Quem lê ou reduz as eliminações

Um banco tem quatro testemunhas de uma eliminação: a linha de `app.erasure_registry`, a operação, o evento e a própria mensagem sem conteúdo. Qualquer uma pode se perder ou ser alterada, então ninguém lê o registro sozinho. `readKnownErasures` ([`known-erasures.ts`](../packages/operations/src/known-erasures.ts)) lê as quatro e as entrega, **cada uma como fonte separada**, à única união, `createErasureUnion` ([`erasure-merge.ts`](../packages/operations/src/erasure-merge.ts)). Escolher uma antes da união esconde o que as outras dizem.

A mensagem sem conteúdo não tem pedido próprio. Se algum que a nomeia já consta `done`, nada muda. Senão, ela prova a eliminação pelo pedido aberto mais recente e, se não há pedido aberto, pelo último, negado ou com falha, na ordem do instante e do ID da operação. O lote leva esse pedido como `done`, com a contradição do registro no journal: só `pending` perderia para outro lote que o dá como negado, e a mensagem voltaria.

| Ponto | O que lê | Função |
| --- | --- | --- |
| Lote periódico, final, do backup diário e do pré-migration (`erasure-export.ts`) | As quatro testemunhas | `readKnownErasures` |
| Banco restaurado, no `load` e de novo no `merge` (`restoration.ts`) | As quatro testemunhas | `readKnownErasures` |
| União dos lotes, da exportação final e da recomposição (`restoration.ts`) | Lotes assinados | `createErasureUnion` |
| O que o `merge` vai aplicar (`restoration.ts`) | União dos lotes, do `load` e do banco agora | `uniteKnownErasures`, sobre `createErasureUnion` |
| Prova do `verify` (`staged-restoration.ts`) | As linhas do registro, comparadas com o que o `merge` prometeu, e o conteúdo das mensagens | `readKnownErasures().registry` |
| Próximo número do gerador, sem usá-lo, no `merge` (`restoration.ts`) e no `verify` (`staged-restoration.ts`), que recusa se ele já foi usado ou não existe | Só o gerador, sem ler pedido nenhum | `readNextErasureSequence` |
| Sequência do manifesto (`snapshot.ts`) | Só o número máximo, sem estado de nenhum pedido | `readErasureSequence` |
| Pedidos abertos e estado de um pedido, no worker (`stalled-erasures.ts`, `unit-of-work.ts`) | Um pedido por vez, sem reduzir o conjunto | `app.erasure_registry_state` |
| Ensaio local com dados sintéticos (`backup-restore.sh`) | Contagem e máximo, para conferir o próprio ensaio | `psql` |

As migrações `0002` e `0003` escrevem o registro. O preenchimento inicial da `0002` escolhe uma testemunha por pedido (operação terminal, depois evento), mas não apaga as outras, que continuam a ser lidas aqui.

[`known-erasures.test.ts`](../packages/operations/src/known-erasures.test.ts) protege essa lista por busca no texto do código (TypeScript, JavaScript, SQL, shell, Python e Astro de `packages`, `apps`, `infra`, `scripts` e `docker`, fora testes e a pasta `migrations`):

- **Arquivos:** reprova todo arquivo que cite o registro, a ação, os eventos ou o `erased_at` e não esteja na lista do teste. Os de `packages/operations`, os adapters e os scripts precisam estar também na tabela acima.
- **Consultas:** reprova leitura do registro fora de `known-erasures.ts` e `backup-restore.sh`, e escrita fora de `restoration.ts`. Reconhece `from`, `join`, `using`, listas de tabelas, `table`, `copy`, `insert`, `update`, `delete`, `merge` e `truncate`, com ou sem o schema `app` e aspas, e as formas do Drizzle. Escrita com `returning` conta como leitura.
- **O que não vê:** nome montado em partes, tabela do Drizzle renomeada na importação e leitura indireta por função ou view. `migration-check.ts` fica fora da segunda regra, porque guarda o texto das migrações. A prova é por arquivo, não por função.

**Quando as testemunhas discordam**, o lote sai mesmo assim, com `done` absorvente, e o job escreve um alerta por caso (`erasure evidence: <código>`, no máximo 20 por código e o total):

| Código | Causa | Efeito |
| --- | --- | --- |
| `erasure-registry-missing` | A linha do registro sumiu | O pedido entra pelas outras testemunhas, com `sequence` 0. A fusão usa a maior `sequence` que outra fonte tenha para ele. Se nenhuma tiver, ele fica com 0, a não ser que outro pedido já o ocupe ou que a própria fusão conclua um pedido aberto: aí recebe um número novo |
| `erasure-registry-contradiction` | O registro diz algo mais fraco que as outras. Sai uma vez por pedido | Vale a eliminação |
| `erasure-conflict` | Dois estados terminais para um pedido | Vale `done` |
| `erasure-witness-missing` | A tabela de mensagens não existe | O export segue com as outras. Só um banco que não é o do Portfolio chega aqui |
| `erasure-unexplained` | Mensagem sem conteúdo que nenhuma operação nomeia | O lote leva todo o resto, mas não tem como levar esta até o owner [nomeá-la em um pedido](#uma-mensagem-eliminada-que-nenhum-pedido-nomeia). `erasure-export` publica, **sai com 1** e não imprime a `key`; o avaliador alerta `erasure-coverage-delay`. O backup segue: o dump já tem a mensagem sem conteúdo |

A `sequence` do envelope continua sendo a maior do registro, então os lotes já publicados seguem válidos e em ordem. Um número que falta no meio não prova nada: cada mudança de estado e cada transação desfeita também deixa um. Se a linha perdida for a de maior número, a sequência recua, e a restauração recusa até a [recomposição](#exportação-final-que-regrediu).

**Limites.** Uma eliminação sem nenhuma das quatro testemunhas é indetectável. Com `erasure-unexplained`, uma restauração em perda total de um backup anterior traria aquela mensagem de volta, porque nenhum lote a tem: [trate o alerta](#uma-mensagem-eliminada-que-nenhum-pedido-nomeia) antes. Uma operação que nomeia duas mensagens [interrompe exports e backups](#uma-operação-que-nomeia-duas-mensagens) de propósito, porque o formato do lote só comporta uma e escolher traria a outra de volta. Os outros alertas ficam só no journal do job: o avaliador ainda não os transforma em e-mail (`infra/alerting`).

Custo do export com 10 mil mensagens eliminadas e as quatro testemunhas de cada uma: 5 a 11 s com o host sobrecarregado (carga acima de 60), em um ciclo de 15 minutos. As leituras usam o login `portfolio_backup`, sem privilégio novo.

#### Uma mensagem eliminada que nenhum pedido nomeia

É o alerta `erasure-unexplained`: a mensagem está sem conteúdo, mas nenhum registro, operação ou evento com operação a cita. Nenhum caminho do produto gera esse estado, só dano ou edição manual. A saída é o owner pedir a eliminação de novo, pelo caminho normal: a API aceita mensagem já eliminada, conclui o pedido na hora, e o lote seguinte a leva.

**Janela:** até o pedido e o lote seguinte, uma perda total restaurada de um backup anterior à eliminação traz o conteúdo de volta. Trate o alerta no mesmo dia.

1. **Identifique a mensagem.** O journal de `portfolio-erasure-export.service` mostra `erasure evidence: erasure-unexplained message=<id>`, até 20 por ciclo. A lista completa, com o login `portfolio_backup`, só de leitura e sem dado pessoal:

   ```sql
   begin transaction read only;
   select m.organization_id, m.id, m.erased_at
     from app.contact_message m
    where m.erased_at is not null
      and not exists (select 1 from app.erasure_registry r
                       where r.organization_id = m.organization_id and r.message_id = m.id)
      and not exists (select 1 from app.operation o
                       where o.organization_id = m.organization_id and o.resource_id = m.id
                         and o.action = 'contact-message.erase')
      and not exists (select 1 from app.domain_event e
                       where e.organization_id = m.organization_id and e.subject_id = m.id
                         and e.operation_id is not null
                         and e.type in ('contact.message-erased', 'contact.message-erasure-requested'))
    order by m.erased_at;
   rollback;
   ```

2. **Confirme com o proprietário que a eliminação era devida.** O pedido não tem volta: depois do lote, nenhuma restauração devolve a mensagem. Várias de uma vez, com o mesmo `erased_at`, sugerem um `UPDATE` por engano; nesse caso, não faça os pedidos e guarde os backups anteriores. Se o alerta citar um ID que a consulta não traz, ele vem de um evento sem operação: descubra a origem antes.
3. **O owner envia o pedido confirmado**, com uma `Idempotency-Key` nova por mensagem: `POST /v1/admin/contact-messages/{id}/erasure`, corpo `{"confirm": true}`. A resposta é `202` com `status: "pending"`, mesmo já concluído; `GET /v1/admin/operations/{operationId}` mostra `succeeded`.
4. **Confira o lote seguinte**, em até 15 minutos: a consulta não traz mais a mensagem, e `portfolio-erasure-export.service` termina com `erasure export completed`. Só então a janela fechou.

Não insira operação, evento ou registro à mão.

#### Uma operação que nomeia duas mensagens

A mensagem é `erasure operation <id> names two messages, in <fonte> and in <fonte>`. O produto grava sempre a mesma mensagem no registro, na operação e nos eventos de um pedido, então isso indica dano ou edição manual. A recusa vale também quando o registro ainda tem o pedido aberto e a operação já foi negada ou falhou: só o estado dela fica fora da união, nunca a mensagem. **Não há reparo suportado pelo produto:** nenhum comando corrige a operação, e um novo pedido de eliminação tem outro ID e não desfaz a contradição.

**O que para**, sem publicar lote nem backup novo, até a contradição sair do banco:

| Job | Efeito | Aviso |
| --- | --- | --- |
| `erasure-export` (a cada 15 minutos) | Nenhum lote novo: as eliminações seguintes ficam sem cobertura fora do banco | E-mail `erasure-coverage-delay`, "the last erasure-export attempt failed" |
| `external-backup` (serviço `backup`, diário) | Nenhum conjunto novo. Só termina bem se o do dia já existia. Repete a cada 15 minutos | E-mail `backup-failed`, "the last backup attempt failed" |
| `local-backup` e `pre-migration-backup`, executados pelo operador | Nenhum conjunto novo. Sem o `pre-migration-backup`, a migração não pode rodar | Nenhum e-mail: a mensagem sai no terminal de quem executou |

Os e-mails são os genéricos de falha e não citam a operação. O texto com o ID e as duas fontes está no journal, que só root e os grupos `adm` e `systemd-journal` leem por inteiro:

```sh
journalctl -u portfolio-erasure-export.service -u portfolio-backup.service | grep 'names two messages'
```

**Localizar as duas fontes.** A mensagem cita só o primeiro par encontrado; pode haver outros.

| Fonte citada | Onde está |
| --- | --- |
| `the erasure registry` | `app.erasure_registry` |
| `the operations` | `app.operation` |
| `the events` | `app.domain_event`. As duas fontes podem ser eventos |
| `erasures/<key>` ou `hold/<key>` | Só na restauração: o lote com essa chave |
| `the final export`, `the erasure batches` ou `the restored database` | Só na restauração: a exportação final, a união dos lotes ou as tabelas acima no banco restaurado |

No banco, consulte com o login `portfolio_backup`, que só lê. O resultado não tem dado pessoal:

```sql
begin transaction read only;
select 'registry' as source, organization_id, message_id, state, occurred_at
  from app.erasure_registry where operation_id = '<id>'
union all
select 'operation', organization_id, resource_id, status, coalesce(completed_at, created_at)
  from app.operation where id = '<id>' and action = 'contact-message.erase'
union all
select 'event', organization_id, subject_id, type, occurred_at
  from app.domain_event where operation_id = '<id>'
   and type in ('contact.message-erased', 'contact.message-erasure-requested')
order by 1, 5;
select organization_id, id, erased_at from app.contact_message
 where id in ('<message_id 1>', '<message_id 2>');
rollback;
```

Para um lote não há comando que mostre as entradas: guarde a chave citada.

**O que fazer:**

1. Não edite nem apague linha do registro, operação, evento ou mensagem. Isso calaria o erro, mas a fonte apagada pode ser a única prova de que uma das mensagens foi eliminada, e um backup anterior a traria de volta.
2. Não rode migração, não restaure um backup nem descarte o banco ou uma origem isolada. Enquanto os jobs estiverem parados, só este banco tem as eliminações posteriores ao último lote.
3. Não tente retirar um lote íntegro da união: `--set-aside` recusa. A única exceção é a chave que tem outra versão também íntegra, com assinatura que confere e outro conteúdo, em que o proprietário escolhe qual fica (veja [Lote danificado que o R2 já não tem](#lote-danificado-que-o-r2-já-não-tem)), e não é este caso.
4. Guarde a linha do journal, o resultado da consulta e, na restauração, as chaves dos lotes.
5. Avise o proprietário logo. Os backups anteriores ao dano podem mostrar qual mensagem o pedido tinha, e têm prazo. Por padrão, `daily/` expira em 8 dias no R2, e backups manuais e lotes locais saem do host em 7. A cópia para `hold/` é dele, com o token administrativo.
6. O reparo precisa de uma correção revisada no produto, com teste, que não perca nenhuma eliminação comprovada. Até lá, os jobs continuam parados de propósito.

### Roteiro de restauração e descarte da origem (P3x)

**Não use este roteiro em produção.** Ele ainda está em implementação. Faltam a guarda das [imagens locais](#imagens-locais-em-toda-a-restauração), a de [partida e recarga](#qual-release-volta-ao-ar) e a prova da entrega. Sem elas, uma imagem ausente ou trocada pode deixar o produto fora do ar depois da parada, inclusive quando já não há volta à origem. Nenhuma conferência manual substitui o que falta. Os passos abaixo descrevem o fluxo para revisão e para os testes.

Siga na ordem. Cada bloco é um subshell que carrega `~/portfolio-restore.sh` e para na primeira falha, com `bloco interrompido`, também quando colado em um shell interativo. Dá para parar e continuar de qualquer passo. Nenhum passo altera o banco ativo: os que mudam dados pedem um código que só aparece depois de mostrar o alvo.

**Invariantes**

1. Nenhuma eliminação já feita volta. Entra na união tudo o que sabe de uma: todo lote válido e, no próprio backup, o registro, as operações, os eventos e as mensagens já sem conteúdo. Entre fontes que se contradizem, `done` sempre vence, com alerta `erasure-conflict`; data, sequência e origem nunca decidem. Uma operação que aponta duas mensagens é recusada. O `verify` compara o banco, pedido a pedido, com o que o `load` leu e o `merge` prometeu, e não com o registro do próprio banco.
2. O banco ativo nunca é alvo, mesmo com caminhos ou URLs trocados. `load` só aceita banco vazio; `merge` e `verify`, só o banco que o `load` gravou; o descarte compara o identificador do cluster conectado com o dos dois diretórios.
3. Nada é declarado descartado sem prova: identidade registrada, remoção iniciada depois da conferência e ausência gravada em disco no mesmo diretório.
4. Toda dúvida recusa antes de mudar algo, sai com código diferente de zero e diz o que fazer. "Não existe" só vale com a ausência provada: uma consulta ao Docker, ao systemd ou ao disco que falha é dúvida, mesmo que ela tenha respondido antes de falhar.
5. Segredo e dado pessoal entram só por arquivo `0600`, nunca por argumento, log ou erro. O Compose e o Docker repetem a linha de um arquivo que não entendem, e o Compose repete parte de um valor com `$`: o roteiro confere os arquivos antes e só diz onde está o erro. Nos da configuração do stack, quem confere é a [guarda da partida](#imagens-antes-de-iniciar-ou-recarregar-p4r), e a recusa começa com `release images:`.
6. Duas restaurações nunca partilham nem sobrescrevem nada. Tudo deriva de `ID`, que é reservado no passo 1 e não se repete. Volume, rede e contêiner levam um rótulo com o segredo da reserva, e nada sem esse rótulo é reutilizado ou removido.
7. O selo só sai da origem desta restauração, e só antes da troca, que é gravada antes de o banco novo receber a primeira conexão do stack. A origem de uma restauração já liberada nunca é reaberta, nem com `portfolio.env` apontando para ela.
8. O host tem uma só restauração vigente, a última que o tomou, na primeira linha de `CURRENT`. Só ela mexe no stack, libera e faz backup. Quem reserva o `ID` toma o host no passo 1, antes de parar as escritas: dali em diante o script da anterior recusa `release` e os dois backups, e só ainda serve para descartar a própria origem. Uma restauração em andamento não perde o host para outra. Se a origem dela sumir, a [declaração da perda](#a-origem-sumiu-no-meio) a destrava.

9. A release é escolhida uma vez, na reserva, antes do primeiro job. A imagem de cada job e o hash das migrações vêm só dela, nunca do script, do ambiente ou de um arquivo do operador. Trocar a escolha exige outra restauração.

**O que é ativo em cada fase.** O volume ativo é sempre o de `PORTFOLIO_POSTGRES_VOLUME` em `portfolio.env`, com o padrão e as regras de [`postgres-volume.sh`](#volume-ativo-do-postgresql). As funções conferem a linha da fase antes de agir:

| Fase | Volume ativo | `OLD` | `NEW` | Volume que se pode remover |
| --- | --- | --- | --- | --- |
| Passo 1, reserva | Igual a `OLD` | Existe e não está fechado por outra restauração | Não existe, nem como contêiner ou rede | Nenhum |
| Passos 2 a 7 | Igual a `OLD` | O mesmo volume da reserva, fechado a partir do passo 2 | Não existe, ou é desta restauração | `NEW` |
| Passo 8, com `portfolio.env` já mudado e sem `release` | Igual a `NEW` | Fechado | Desta restauração, sem o contêiner avulso | Nenhum. Para desistir, desfaça em `portfolio.env` tudo o que o passo 8 mudou: volta à fase anterior |
| Depois de `release` gravar a troca, mesmo que o stack não fique saudável | Qualquer um, menos `OLD`: `NEW`, ou o de uma restauração posterior | Fechado por esta restauração | Em uso, ou origem de outra | `OLD`, só depois do descarte provado |
| Restauração seguinte | O `NEW` da anterior, que passa a ser o `OLD` dela | | | As mesmas regras, com outro `ID` |
| Perda total (`LOST=yes`), passos 1 a 8 | Não existe no host, nem outro banco do Portfolio, a não ser a origem de uma restauração já liberada, à espera do descarte | Não existe | Como acima | `NEW`, até a liberação |

**Comandos** (imagem de operações, `node dist/cli/<nome>.js`)

| Comando | Efeito |
| --- | --- |
| `fetch-backup --list` e `--set <conjunto>` | Baixa e confere um conjunto do R2, inclusive de `hold/`, ou confere o que já está em `WORK` (`local/<id>`), e traz os pacotes `config/` necessários e todos os lotes do host, de `erasures/` e `hold/`. Só precisa do token de leitura. Repita para completar, reparar ou trazer o lote final |
| `fetch-backup --set local/<id> --offline` | Faz a conferência de um backup deste host sem perguntar nada ao R2 (veja [Baixar](#3-baixar)). Não autoriza o `load` nem dispensa a exportação final |
| `fetch-backup --set-aside <erasures\|hold\|local>/<key>` | Tira da união um lote danificado que nada repara, ou uma versão íntegra se outra, também íntegra e diferente, ficar. Não dá cobertura e pede as credenciais do R2 (veja [Lote danificado que o R2 já não tem](#lote-danificado-que-o-r2-já-não-tem)) |
| `restore-backup config` | Grava a configuração vigente decifrada em um arquivo `0600` novo |
| `restore-backup load` | Restaura em banco novo, vazio e provisionado |
| `restore-backup merge` | Aplica as eliminações e remove sessões, tokens e concessões, em uma só transação |
| `restore-backup verify` | Confere o banco antes do tráfego |
| `restore-backup recompose` e `erasure-recompose` | Refazem a exportação final que regrediu: o primeiro une os lotes e grava o pedido; o segundo, no job que tem a chave de assinatura, assina e publica |
| `isolated-origin register`, `status`, `discard`, `recover` | Registro, prazo, descarte e identidade da origem |

`load`, `merge`, `recompose`, `erasure-recompose`, `--set-aside`, `register`, `discard` e `recover` exigem `--dry-run` (mostra o plano e o código, sem mudar nada) ou `--confirm <código>`. O código resume tudo o que determina o efeito, inclusive a chave do proprietário e o texto mostrado, e, no `--set-aside`, o estado de todas as outras versões da mesma chave, nas três fontes. Ele é recalculado sob a trava, sobre os mesmos bytes que serão usados; qualquer mudança exige outra simulação. O que cada comando lê, o que entra no código e o motivo do que fica fora estão em [`command-inputs.ts`](../packages/operations/src/testing/command-inputs.ts), conferidos por teste. A trava, a auditoria e o estado ficam em `$WORK/state`: um segundo processo sai com erro sem tocar em nada. O estado é autenticado com a chave `age`, e outra chave ou um arquivo alterado são recusados.

#### 1. Preparar

Quem executa precisa de acesso ao Docker, do token R2 **somente leitura**, da chave privada `age`, do inventário de configuração e das chaves públicas de assinatura, todos do proprietário. `WORK` guarda arquivos cifrados, o estado e a auditoria, sem dado pessoal. `KEYS` guarda segredos em claro. **Pré-requisito:** ele precisa ser `ramfs`, ou `tmpfs` montado com `noswap`. O `tmpfs` comum, como `/run`, pode ir para o swap em disco. Todo job confere isso e recusa. Montar exige root. Use `bash`.

Antes de gravar o script, preencha as três primeiras linhas. `ID` nunca se repete entre restaurações. `OLD` é o volume ativo do host, que `grep PORTFOLIO_POSTGRES_VOLUME /etc/portfolio/portfolio.env` mostra (sem a linha, `portfolio_postgres-data`): depois de uma restauração, ele já não é o padrão. `LOST=yes` só vale quando o banco original não existe mais neste host; se o volume existe, mesmo com o banco ilegível, deixe `no`.

Se `~/portfolio-restore.sh` já existe, é de outra restauração, e o bloco recusa sobrescrevê-lo. Ela pode ter uma origem à espera do descarte: guarde-o como `~/portfolio-restore-<ID>.sh` e troque os dois de lugar quando voltar a ela. Rode um bloco por vez, de um só script: nada coordena dois blocos simultâneos.

**Escolha a release de destino antes de tudo.** É a versão que vai migrar o banco e voltar ao ar; numa volta de release, é a anterior. Fora da VPS, confira o manifesto final dela com o descritor e o intermediário:

```console
node scripts/release-manifest.mts verify --manifest <final> --descriptor <descritor> --intermediate <intermediário>
```

O comando recusa um manifesto que não esteja, byte a byte, na forma que a entrega grava, e imprime o SHA-256 dele. O proprietário o confirma por um canal que não seja o do arquivo, e é ele que entra em `RELEASE_SHA256`. Copie para o host, em `~/release-manifest.json`, os mesmos bytes que foram conferidos. O passo 1 copia o arquivo, confere a cópia e só usa a cópia: veja [Qual release volta ao ar](#qual-release-volta-ao-ar). **Sem manifesto final, a restauração em produção não começa.** Ele ainda não é gerado pela entrega. Ter o manifesto também não basta: faltam as guardas citadas no [início do roteiro](#roteiro-de-restauração-e-descarte-da-origem-p3x).

```sh
(
set -euC # um script que já existe, de outra restauração, nunca é sobrescrito
umask 077
cat > ~/portfolio-restore.sh <<'VARS'
umask 077
trap '[ $? = 0 ] || echo "bloco interrompido: nada do que vem depois foi feito" >&2' EXIT
MODE=                             # go só quando ainda não há reserva, e load_choice deixa claim fazê-la
FIXED=                            # o que a reserva fixou, só depois de load_choice a conferir inteira
ENDPOINT=                         # onde o Docker atende, perguntado uma vez por load_choice
opening=                          # o volume que release ou back_to_origin está abrindo, e mais ninguém
PROJECT=                          # o projeto do Compose que read_project conferiu; tem segredos
PROJECT_VOLUME=                   # o volume do banco nesse projeto
ID=2026-12-25                     # um por restauração, nunca repetido: a-z, 0-9 e -
OLD=portfolio_postgres-data       # volume da origem: o volume ativo do host
LOST=no                           # yes só em perda total, em host sem nenhum banco do Portfolio
CTX=default                       # contexto do Docker; no rootless, rootless
JOB_USER=10005:10005              # no rootless, 0:0 (é o próprio operador)
WORK=/var/lib/portfolio/restoration/$ID
MARK=$WORK.id                     # reserva do ID e prova de posse; não a apague com WORK
DONE=$WORK.released               # instante da troca, gravado antes de o banco novo ir ao ar
LOSS=$WORK.loss                   # se a origem sumiu no meio: o que o proprietário declarou
VERIFIED=$WORK.verified           # em qual instância do banco novo o último verify terminou
CURRENT=${WORK%/*}/.current       # quem tomou este host: a restauração vigente na primeira linha
KEYS=/run/portfolio-restore-$ID
NEW=portfolio-restored-$ID        # contêiner, volume e rede do banco novo
RELEASE=~/release-manifest.json   # manifesto final da release de destino; só a reserva o lê
CHOSEN=$WORK.manifest             # a cópia dele que vale: a reserva é conferida contra ela a cada bloco
RELEASE_SHA256='<sha256 do manifesto final>' # o que o proprietário confirmou por outro canal
PG_IMAGE='postgres:18-alpine@sha256:8b91ad9fee480dd9c050dd82285299bd6922db2a7cf19afb00fdb936ec561ce5'
R2_NET=portfolio-net-egress-r2    # sem o stack do portfolio no host, bridge
STACK=portfolio                   # projeto do Compose que usa a origem
UNIT=/etc/systemd/system/portfolio.service
HOST_BATCHES=/var/lib/portfolio/erasures # os lotes que os backups locais deixam neste host
ORIGIN_ROOT=/var/lib/portfolio/origins # o alerta de vencimento só lê este diretório
ORIGIN_ID=origin-$ID
ORIGIN=$ORIGIN_ROOT/$ORIGIN_ID    # o alerta lê origins/<id>/origin.json
SEAL=$ORIGIN_ROOT/.seal-$OLD      # permissão original do volume e quem o fechou
MEMORY=1g                         # memória de cada job
TMP_SIZE=256m                     # parte dela que pode guardar o dump em claro
refuse() { echo "$*" >&2; return 1; }
# [[ ]] e case seguem o nocasematch do shell do operador; [ ] compara letra por letra. Por isso, o que
# identifica algo é comparado com [ ], e um nome também precisa ser igual a ele mesmo em minúsculas.
name_ok() { [[ $1 =~ ^(portfolio_postgres-data|portfolio-[a-z0-9-]{1,54})$ ]] && [ "$1" = "${1,,}" ]; } # como postgres-volume.sh
[[ $ID =~ ^[a-z0-9][a-z0-9-]{0,44}$ ]] && [ "$ID" = "${ID,,}" ] || { refuse "confira ID: só a-z, 0-9 e -, até 45"; return; }
docker_known() {
  [ -n "$ENDPOINT" ] || refuse "este bloco não escolheu um Docker"
}
dk() { docker_known && docker --host "$ENDPOINT" "$@"; } # o endereço já conferido: trocar o contexto no meio não muda nada
exists() { # 0: existe; 1: não existe; 2: não deu para saber, o que [ -e ] não distingue
  local said
  ! said=$(LC_ALL=C stat -c %F "$1" 2>&1) || return 0
  [[ $said != *': No such file or directory' ]] || return 1
  refuse "não deu para conferir $1: $said"
  return 2
}
absent() { # verdade só com a ausência provada
  local state=0
  exists "$1" || state=$?
  [ "$state" = 1 ]
}

# --- de quem é cada recurso
active_volume() { # o volume que portfolio.service sobe, com o padrão e as regras de postgres-volume.sh
  local file=/etc/portfolio/portfolio.env name=
  if ! absent "$file"; then
    name=$(grep PORTFOLIO_POSTGRES_VOLUME "$file") || [ $? = 1 ] || refuse "não deu para ler $file" || return 1
    name=$(grep -v '^[#;]' <<<"$name") || [ $? = 1 ] || return 1
  fi
  case $name in
    '' | PORTFOLIO_POSTGRES_VOLUME=) name=portfolio_postgres-data ;;
    PORTFOLIO_POSTGRES_VOLUME=*) name=${name#*=} ;;
  esac
  name_ok "$name" ||
    refuse "portfolio.env: deixe PORTFOLIO_POSTGRES_VOLUME em uma linha só, sem aspas nem espaços" || return 1
  echo "$name"
}
origin_identity() { # a data de criação de OLD, em segundos: outra data prova outro volume; a mesma, não
  [ "$LOST" = no ] || { echo lost; return; }
  dk volume inspect --format '{{.CreatedAt}}' "$OLD" ||
    refuse "não há volume $OLD, ou o Docker não respondeu: confira OLD; LOST=yes é só para perda total"
}
origin_is_active() { # antes da troca: a origem é o volume ativo; em perda total, não há banco algum
  local active
  active=$(active_volume) || return 1
  [ "$active" != "$NEW" ] ||
    refuse "portfolio.env já aponta para $NEW: desfaça antes o que o passo 8 mudou nele" || return 1
  if [ "$LOST" = no ]; then
    [ "$active" = "$OLD" ] || refuse "o volume ativo é $active, e OLD é $OLD"
    return
  fi
  origin_gone >/dev/null
}
origin_gone() { # LOST=yes ainda é verdade: a origem não está neste host. Mostra o disco dela
  local names name disk at now
  local IFS=$' \t\n' # as listas abaixo não seguem o IFS do operador
  names=$(dk volume ls --quiet) || return 1
  for name in $names; do
    ! name_ok "$name" || [ "$name" = "$NEW" ] || retired "$name" ||
      refuse "LOST=yes, mas o volume $name existe neste host" || return 1
  done
  ! absent "$MARK" || return 0
  at=$(sed -n 3p "$MARK") || return 1
  [ "$at" != - ] || return 0 # perda total desde a reserva: não houve origem para procurar
  read -r _ disk at <<<"$at" # load_choice já conferiu o Docker
  [ -n "$at" ] || refuse "$MARK não diz onde a origem ficava" || return 1
  now=$(dk ps -aq --filter "volume=$OLD") || return 1
  [ -z "$now" ] || refuse "um contêiner ainda usa a origem" || return 1
  absent "$at" || refuse "$at ainda existe: os arquivos da origem não se perderam" || return 1
  now=$(disk_of "${at%/volumes/"$OLD"/*}") || return 1
  if [ "$disk" = - ]; then
    echo "disco: desconhecido desde a reserva; confira se todos estão montados"
  elif [ "$disk" = "$now" ]; then
    echo "disco: $disk, o mesmo da reserva"
  else
    absent "/dev/disk/by-uuid/$disk" ||
      refuse "o disco da origem, $disk, está neste host e fora do lugar: monte-o" || return 1
    echo "disco: $disk, o da reserva, não está mais neste host"
  fi
}
retired() { # a origem de uma restauração já liberada, à espera do descarte: não é o banco em uso
  local secret id
  secret=$(cut -d ' ' -f 2 "$ORIGIN_ROOT/.seal-$1" 2>/dev/null) || return 1
  id=$(grep -xE "[a-z0-9-]+ $secret" "$CURRENT") && [ -e "${CURRENT%/*}/${id%% *}.released" ]
}
disk_of() { # o disco de um caminho, ou - se ele não diz quem é
  local disk
  disk=$(findmnt -n -o UUID -T "$1") || refuse "não deu para saber em que disco está $1" || return 1
  echo "${disk:--}"
}
origin_place() { # Docker, disco e caminho da origem, para provar depois que ela não existe mais
  local disk at
  [ "$LOST" = no ] || { echo -; return; }
  at=$(dk volume inspect --format '{{.Mountpoint}}' "$OLD") || return 1
  [ -n "$at" ] || refuse "o Docker não disse onde guarda $OLD" || return 1
  disk=$(disk_of "$at") && echo "$ENDPOINT $disk $at"
}
read_release() { # read_release <arquivo>: o que fixar da release, só da forma exata que a entrega grava
  local sum text service digest='"sha256:[0-9a-f]{64}"' images= layout
  # Sem o ponto, $(...) tiraria as linhas vazias do fim, que também contam no hash.
  sum=$(sha256sum "$1") && text=$(cat "$1" && echo .) || refuse "não deu para ler $1" || return 1
  [ "sha256:${sum%% *}" = "$RELEASE_SHA256" ] ||
    refuse "$1 não é o manifesto que o proprietário confirmou" || return 1
  for service in web api worker rum-gateway operations; do
    images+=$'    "'$service$'": [{]\n      "repository": "([^" ]+)",\n      "digest": "(sha256:[0-9a-f]{64})",\n'
    images+=$'      "sbom": '$digest$',\n      "provenance": '$digest$'\n    },?\n'
  done
  layout=$'^[{]\n  "schemaVersion": 1,\n  "kind": "final",\n  "sealed": true,\n  "descriptorSha256": '$digest
  layout+=$',\n  "intermediateSha256": '$digest$',\n  "version": "[^"]+",\n  "commit": "[^"]+",\n  "publicOrigin": "[^"]+"'
  layout+=$',\n  "deploymentEnvironment": "production",\n  "createdAt": "[^"]+",\n  "migrationsHash": "([0-9a-f]{32})"'
  layout+=$',\n  "ciRunRef": "[^"]+",\n  "images": [{]\n'$images$'  },\n  "evidence": [[]\n(.+)\n  []]\n[}]\n[.]$'
  # Uma chave de fora no fim da lista repetiria outra, já lida.
  ( # um subshell, para não mudar o nocasematch de quem carregou o script
    shopt -u nocasematch
    [[ $text =~ $layout && ${BASH_REMATCH[12]} != *$'\n  "'* ]] || exit 1
    printf '%s\n' "manifest $RELEASE_SHA256" "daemon $ENDPOINT" "migrations ${BASH_REMATCH[1]}" \
    "web ${BASH_REMATCH[2]}@${BASH_REMATCH[3]}" "api ${BASH_REMATCH[4]}@${BASH_REMATCH[5]}" \
    "worker ${BASH_REMATCH[6]}@${BASH_REMATCH[7]}" "rum-gateway ${BASH_REMATCH[8]}@${BASH_REMATCH[9]}" \
    "operations ${BASH_REMATCH[10]}@${BASH_REMATCH[11]}"
  ) || refuse "$1 não é um manifesto final de produção, como a entrega o grava"
}
load_choice() { # load_choice [abandon|keys]: o que o bloco precisa provar, antes de tudo
  local lines fixed
  case ${1:-} in
    keys) return ;; # só close_keys: não depende do Docker, da reserva nem da release
    '' | abandon) ;;
    *) refuse "carregue o script sem nada, com abandon ou com keys" || return 1 ;;
  esac
  { [ "$LOST" = yes ] || [ "$LOST" = no ]; } && [ "$OLD" != "$NEW" ] && name_ok "$OLD" ||
    refuse "confira ID, OLD e LOST: OLD é o volume ativo, e ID nunca foi usado" || return 1
  ENDPOINT=$(docker --context "$CTX" context inspect --format '{{.Endpoints.docker.Host}}' "$CTX") &&
    [[ $ENDPOINT =~ ^[a-z]+://[^[:space:]]+$ ]] || refuse "o Docker não disse onde atende: confira CTX" || return 1
  if [ "${1:-}" = abandon ]; then same_docker; return; fi # as funções de abandono conferem o resto
  ! absent "$MARK" || { MODE=go; return; } # claim ainda vai reservar; as outras funções recusam sem ela
  lines=$(tail -n +4 "$MARK") || refuse "não deu para ler $MARK" || return 1
  # Um roteiro anterior não deixava nem as linhas nem o manifesto: faltar só um dos dois é dano.
  [ -n "$lines" ] || ! absent "$CHOSEN" ||
    refuse "a reserva de $ID não fixou uma versão: antes da troca, abandone-a; depois, leve ao proprietário" || return 1
  same_docker || return 1
  fixed=$(read_release "$CHOSEN") && [ "$lines" = "$fixed" ] ||
    refuse "a reserva de $ID está danificada, ou é de outra versão, e não $RELEASE_SHA256: nada foi feito" || return 1
  FIXED=$fixed
}
same_docker() { # o Docker é o da reserva: ela diz o mesmo endereço, ou ele tem algo desta reserva
  local place noted
  place=$(sed -n 3p "$MARK") && noted=$(sed -n '4,${/^[[:space:]]*daemon/p}' "$MARK") ||
    refuse "não deu para ler $MARK" || return 1
  # A linha da release é exata e única, ou não existe: dano nela não vira falta nem outro valor.
  [ -z "$noted" ] || [ "$noted" = "daemon $ENDPOINT" ] ||
    refuse "$CTX é outro Docker, e não o da reserva, ${noted#daemon }: confira CTX" || return 1
  if [ "$place" != - ]; then
    [[ $place =~ ^[^\ ]+\ [^\ ]+\ /[^\ ] ]] || refuse "$MARK não diz onde a origem ficava" || return 1
    [ "${place%% *}" = "$ENDPOINT" ] || refuse "$CTX é outro Docker, e não o da reserva, ${place%% *}: confira CTX"
    return
  fi
  # Perda total desde a reserva: não houve lugar da origem para guardar o Docker.
  [ -n "$noted" ] || owned || refuse "nada prova em que Docker a restauração $ID ficou: leve ao proprietário"
}
owned() { # neste Docker há algo com o rótulo secreto desta reserva
  local kind
  for kind in container network volume; do ! mine "$kind" || return 0; done
  return 1
}
chosen() { # chosen <manifest|migrations|serviço>: da reserva que load_choice conferiu
  [ -n "$FIXED" ] || refuse "não há reserva de $ID, ou este bloco não conferiu a versão dela" || return 1
  [[ $'\n'$FIXED$'\n' =~ $'\n'"$1 "([^$'\n']+) ]] && echo "${BASH_REMATCH[1]}"
}
claim() { # reserva o ID e a release, sem mudar mais nada; repetir continua a mesma restauração
  local identity kind path any secret at
  absent "$MARK" || { chosen manifest >/dev/null && unreleased && take_host; return; }
  [ "$MODE" = go ] || refuse "este bloco não foi carregado para reservar o ID" || return 1
  origin_is_active && identity=$(origin_identity) || return 1
  absent "$SEAL" || refuse "$OLD foi fechado por outra restauração: conclua ou abandone aquela" || return 1
  host_free || return 1
  for path in "$WORK" "$DONE" "$LOSS" "$VERIFIED" "$KEYS" "$ORIGIN"; do
    absent "$path" || refuse "$path já existe: use outro ID" || return 1
  done
  for kind in container network volume; do
    any=$(found "$kind") || return 1
    [ -z "$any" ] || refuse "$kind $NEW já existe: use outro ID" || return 1
  done
  read_release "$RELEASE" >/dev/null || return 1
  at=$(origin_place) || return 1
  secret=$(cat /proc/sys/kernel/random/uuid) && install -d -m 0700 "${MARK%/*}" "$ORIGIN_ROOT" || return 1
  # Daqui em diante vale a cópia: é dela, e não do arquivo do operador, que a reserva sai.
  cp "$RELEASE" "$CHOSEN.new" && FIXED=$(read_release "$CHOSEN.new") && sync "$CHOSEN.new" || return 1
  mv "$CHOSEN.new" "$CHOSEN" && sync "${CHOSEN%/*}" || return 1
  write_mark "$secret" "$OLD $LOST $identity" "$at" "$FIXED" && take_host
}
write_mark() { # de uma vez, e já em disco
  printf '%s\n' "$@" > "$MARK.new" && sync "$MARK.new" && mv "$MARK.new" "$MARK" && sync "${MARK%/*}"
}
token() { # nunca vazio: duas leituras que falham não podem parecer iguais
  local value
  value=$(head -n 1 "$MARK") && [ -n "$value" ] || refuse "não deu para ler $MARK" || return 1
  echo "$value"
}
claimed() { # OLD e LOST são os da reserva, e a data de OLD também; uma leitura que falha não vale
  local identity reserved
  identity=$(origin_identity) || return 1
  reserved=$(sed -n 2p "$MARK") || refuse "não deu para ler $MARK" || return 1
  [ "$reserved" = "$OLD $LOST $identity" ] ||
    refuse "$OLD não é a origem que a restauração $ID reservou"
}
reserved_here() { # OLD e LOST são os da reserva; não pergunta nada sobre a origem
  local reserved
  reserved=$(sed -n 2p "$MARK") || refuse "não deu para ler $MARK" || return 1
  [ "${reserved% *}" = "$OLD $LOST" ] ||
    refuse "$OLD não é a origem que a restauração $ID reservou"
}
signature() { # a linha desta restauração em CURRENT, só com o Docker dela conferido
  local secret
  docker_known && secret=$(token) && echo "$ID $secret"
}
current() { # a linha da restauração vigente; vazia só quando nenhuma tomou o host
  local first state=0
  exists "$CURRENT" || state=$?
  [ "$state" != 1 ] || return 0
  [ "$state" = 0 ] && first=$(head -n 1 "$CURRENT") && [[ $first =~ ^[a-z0-9-]+\ [0-9a-f-]{36}$ ]] ||
    refuse "não deu para ler $CURRENT" || return 1
  echo "$first"
}
is_current() { # nenhuma outra restauração tomou o host depois desta
  local first own
  first=$(current) && own=$(signature) || return 1
  [ "$first" != "$own" ] || return 0
  first=${first%% *}
  refuse "a restauração vigente deste host é ${first:-nenhuma}, e não $ID: nada foi feito"
}
host_free() { # nenhuma restauração tomou o host, ou a que tomou já foi liberada
  local first state=0
  first=$(current) || return 1
  [ -n "$first" ] || return 0
  first=${first%% *}
  exists "${CURRENT%/*}/$first.released" || state=$?
  [ "$state" != 1 ] || refuse "a restauração $first está em andamento: conclua ou abandone aquela" || return 1
  [ "$state" = 0 ]
}
take_host() { # as restaurações anteriores não mudam mais o stack nem fazem backup; pode repetir
  local first own
  first=$(current) && own=$(signature) || return 1
  if [ "$first" != "$own" ]; then
    host_free && { echo "$own" && { [ -z "$first" ] || cat "$CURRENT"; }; } > "$CURRENT.new" || return 1
    sync "$CURRENT.new" && mv "$CURRENT.new" "$CURRENT" || return 1
  fi
  # Também ao repetir: a execução que pôs a linha à vista pode ter parado antes daqui.
  sync "${CURRENT%/*}" || refuse "não deu para confirmar em disco que a restauração vigente é $ID"
}
leave_host() { # a restauração anterior, se houver, volta a ser a vigente; pode repetir
  local first own
  first=$(current) && own=$(signature) || return 1
  [ "$first" = "$own" ] || return 0
  tail -n +2 "$CURRENT" > "$CURRENT.new" && sync "$CURRENT.new" || return 1
  if [ -s "$CURRENT.new" ]; then mv "$CURRENT.new" "$CURRENT"; else rm "$CURRENT.new" "$CURRENT"; fi &&
    sync "${CURRENT%/*}"
}
unreleased() { # a origem ainda é o banco ativo, e é a que esta restauração reservou
  absent "$DONE" || refuse "a restauração $ID já foi liberada: para outra, use outro ID" || return 1
  origin_is_active && claimed
}
before_switch() { # passos 2 a 8, até a troca, só na restauração vigente e com a versão conferida
  chosen manifest >/dev/null && unreleased && is_current
}
loss_plan() { # o que prova que a origem não existe mais; qualquer dúvida recusa
  local reserved host at disk
  [ "$LOST" = yes ] || refuse "para declarar a perda, ponha antes LOST=yes no script" || return 1
  absent "$DONE" || refuse "a restauração $ID já foi liberada: não há perda a declarar" || return 1
  is_current && reserved=$(sed -n 2p "$MARK") && at=$(sed -n 3p "$MARK") || return 1
  [ "${reserved% *}" = "$OLD no" ] && [ -n "${reserved##* }" ] ||
    refuse "a restauração $ID não reservou $OLD como origem" || return 1
  origin_is_active && disk=$(origin_gone) || return 1
  IFS=$' \t\n' read -r host _ at <<<"$at" # o que se mostra e se grava é o que origin_gone conferiu
  printf '%s\n' "origem reservada: $OLD, criada em ${reserved#"$OLD no "}" \
    "Docker: $host, o mesmo da reserva" "$disk" \
    "não existem: o volume $OLD, os arquivos dele em $at, nem contêiner que o use"
}
declare_loss() { # declare_loss [código apelido]: a reserva passa a ser de perda total; pode repetir
  local plan code secret at reserved kept
  secret=$(token) && reserved=$(sed -n 2p "$MARK") && at=$(sed -n 3p "$MARK") || return 1
  kept=$(tail -n +4 "$MARK") || return 1 # a versão, mesmo danificada, fica como está
  if [ "$reserved" = "$OLD yes lost" ]; then
    is_current || return 1
    # A execução que mudou a reserva pode ter parado antes de ela chegar ao disco.
    sync "${MARK%/*}" || refuse "não deu para confirmar em disco a perda de $OLD" || return 1
    echo "a perda de $OLD já foi declarada: siga como perda total"
    return
  fi
  plan=$(loss_plan) && code=$(sha256sum <<<"$secret"$'\n'"$plan") || return 1
  code=${code:0:12}
  if [ "$#" = 0 ]; then
    echo "$plan"
    echo "nada mudou; para declarar a perda: declare_loss $code e o apelido do proprietário"
    return
  fi
  [ "$1" = "$code" ] || refuse "o que foi mostrado mudou, ou o código é outro: simule de novo" || return 1
  [[ ${2:-} =~ ^[A-Za-z0-9._-]{1,64}$ ]] || refuse "falta o apelido do proprietário, sem nome nem e-mail" || return 1
  # A declaração fica em disco antes de valer.
  { date -u +%FT%TZ && printf '%s\n' "proprietário: $2, código: $code" "$plan"; } >> "$LOSS" || return 1
  sync "$LOSS" && sync "${LOSS%/*}" && write_mark "$secret" "$OLD yes lost" "$at" ${kept:+"$kept"} &&
    echo "perda de $OLD declarada: siga como perda total"
}
after_switch() { # passos 9 e 10: OLD é a origem desta restauração, e não é o banco ativo
  chosen manifest >/dev/null || return 1
  [ "$LOST" = no ] || refuse "em perda total não há origem para registrar" || return 1
  [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1
  claimed && sealed_here && ACTIVE_VOLUME=$(active_volume) || return 1
  [ "$ACTIVE_VOLUME" != "$OLD" ] || refuse "$OLD é o volume ativo" || return 1
  ACTIVE=$(service postgres --filter "volume=$ACTIVE_VOLUME") || return 1
  [ -n "$ACTIVE" ] || refuse "não há contêiner do banco ativo sobre $ACTIVE_VOLUME"
}
found() { # found <container|network|volume> [filtros]: o que tem o nome $NEW
  local kind=$1
  shift
  [ "$kind" != container ] || set -- --all "$@"
  dk "$kind" ls --quiet --filter "name=^$NEW\$" "$@"
}
mine() { # 0: é desta restauração; 1: não existe; 2: é de outra, ou o Docker não respondeu
  local any own secret
  secret=$(token) && any=$(found "$1") || return 2
  own=$(found "$1" --filter "label=portfolio.restoration=$secret") || return 2
  [ -n "$any" ] || return 1
  [ "$any" = "$own" ] || { refuse "$1 $NEW não é desta restauração"; return 2; }
}
none_foreign() { # tudo o que tem o nome $NEW é desta restauração
  local kind
  for kind in container network volume; do mine "$kind" || [ $? = 1 ] || return 1; done
}
remove_volume() { # o único comando que remove um volume
  local active
  active=$(active_volume) || return 1
  [ "$1" != "$active" ] || refuse "$1 é o volume ativo" || return 1
  if [ "$1" = "$OLD" ]; then
    after_switch && origin_empty && discard_proved || return 1
  elif [ "$1" = "$NEW" ]; then
    unreleased && mine volume || return 1
  else
    refuse "$1 não é desta restauração" || return 1
  fi
  dk volume rm "$1"
}
remove_new() { # remove_new <container|network|volume>
  local state=0
  mine "$1" || state=$?
  case $state-$1 in
    0-container) dk stop "$NEW" && dk rm "$NEW" ;;
    0-network) dk network rm "$NEW" ;;
    0-volume) remove_volume "$NEW" ;;
    1-*) echo "$1 $NEW não existe" ;;
    *) return 1 ;;
  esac
}

# --- o stack e a origem
service() { # service <nome> [filtros]: contêineres de um serviço do Compose, inclusive parados
  local name=$1
  shift
  dk ps -aq --filter "label=com.docker.compose.project=$STACK" \
    --filter "label=com.docker.compose.service=$name" "$@"
}
stop_services() {
  local name ids id
  local IFS=$' \t\n'
  chosen manifest >/dev/null || return 1
  for name in "$@"; do
    ids=$(service "$name") || return 1
    for id in $ids; do dk stop "$id" && dk rm "$id" || return 1; done
  done
}
read_project() { # pede à guarda o projeto conferido, uma vez por bloco; a resposta só vale inteira
  local - answer
  set +ax # um rastreio ou uma exportação do shell do operador levaria os segredos
  export -n answer PROJECT PROJECT_VOLUME
  [ -z "$PROJECT" ] || return 0
  docker_known || return 1
  local options=(--project-name "$STACK" --project-directory /opt/portfolio
    --env-file /etc/portfolio/portfolio.env
    -f /opt/portfolio/infra/compose/compose.production.yml)
  absent /etc/portfolio/signoz.env || options+=(--env-file /etc/portfolio/signoz.env)
  answer=$({ /bin/sh /opt/portfolio/infra/compose/release-images.sh project docker --host "$ENDPOINT" \
    compose "${options[@]}" -- erasure-export backup local-backup 9>&1 >/dev/null; } && printf .) || return 1
  answer=${answer%.}
  [[ $answer != $'\n'* && $answer == *$'\n'*[![:space:]]* ]] ||
    refuse "a guarda não entregou o volume e o projeto" || return 1
  PROJECT_VOLUME=${answer%%$'\n'*} PROJECT=${answer#*$'\n'}
}
run_job() { # run_job <serviço>: sobre o projeto conferido, que vai pela entrada; outro comando o imprimiria
  local -
  set +ax
  [ "$#" = 1 ] && { [ "${1:-}" = erasure-export ] || [ "${1:-}" = backup ] || [ "${1:-}" = local-backup ]; } || refuse "só a exportação final e os dois backups rodam por aqui" || return 1
  read_project || return 1
  printf '%s' "$PROJECT" | dk compose --project-name "$STACK" --project-directory /opt/portfolio \
    --env-file /dev/null -f - --profile jobs run -T --rm --no-deps "$1"
}
env_ok() { # o Docker também repete a linha que não entende
  local bad state=0
  bad=$(LC_ALL=C.UTF-8 grep -anvxE '([A-Za-z_][A-Za-z0-9_]*=.*|#.*|)' "$1") || state=$?
  [ "$state" -le 1 ] || refuse "não deu para ler $1" || return 1
  [ "$state" = 1 ] || refuse "$1, linha ${bad%%:*}: use NOME=valor, em uma linha só, em UTF-8"
}
database_on_origin() { # o banco no ar, se houver, usa OLD, e não outro volume
  local all own
  all=$(service postgres) && own=$(service postgres --filter "volume=$OLD") || return 1
  [ "$all" = "$own" ] || refuse "o contêiner do banco não usa $OLD: portfolio.env mudou sem recarregar?"
}
start_confirmed() { # qualquer resposta que não seja zero recusa: marcador, trava, diretório ou guarda ausente
  /usr/bin/python3 -I -B /opt/portfolio/infra/compose/start-guard.py status ||
    refuse "a última partida do stack não tem confirmação: veja Partida sem confirmação no guia antes de repetir"
}
close_stack() { # nenhuma unidade sobe o stack, no boot ou por dependência; pode repetir
  local state
  before_switch && start_confirmed && database_on_origin && state=$(systemctl show -p LoadState --value portfolio.service) || return 1
  [ "$state" != masked ] || return 0
  # O systemd não mascara uma unidade instalada em /etc: ela sai do lugar primeiro.
  if [ ! -L "$UNIT" ] && ! absent "$UNIT"; then
    absent "$UNIT.closed" || refuse "há $UNIT e $UNIT.closed: guarde só a unidade certa" || return 1
    mv "$UNIT" "$UNIT.closed" || return 1
  fi
  [ "$state" = not-found ] && absent "$UNIT.closed" || systemctl mask portfolio.service
}
healthy() { # healthy <serviço> [filtros]: o contêiner do Compose que está no ar e saudável
  local name=$1
  shift
  dk ps -q --filter "label=com.docker.compose.project=$STACK" \
    --filter "label=com.docker.compose.service=$name" --filter health=healthy "$@"
}
stack_uses() { # o banco do projeto conferido está neste volume, que a guarda comparou com portfolio.env
  read_project || return 1
  [ "$PROJECT_VOLUME" = "$1" ] || refuse "o Compose não usa o volume $1: confira portfolio.env"
}
open_stack() { # open_stack <volume>: desfaz close_stack e sobe o stack; pode repetir. Só dentro das duas funções
  local name up
  [ -n "$opening" ] && [ "$opening" = "$1" ] ||
    refuse "o stack só abre por release, sobre o banco novo, ou por back_to_origin, sobre a origem" || return 1
  # O mv também tira a máscara, que ocupa o mesmo caminho, e serve se a queda foi antes dela.
  absent "$UNIT.closed" || mv -f "$UNIT.closed" "$UNIT" || return 1
  [ -f "$UNIT" ] || refuse "portfolio.service não está instalado" || return 1
  systemctl unmask portfolio.service || return 1
  systemctl daemon-reload || return 1
  systemctl enable portfolio.service || return 1 # a máscara a tirou do boot
  systemctl reload-or-restart portfolio.service || return 1
  up=$(healthy postgres --filter "volume=$1") && [ -n "$up" ] ||
    refuse "o PostgreSQL não está saudável sobre $1" || return 1
  for name in api-a api-b worker web-a web-b rum-a rum-b; do
    up=$(healthy "$name") && [ -n "$up" ] || refuse "$name não está saudável" || return 1
  done
}
origin_mode() { # origin_mode [modo]: mostra ou muda a permissão da raiz do volume da origem
  dk run --rm --user 0:0 --network none --entrypoint sh -v "$OLD:/origin" "$PG_IMAGE" \
    -c '[ -z "$1" ] || chmod "$1" /origin; stat -c %a /origin' sh "${1:-}"
}
sealed_here() {
  local secret by
  secret=$(token) || return 1
  by=$(cut -d ' ' -f 2 "$SEAL") && [ "$by" = "$secret" ] ||
    refuse "não há prova de que esta restauração fechou $OLD"
}
seal_origin() { # o PostgreSQL não consegue mais ler o volume, suba quem subir; os dados não mudam
  local mode secret now
  before_switch || return 1
  [ "$LOST" = no ] || return 0
  secret=$(token) && mode=$(origin_mode) || return 1
  [ "$mode" != 0 ] || { sealed_here; return; }
  # A permissão precisa estar em disco antes de sair do volume.
  echo "$mode $secret" > "$SEAL" && sync "$SEAL" "$ORIGIN_ROOT" || return 1
  now=$(origin_mode 0) || refuse "não deu para confirmar a permissão de $OLD" || return 1
  [ "$now" = 0 ] || refuse "a permissão de $OLD não mudou"
}
unseal_origin() { # só a origem desta restauração, e só antes da troca; pode repetir
  local mode now
  unreleased && is_current && mode=$(origin_mode) || return 1
  if [ "$mode" = 0 ]; then
    sealed_here && mode=$(cut -d ' ' -f 1 "$SEAL") || return 1
    now=$(origin_mode "$mode") || refuse "não deu para confirmar a permissão de $OLD" || return 1
    [ "$now" = "$mode" ] || refuse "a permissão de $OLD não voltou" || return 1
  fi
  rm -f "$SEAL"
}
close_origin() {
  before_switch && database_on_origin && stop_services postgres && seal_origin && origin_closed
}
origin_closed() { # confere o resultado, não a lista de unidades
  local users state
  before_switch || return 1
  # Sem a unidade, o systemd responde not-found e sai com zero: outro código é falha da consulta.
  state=$(systemctl show -p LoadState --value portfolio.service) ||
    refuse "não deu para conferir portfolio.service" || return 1
  case $state in
    masked) ;;
    not-found)
      absent "$UNIT.closed" ||
        refuse "portfolio.service está fora do lugar sem máscara; repita close_stack" || return 1 ;;
    *) refuse "portfolio.service ainda pode subir a origem" || return 1 ;;
  esac
  [ "$LOST" = no ] || return 0
  users=$(dk ps -aq --filter "volume=$OLD") || return 1
  [ -z "$users" ] || refuse "um contêiner ainda usa a origem" || return 1
  dk run --rm --user postgres --network none --entrypoint sh \
    -v "$OLD:/var/lib/postgresql:ro" "$PG_IMAGE" \
    -c '[ -d /var/lib/postgresql ] && [ ! -r /var/lib/postgresql ] && [ ! -x /var/lib/postgresql ]' ||
    refuse "o PostgreSQL ainda consegue ler a origem"
}
can_unseal() { # a origem está aberta, ou foi esta restauração que a fechou
  local mode
  mode=$(origin_mode) || return 1
  [ "$mode" != 0 ] || sealed_here
}
back_to_origin() { # confere tudo antes de apagar o banco novo e de devolver a leitura
  local opening=$OLD
  [ "$LOST" = no ] || refuse "em perda total não há origem para onde voltar" || return 1
  unreleased && start_confirmed && stack_uses "$OLD" && take_host && can_unseal || return 1
  # Com a origem de novo em uso, o banco novo não teria as eliminações seguintes: ele sai antes.
  # O host é devolvido antes da subida: uma origem que não sobe não impede outra restauração.
  drop_restored && unseal_origin && leave_host && open_stack "$OLD"
}

# --- os jobs e o banco novo
keys_in_ram() {
  local mounted
  mounted=$(findmnt -n -o FSTYPE,OPTIONS -T "$KEYS") ||
    refuse "não deu para conferir a montagem de $KEYS" || return 1
  case $mounted in
    ramfs* | tmpfs*noswap*) ;;
    *) refuse "KEYS pode ir para o disco: monte ramfs ou tmpfs com noswap" ;;
  esac
}
mount_of_keys() { # mostra a montagem que contém KEYS
  stat -c %m "$KEYS" || refuse "não deu para conferir a montagem de $KEYS"
}
open_keys() {
  local at
  chosen manifest >/dev/null && at=$(mount_of_keys) || return 1
  [ "$at" = "$KEYS" ] || mount -t ramfs -o mode=0700 portfolio-keys "$KEYS" || return 1
  keys_in_ram
}
close_keys() { # só desmonta memória; um diretório que sobra com arquivos nunca foi ramfs: não some em silêncio
  local at kind
  [ ! -L "$KEYS" ] || refuse "$KEYS é um link: nada foi desmontado" || return 1
  ! absent "$KEYS" || return 0
  at=$(mount_of_keys) || return 1
  if [ "$at" = "$KEYS" ]; then
    kind=$(findmnt -n -o FSTYPE -T "$KEYS") || refuse "não deu para conferir a montagem de $KEYS" || return 1
    [[ $kind =~ ^(ramfs|tmpfs)$ ]] || refuse "$KEYS não é memória, e sim $kind: nada foi desmontado" || return 1
    umount "$KEYS" || return 1
  fi
  rmdir "$KEYS"
}
only_here() { # o hash das migrações vem só da reserva: de outra fonte, um dos dois venceria calado
  local other
  other=$(grep '^PORTFOLIO_EXPECTED_MIGRATIONS_HASH=' "$1") || [ $? = 1 ] || refuse "não deu para ler $1" || return 1
  [ -z "$other" ] || refuse "tire PORTFOLIO_EXPECTED_MIGRATIONS_HASH de $1: ela vem da reserva"
}
job() { # job <rede> <serviço> "<ambientes>" "<montagens>" <comando...>: a imagem é a da reserva
  local net=$1 vars=$3 mounts=$4 name image hash state=0
  image=$(chosen "$2") && hash=$(chosen migrations) || return 1
  shift 4
  keys_in_ram && unverify || return 1
  set -- "$image" "$@"
  for name in $vars; do
    env_ok "$KEYS/$name.env" && only_here "$KEYS/$name.env" || return 1
    set -- --env-file "$KEYS/$name.env" "$@"
    [ "$name" != restore ] || set -- --env "PORTFOLIO_EXPECTED_MIGRATIONS_HASH=$hash" "$@"
  done
  for name in $mounts; do
    case $name in
      work) set -- --mount "type=bind,src=$WORK,dst=/restore" "$@" ;;
      state | recompose) set -- --mount "type=bind,src=$WORK/$name,dst=/restore/$name" "$@" ;;
      host) # sem o diretório, este host nunca fez backup local
        exists "$HOST_BATCHES" || state=$?
        [ "$state" != 2 ] || return 1
        [ "$state" = 1 ] || set -- --mount "type=bind,src=$HOST_BATCHES,dst=/host-erasures,readonly" "$@" ;;
      backup | config | erasures | hold | local | rejected)
        set -- --mount "type=bind,src=$WORK/$name,dst=/restore/$name,readonly" "$@" ;;
      clear) set -- --mount "type=bind,src=$KEYS/clear,dst=/clear" "$@" ;;
      *) set -- --mount "type=bind,src=$KEYS/$name,dst=/keys/$name,readonly" "$@" ;;
    esac
  done
  dk run --rm --init --read-only --tmpfs "/tmp:rw,noexec,nosuid,nodev,size=$TMP_SIZE" \
    --cap-drop ALL --security-opt no-new-privileges:true \
    --memory "$MEMORY" --memory-swap "$MEMORY" --user "$JOB_USER" --network "$net" "$@"
}
database_job() { # um job que grava no banco novo, com a origem fechada
  origin_closed && mine container || refuse "não há banco novo desta restauração" || return 1
  job "$NEW" "$@"
}
stage() { # restore-backup sobre o banco novo; só estado, trava e auditoria são graváveis
  database_job operations "restore target" \
    "state backup config erasures hold local rejected identity.txt inventory.json authorization.json" \
    dist/cli/restore-backup.js "$@"
}
new_instance() { # a reserva, a data de $NEW, em segundos, e a release: não é um identificador único
  local secret created fixed
  secret=$(token) && fixed=$(chosen manifest) && created=$(dk volume inspect --format '{{.CreatedAt}}' "$NEW") || return 1
  [ -n "$created" ] || refuse "o Docker não disse quando criou $NEW" || return 1
  echo "$secret $created $fixed"
}
unverify() { # antes de cada job e de criar ou apagar o banco: o verify anterior deixa de valer, já em disco
  rm -f "$VERIFIED" "$VERIFIED.new" && sync "${VERIFIED%/*}"
}
verify_restored() { # o único que deixa a prova que free_restored e release exigem; pode repetir
  local instance after
  chosen manifest >/dev/null && unverify && instance=$(new_instance) || return 1
  # Ele só sai com zero depois de gravar a própria auditoria.
  stage verify || return 1
  after=$(new_instance) || return 1
  [ "$after" = "$instance" ] || refuse "$NEW mudou durante o verify" || return 1
  echo "$instance" > "$VERIFIED.new" && sync "$VERIFIED.new" && mv "$VERIFIED.new" "$VERIFIED" && sync "${VERIFIED%/*}"
}
verified() { # nenhum bloco mexeu no banco novo depois do verify; uma leitura que falha não prova nada
  local instance proof
  instance=$(new_instance) || return 1
  proof=$(cat "$VERIFIED") && [ "$proof" = "$instance" ] ||
    refuse "nada prova o verify deste $NEW: repita o passo 8" || return 1
  # Quem a publicou pode ter parado entre o mv e o disco: à vista ainda não é gravada.
  sync "${VERIFIED%/*}" || refuse "não deu para confirmar em disco a prova do verify"
}
recompose() { # restore-backup recompose; o banco novo só dá o relógio
  database_job operations "restore target" \
    "state recompose backup erasures hold local identity.txt authorization.json" \
    dist/cli/restore-backup.js recompose "$@"
}
place_backup() { # place_backup <diretório>: copia um backup deste host para WORK; pode repetir
  local new=$WORK/.backup.new
  before_switch || return 1
  if ! absent "$WORK/backup"; then
    cmp -s "$1/backup-manifest.json" "$WORK/backup/backup-manifest.json" ||
      refuse "$WORK/backup já tem outro conjunto: apague-o só se ainda não fez o load"
    return
  fi
  rm -rf "$new" && cp -r "$1" "$new" && chmod 0700 "$new" && chmod 0600 "$new"/* || return 1
  own "$new" "$new"/* && mv "$new" "$WORK/backup"
}
start_restored() { # único ponto que cria o PostgreSQL avulso, com a trava do volume
  local secret
  chosen manifest >/dev/null && secret=$(token) && env_ok "$KEYS/pg.env" || return 1
  dk run -d --name "$NEW" --network "$NEW" --network-alias restored-db --env-file "$KEYS/pg.env" \
    --label "portfolio.restoration=$secret" \
    --restart unless-stopped --security-opt no-new-privileges:true \
    --mount "type=bind,src=/opt/portfolio/infra/compose/postgres-lock.sh,dst=/usr/local/libexec/portfolio/postgres-lock.sh,readonly" \
    --entrypoint /bin/sh -v "$NEW:/var/lib/postgresql" "$PG_IMAGE" \
    /usr/local/libexec/portfolio/postgres-lock.sh postgres
}
create_missing() { # create_missing <tipo> <comando...>: só cria o que comprovadamente não existe
  local state=0
  mine "$1" || state=$?
  shift
  [ "$state" = 1 ] || return "$state"
  "$@"
}
create_restored() { # cria o que falta; o que já existe precisa ser desta restauração
  local label count
  origin_closed && none_foreign && unverify && label=portfolio.restoration=$(token) || return 1
  create_missing network dk network create --internal --label "$label" "$NEW" || return 1
  # O Docker aceita criar um volume que já existe: a posse é conferida de novo depois.
  create_missing volume dk volume create --label "$label" "$NEW" && mine volume || return 1
  create_missing container start_restored && dk start "$NEW" || return 1
  for ((count = 0; count < 60; count++)); do
    ! dk exec "$NEW" pg_isready -q -h 127.0.0.1 -U postgres -d portfolio || return 0
    sleep 1
  done
  dk logs --tail 20 "$NEW"
  refuse "o banco novo não ficou pronto em um minuto"
}
drop_restored() { # apaga o banco novo; a origem e o banco ativo ficam
  local kind
  unreleased && none_foreign && unverify || return 1
  for kind in container volume network; do remove_new "$kind" || return 1; done
}
new_volume_free() {
  local users
  users=$(dk ps -aq --filter "volume=$NEW") || return 1
  [ -z "$users" ] || refuse "um contêiner ainda usa $NEW"
}
free_restored() { # tira o avulso do volume novo, que fica
  before_switch && none_foreign || return 1
  mine volume || refuse "não há volume $NEW desta restauração" || return 1
  verified && remove_new container && remove_new network && new_volume_free
}
release() { # grava o instante da troca e sobe o stack sobre o banco novo; pode repetir
  local state=0 opening=$NEW
  chosen manifest >/dev/null && is_current && reserved_here && start_confirmed || return 1
  exists "$DONE" || state=$?
  [ "$state" != 2 ] || return 1
  mine volume || refuse "não há volume $NEW desta restauração" || return 1
  stack_uses "$NEW" || return 1
  # Antes da troca, a origem é a da reserva ou comprovadamente não existe. Depois dela só o banco novo
  # importa: a origem pode ter sumido ou voltado, e nada a sobe.
  if [ "$state" = 1 ]; then
    claimed && { [ "$LOST" = no ] || origin_gone >/dev/null; } && new_volume_free && verified || return 1
    # A troca fica em disco antes: no ar, a API já pode eliminar uma mensagem que a origem ainda tem.
    date -u +%FT%TZ > "$DONE.new" && sync "$DONE.new" && mv "$DONE.new" "$DONE" || return 1
  fi
  # Também ao retomar: a execução que publicou DONE pode ter parado antes daqui.
  sync "${DONE%/*}" || refuse "não deu para confirmar em disco a troca: o stack não subiu agora" || return 1
  open_stack "$NEW" && cat "$DONE"
}
backup_restored() { # backup_restored <serviço>: só do banco que esta restauração pôs no ar
  local up
  chosen manifest >/dev/null && is_current || return 1
  [ -e "$DONE" ] || refuse "a restauração $ID ainda não foi liberada" || return 1
  stack_uses "$NEW" || return 1
  up=$(healthy postgres --filter "volume=$NEW") && [ -n "$up" ] ||
    refuse "o PostgreSQL não está saudável sobre $NEW" || return 1
  run_job "$1"
}

# --- a origem depois da troca
origin() { # origin <verbo> [opções]; só discard grava no volume da origem
  local verb=$1 access=ro image
  shift
  after_switch && image=$(chosen operations) || return 1
  # O Docker criaria um volume vazio no lugar de um nome errado ou já removido.
  dk volume inspect "$OLD" "$ACTIVE_VOLUME" >/dev/null && env_ok "$ORIGIN/origin.env" || return 1
  [ "$verb" != discard ] || access=rw
  set -- "$image" dist/cli/isolated-origin.js "$verb" "$@" --origin-id "$ORIGIN_ID"
  if [ "$verb" != status ]; then
    set -- --pid host --cap-add SYS_PTRACE \
      -v "$OLD:/origin:$access" -v "$ACTIVE_VOLUME:/active:ro" "$@"
  fi
  dk run --rm --init --read-only --tmpfs /tmp:rw,noexec,nosuid,nodev,size=16m \
    --user 0:0 --cap-drop ALL --cap-add DAC_OVERRIDE --security-opt no-new-privileges:true \
    --network "container:$ACTIVE" --env-file "$ORIGIN/origin.env" -v "$ORIGIN:/state" "$@"
}
in_origin() { # in_origin <ro|rw> <programa> [argumentos]: só no volume que esta restauração fechou
  local access=$1 program=$2 image
  shift 2
  after_switch && image=$(chosen operations) || return 1
  dk run --rm --user 0:0 --network none --entrypoint "$program" -v "$OLD:/origin:$access" "$image" "$@"
}
origin_empty() { # só o diretório 18, vazio, e o arquivo da trava podem ter sobrado
  local left
  left=$(in_origin ro find /origin -mindepth 1 -not '(' -path /origin/18 -type d ')' \
    -not '(' -path /origin/.portfolio-database.lock -type f ')') || return 1
  [ -z "$left" ] || refuse "sobrou na origem: $left"
}
discard_proved() { # o registro e a auditoria dizem que esta origem foi descartada; vazia não basta
  local said
  said=$(origin status --discarded) || { echo "$said"; return 1; }
  echo "$said"
  grep -qxF "discard proved: $ORIGIN_ID" <<<"$said" || refuse "nada prova o descarte de $ORIGIN_ID"
}
own() { [ "$JOB_USER" = 0:0 ] || chown "$JOB_USER" "$@"; }

load_choice "$@" || { ENDPOINT=; return 1; } # um Docker recusado não serve a nenhuma função
VARS
)
```

Este bloco confere `OLD`, reserva o `ID`, toma o host, monta `KEYS` e cria os diretórios. Se ele recusar, não siga para os próximos passos: corrija a causa e repita-o. A reserva e a tomada do host não se duplicam. Repita-o também depois de um reinício do host:

```sh
(
set -eu
. ~/portfolio-restore.sh
claim
install -d -m 0700 "$WORK" "$KEYS"
open_keys
install -d -m 0700 "$KEYS/clear" "$WORK"/{state,recompose,config,erasures,hold,local,rejected}
own "$WORK" "$WORK"/{state,recompose,config,erasures,hold,local,rejected} "$KEYS" "$KEYS/clear"
)
```

Cada job recebe só os arquivos e as variáveis que lê, somente leitura quando não grava neles. Não junte os arquivos de ambiente nem monte `KEYS` ou `WORK` inteiros.

Copie para `KEYS` a chave privada (`identity.txt`, como o `age-keygen` a gera) e o inventário (`inventory.json`), e crie `r2.env` e `restore.env`:

```json
{
  "activeVersion": 5,
  "minimumVersion": 5,
  "pendingPublication": false,
  "packages": {
    "4": { "sha256": "<64 hexadecimais>", "size": "<bytes>" },
    "5": { "sha256": "<64 hexadecimais>", "size": "<bytes>" }
  }
}
```

```dotenv
PORTFOLIO_R2_ENDPOINT=https://<conta>.r2.cloudflarestorage.com
PORTFOLIO_R2_BUCKET=<bucket de backups>
PORTFOLIO_R2_ACCESS_KEY_ID=<token somente leitura>
PORTFOLIO_R2_SECRET_ACCESS_KEY=<segredo do token>
```

```dotenv
PORTFOLIO_SIGNING_PUBLIC_KEYS={"<keyRef>":"<pública Ed25519>"}
PORTFOLIO_RESTORATION_DIRECTORY=/restore
PORTFOLIO_TEMP_DIRECTORY=/tmp/restore
PORTFOLIO_CONFIG_INVENTORY_FILE=/keys/inventory.json
PORTFOLIO_HOST_ERASURE_DIRECTORY=/host-erasures
PORTFOLIO_AGE_IDENTITY_FILE=/keys/identity.txt
PORTFOLIO_RESTORATION_AUTHORIZATION_FILE=/keys/authorization.json
PORTFOLIO_RESTORED_CONFIG_FILE=/clear/config.json
```

O inventário precisa listar a versão gravada no backup e a vigente. Se houve rotação ainda não publicada, publique-a antes: com `pendingPublication: true` a restauração recusa.

```sh
(
set -eu
. ~/portfolio-restore.sh
chmod 0600 "$KEYS"/*.*
own "$KEYS"/*.*
)
```

##### Qual release volta ao ar

A reserva tem duas partes, uma ao lado da outra. `CHOSEN` é a cópia do manifesto. `MARK` guarda, depois das três primeiras linhas, o SHA-256 dele, o Docker, o hash das migrações e as cinco imagens por digest. Para ver: `(. ~/portfolio-restore.sh; tail -n +4 "$MARK")`.

- **O que já está garantido.** Todo job da restauração usa a imagem da reserva, e `load`, `merge` e `verify` recebem dela o hash das migrações. Trocar depois `~/release-manifest.json` não muda nada; trocar `RELEASE_SHA256` faz todos os blocos recusarem. Isso importa porque duas releases podem ter o mesmo hash de migrações e ficar igualmente saudáveis. A prova do `verify` também leva a release.
- **Conferida antes de prosseguir.** Ao carregar o script, `load_choice` refaz as linhas a partir da cópia, cujo hash precisa ser o confirmado, e exige que todas sejam iguais às de `MARK`. Uma linha trocada, cortada ou a falta de uma das partes para o bloco antes de qualquer efeito. Isso é **reserva danificada**: não edite nenhuma das duas partes e guarde as duas como estão. Antes de `DONE`, [abandone](#abandonar-a-restauração); depois, leve ao proprietário.
- **Cada bloco prova só o que precisa.** O modo vai na linha que carrega o script. Copie os blocos como estão: as funções que prosseguem recusam nos outros dois modos antes do primeiro efeito, mesmo num bloco montado à mão, e a prova do `verify` fica como estava. Carregar o script de novo no mesmo shell apaga o que a carga anterior provou, também quando a nova falha. O stack só abre dentro de `release`, sobre o banco novo, ou de `back_to_origin`, sobre a origem: `open_stack` chamada sozinha recusa antes de mexer na unidade.

| Linha do bloco | O que confere ao carregar | Para quê |
| --- | --- | --- |
| `. ~/portfolio-restore.sh` | A reserva inteira, a release confirmada e o Docker | Prosseguir |
| `. ~/portfolio-restore.sh abandon` | Só o Docker. As funções exigem ainda a origem da reserva, o rótulo de `NEW` e a falta de `DONE` | Abandonar, ou declarar a perda da origem |
| `. ~/portfolio-restore.sh keys` | Só o `ID` | Tirar os segredos da memória |

- **Um só Docker.** O bloco pergunta uma vez onde `CTX` atende e usa esse endereço em todos os comandos. Ele precisa ser, letra por letra e com qualquer opção do Bash, o que a reserva guardou, junto da release e junto do lugar da origem. Uma linha repetida, cortada ou com outro texto recusa, e nunca conta como linha que falta; se o contexto mudar no meio, nada muda. O endereço não identifica o servidor: outro Docker no mesmo endereço só é percebido pelo volume de `OLD` e pelo rótulo de `NEW`.
- **O que não vem da reserva.** A exportação final do passo 2 e os backups depois da liberação rodam pelo Compose, com as imagens de `portfolio.env`. No passo 2, são de propósito as da origem, que ainda é o banco em uso. O bloco lê a configuração uma vez, pela guarda, e o job recebe esse mesmo projeto pela entrada: mudar um arquivo depois disso não muda o job. `run_job` só aceita `erasure-export`, `backup` ou `local-backup`, um por vez e sem outro argumento: qualquer outro comando do Compose, como `config`, mostraria o projeto com os segredos, e recusa antes da leitura. Antes de rodar, cada bloco confere o volume do banco **desse projeto**: `OLD` na exportação, `NEW` nos backups. Se `portfolio.env` passou a apontar para outro volume depois das conferências anteriores, o bloco recusa e o job não roda.
- **O que ainda falta.** `release` **não confere** se o stack que sobe usa as imagens da reserva, e `portfolio.service` também não: ele só [confere as imagens](#imagens-antes-de-iniciar-ou-recarregar-p4r) que `portfolio.env` nomeia. Comparar à mão as linhas da reserva com `/etc/portfolio/portfolio.env`, no passo 8, pode mostrar um engano, mas não substitui a guarda nem libera o uso em produção. São dois marcos, nesta ordem:

| Marco | O que precisa garantir |
| --- | --- |
| Partida e recarga | Uma guarda comum ao script e à unidade confere, na mesma execução que sobe o stack, o Docker, o volume e a imagem de cada serviço, nos dois slots, contra a reserva vigente. Ela olha o Compose já resolvido, porque a unidade lê também `signoz.env` e o ambiente do processo, e nada pode ser relido entre a conferência e o uso. Vale antes de gravar `DONE`, no boot, no `reload` e ao retomar. Depois de `DONE`, só aceita `NEW` e nunca pergunta por `OLD`. Se a unidade instalada não tiver a guarda, o script recusa. Conferir se as imagens já estão no host é da própria partida e não prova a escolha |
| Entrega | Com todos os serviços saudáveis e nas imagens da reserva, ela recebe a marca de entregue, gravada e confirmada em disco. Até a marca existir, mesmo depois de `DONE`, só a release escolhida pode subir. Com ela, repetir `release` apenas informa que a restauração terminou: não reinicia nada, não afirma que o serviço está saudável agora e não desfaz um deploy posterior |

Na volta à origem, valem as imagens dela, e nunca as da reserva. Se a origem for o banco de uma restauração anterior ainda não entregue, valem as daquela.

##### Imagens locais em toda a restauração

**Requisito aprovado, ainda não implementado.** Hoje, os `dk run` e os três jobs de `run_job` podem baixar uma imagem ausente, e nada confere todas elas antes da parada. O requisito vale para todo job da restauração, também os que o operador chama pelo roteiro, antes e depois da troca:

- **Sem download automático:** cada job só usa uma imagem que já está no host, conferida antes do primeiro efeito dele. Se faltar uma, a etapa para até o operador recuperar o **mesmo digest**.
- **Preparo completo antes da primeira parada,** de ida e de volta, sem mudar `portfolio.env`:

| Para quê | Imagens que precisam estar no host |
| --- | --- |
| Destino | As cinco da reserva |
| Contêineres auxiliares e banco novo | A do PostgreSQL avulso, `PG_IMAGE` |
| Banco do stack de destino | A do PostgreSQL efetivo do Compose de destino. Pode ter outra referência, não está no manifesto e fica fixada ao ciclo, à parte da release |
| Exportação final e volta, quando há origem | As dos oito serviços da origem e a de operações dela, que pode não ser a do destino |

  Cada referência é conferida por si, mesmo que duas coincidam. A lista canônica, com a origem de cada imagem, é o item 5 da [spec 004, 8.5](../specs/004-infraestrutura.md#85-guardas-de-partida-imagens-locais-e-entrega-da-restauração).
- **Perda total com `LOST=yes`:** não há volta a preparar, e o roteiro não pode supor uma.
- **Recusa segura:** imagem ausente, ilegível ou de outro digest para a etapa antes de mudar unidade, contêiner, volume, permissão ou registro. A mensagem diz que o problema é a imagem e não repete texto dos arquivos de ambiente nem do Compose.
- **Volta à origem:** a conferência vem antes de apagar o banco novo.
- **Nova conferência antes de gravar `DONE` e em cada subida,** sobre a configuração que a unidade vai de fato usar. Vale também ao retomar, sem perguntar por `OLD` depois da troca.
- **Depois da troca:** os backups, o registro da origem, a recuperação da identidade e o descarte seguem a mesma regra.

**Bloqueios que restam, por marco** da [spec 004, 8.5](../specs/004-infraestrutura.md#85-guardas-de-partida-imagens-locais-e-entrega-da-restauração):

| Marco | O que bloqueia hoje |
| --- | --- |
| M1c | `erasure-export`, `backup` e `local-backup` ainda podem baixar a imagem. Na exportação, `close_stack` e `stop_services` rodam antes da captura do projeto: uma recusa dela encontra a API e o worker já parados. Faltam, antes de `mask` e `stop`, a captura, a prova das imagens de ida e de volta e o registro da origem; e, em cada uso dos três jobs, nova prova e nenhum download |
| M3 | Os contêineres avulsos do roteiro (permissão e conferência da origem, banco novo, jobs da reserva, registro e descarte) ainda podem baixar a imagem. Cada um precisa da mesma prova antes do primeiro efeito, sem download |

Os timers periódicos, que rodam fora do ciclo da restauração, não fazem parte deste requisito. Este texto não supre a falta: o que libera o uso em produção são as guardas, com os testes delas, e a prova da entrega.

**Quem recusa o quê.** Há um só verificador do contrato, o `release-manifest.mts verify`, que roda fora do host, porque o host não tem Node:

| Onde | O que confere |
| --- | --- |
| Fora do host, `verify` | O contrato inteiro: campos, descritor, intermediário, evidências com os mesmos digests, e a forma exata dos bytes. Uma chave repetida, reordenada ou uma linha a mais no fim é recusada |
| No host, `read_release` | Que os bytes são os confirmados, e que estão na única forma que o `verify` aceita, com `final`, `sealed` e `production`. Não reavalia evidências, descritor nem intermediário: só o hash confirmado garante que passaram pelo `verify` |

**Ensaio antes do selo.** O ensaio pesado da [spec 004](../specs/004-infraestrutura.md) (4.2, 7.2 e 7.3) roda **antes** de existir o manifesto final, porque a evidência dele entra no selo. Este roteiro é só o de produção: não aceita o intermediário, e não há opção para contornar isso. O ensaio terá entrada própria, no harness dele (P3u), com o manifesto intermediário, o descritor e o OCI da CI já conferidos por `release-manifest.mts` e `release-oci.mts`, em ambiente descartável e isolado, com dados e chaves de teste. As duas entradas compartilham o resto: só `read_release` conhece o tipo do manifesto, e tudo depois dele usa as mesmas oito linhas da reserva. O que o ensaio provar não autoriza produção. **Pendente:** essa entrada ainda não existe.

**Reserva feita por um roteiro anterior.** Ela não tem release, e nada a deduz depois. Instale este roteiro sem restauração em andamento. Se houver uma, o que fazer depende da troca:

- **Antes de `DONE`:** [abandone](#abandonar-a-restauração) e comece outra, com outro `ID`. O abandono não depende da release. **Exceção:** se era perda total desde a reserva, um roteiro anterior não guardou em que Docker ela ficou, e só o rótulo de `NEW` o prova. Sem contêiner, rede nem volume com esse rótulo, o bloco recusa: leve ao proprietário.
- **Depois de `DONE`:** nada é retomado sozinho. `NEW` e o instante ficam como estão. Leve ao proprietário uma evidência independente de qual release migrou aquele banco; a decisão é dele.
- **Já no ar, à espera do descarte da origem:** o script que ficou guardado com ela serve só para os passos 9 e 10, registrar e descartar aquela origem com a autorização do proprietário. Não o use para `release`, jobs nem backups.

Só é de um roteiro anterior a reserva sem as linhas **e** sem a cópia do manifesto. Se faltar uma das duas, é dano, e as mesmas regras valem: antes de `DONE`, dá para abandonar; depois, nada é retomado sozinho. Se as duas sumirem juntas, nada distingue os casos.

#### 2. Fechar a origem

**Não disponível para uso em produção.** Este passo tira a API e o worker do ar, e nada ainda confere antes dele se [todas as imagens](#imagens-locais-em-toda-a-restauração) da ida e da volta estão no host.

**Impeça que ela volte.** `portfolio.service` sobe o stack do Compose, inclusive a API, o worker e o PostgreSQL, sobre o volume antigo, no boot ou puxado por outra unidade, mesmo desabilitado. Este bloco o mascara, para a API e o worker, e mostra o instante da parada. O resto do stack continua. A CLI de slots de [`infra/deploy`](../infra/deploy) (`promote`, `rollback`, `retire`, `recover`) inicia contêineres de API, web, gateway RUM e worker fora de `portfolio.service`; ela ainda não está integrada ao Compose nem liberada para uso em produção (P3y), e não deve ser usada durante a restauração: estes passos não a controlam.

```sh
(
set -eu
. ~/portfolio-restore.sh
close_stack
stop_services api-a api-b worker
date -u +%FT%TZ # no host do banco: é o mesmo relógio
)
```

O bloco pergunta antes à guarda se a última partida do stack foi confirmada, e mostra `no pending start`. Sem essa resposta, nada é mascarado nem parado: siga [Partida sem confirmação](#partida-sem-confirmação-b2) e repita o bloco. `release` e a volta à origem perguntam o mesmo antes do primeiro efeito, também ao repetir, e nenhum deles reconcilia por você.

Com a unidade mascarada, os timers do Portfolio falham de propósito até a liberação. Não inicie o stack nem reinstale as unidades enquanto isso.

**Banco original acessível.** A exportação final é obrigatória, sem exceção. Só o PostgreSQL da origem ainda roda, sem ninguém escrevendo. Exporte com o job de sempre, que é quem tem a chave de assinatura, e anote a `key` que ele imprime:

```sh
(
set -eu
. ~/portfolio-restore.sh
before_switch
stack_uses "$OLD"
run_job erasure-export
)
```

Faça também um backup do estado atual, se ele ainda for possível.

**Perda total.** Vale quando o banco original não existe mais ou não pode ser lido. Falha temporária do R2 não é perda total. Anote o instante da perda, se for conhecido, e pule só a exportação. `LOST=yes` é outra coisa: diz que nem o volume existe.

**Incidente de segurança.** Antes de seguir, revogue as autorizações do aplicativo no GitHub e gire as credenciais ([Spec 004, 8.2](../specs/004-infraestrutura.md)). Guarde a evidência, sem tokens.

**Feche a origem.** O contêiner para com `docker stop`, nunca com `docker kill`, e é removido. O volume fica para o passo 9, intacto, mas ilegível para o PostgreSQL: mesmo um `docker compose up` por engano não consegue subi-lo.

```sh
(
set -eu
. ~/portfolio-restore.sh
close_origin
echo "origem protegida"
)
```

Só siga com `origem protegida`. Cada etapa do banco novo confere isso de novo. Para desfazer, veja "Abandonar".

#### 3. Baixar

```sh
(
set -eu
. ~/portfolio-restore.sh
job "$R2_NET" operations r2 "" dist/cli/fetch-backup.js --list
)
```

Escolha o conjunto que será restaurado, e só ele: nenhum outro precisa existir nem é baixado junto.

| Conjunto | De onde vem |
| --- | --- |
| `daily/<AAAA-MM-DD>`, `weekly/<AAAA-Www>` ou `monthly/<AAAA-MM>` | Do R2. Prefira o `daily/` mais recente |
| `hold/<caminho>` | Da cópia que o proprietário guardou no R2, em qualquer diretório de `hold/` que tenha `backup-manifest.json`. Serve quando os outros já expiraram |
| `local/<id>` | De um backup `manual` ou `pre-migration` deste host. Antes, copie-o com o bloco abaixo |

Para os dois primeiros:

```sh
(
set -eu
. ~/portfolio-restore.sh
job "$R2_NET" operations "r2 restore" "work host inventory.json" \
  dist/cli/fetch-backup.js --set <conjunto>
)
```

Para um backup deste host, `/var/lib/portfolio/backups/<id>`:

```sh
(
set -eu
. ~/portfolio-restore.sh
place_backup <diretório do backup>
job "$R2_NET" operations "r2 restore" "work host inventory.json" \
  dist/cli/fetch-backup.js --set local/<id do backup>
)
```

Nos três casos o comando confere a assinatura e os arquivos do conjunto e traz o resto: o pacote de `config/` da versão gravada nele, só para provar a integridade, o vigente, que é o único instalado, e **todos os lotes** de `erasures/`, de `hold/` e deste host.

**Lotes deste host.** Cada backup local deixa um lote em `/var/lib/portfolio/erasures`, e o manual não o envia ao R2: ele pode ser o único a saber de uma eliminação, qualquer que seja o conjunto escolhido. O download copia todos para `$WORK/local`, confere cada um e os mantém mesmo que o host os remova depois do prazo. Em um host novo o diretório não existe, e a saída diz `local=0`. Se o host original ainda pode ser lido, traga o diretório dele para o mesmo caminho antes do download, com o dono e as permissões. Um diretório que existe e não pode ser lido recusa. O lote que ainda está lá sem envelope também bloqueia, mesmo com a cópia íntegra de antes em `$WORK/local`.

`WORK` só aceita um conjunto; para trocar, antes do `load`, apague `$WORK/backup`.

Confira na saída o `id` do backup e a última `coverage`. Com o banco original acessível, a `key` do lote mais recente é a que o passo 2 imprimiu.

Compare `TMP_SIZE` com o tamanho de `$WORK/backup/database.dump.age`: ele precisa ser maior, e `MEMORY` precisa de três vezes o tamanho do dump mais 512 MB. Ajuste os dois em `~/portfolio-restore.sh` se for preciso. O dump em claro só existe nesse `tmpfs`, que não usa swap porque o job não tem swap, e some com o contêiner, mesmo com `SIGKILL`; `load` recusa um diretório em disco.

**Cópia em `hold/`.** O comando lê os dois formatos: o de `daily/`, com os arquivos em `<id>/`, e o de um backup local, com todos juntos. Um lote pode estar em `hold/<key>/` ou em qualquer `hold/<caminho>/<key>/`. Todas as cópias que a listagem mostra são comparadas. Se uma difere, o download recusa por conflito; se uma perdeu o envelope, ela bloqueia e a mensagem diz o lugar (veja [Falhas comuns](#falhas-comuns)). Um `hold/` antigo cobre só até o último lote guardado. Se os posteriores já expiraram, vale a regra do passo 6: exportar do banco original ou, em perda total, `acceptUncovered`.

**Sem o R2.** `--offline` só confere um backup deste host, `local/<id>`, e nada prova que os lotes disponíveis são todos. Ele não autoriza nem adianta o `load`, e **R2 indisponível não é perda total**:

- **Com o banco original acessível**, a exportação final do passo 2 continua obrigatória, com o lote dela em `WORK`. Ela é gravada no R2: se não foi feita e baixada antes, espere o R2 voltar ou [abandone](#abandonar-a-restauração).
- **Em perda total comprovada**, vale a autorização do [passo 6](#6-autorizar-e-carregar) como em qualquer outra: o intervalo sem cobertura só passa com `acceptUncovered` do proprietário, que precisa saber que o R2 não foi consultado.
- `--set-aside` pede as credenciais do R2 mesmo aqui, inclusive para `local/<key>`. Só um lote danificado de `erasures/` ou `hold/` depende de o R2 responder, e espera por ele, assim como uma comparação que ele interrompeu (`comparison of ... did not finish`).

Copie os pacotes `config-v<N>.json.enc` para `$WORK/config` e os outros lotes que tiver, cada um em `<key>/`, para `$WORK/erasures`, com o dono e as permissões dos demais. Depois de `place_backup`, no lugar dos downloads dos passos 3 e 6, use:

```sh
(
set -eu
. ~/portfolio-restore.sh
job none operations restore "work host inventory.json" \
  dist/cli/fetch-backup.js --set local/<id do backup> --offline
)
```

Ele faz as mesmas conferências sobre o que está no host, e a saída avisa que o R2 não foi consultado. Se o R2 voltar antes do `load`, o download normal volta a ser obrigatório.

#### 4. Obter a configuração vigente

```sh
(
set -eu
. ~/portfolio-restore.sh
job none operations restore "state backup config identity.txt inventory.json clear" \
  dist/cli/restore-backup.js config
)
```

`$KEYS/clear/config.json` tem os segredos em claro. Use-o para refazer `/etc/portfolio/*.env` em um host novo e as senhas do próximo passo. Não o copie para fora da memória.

#### 5. Criar o banco novo

**Antes, prove que nada traz a origem de volta:**

```sh
(
set -eu
. ~/portfolio-restore.sh
origin_closed
echo "origem protegida"
)
```

Sempre um contêiner, um volume e uma rede novos, em um cluster próprio: no mesmo servidor da origem, o descarte seria recusado. `create_restored` pode ser repetido depois de uma queda: ele completa o que falta e recusa qualquer recurso com esse nome que não seja desta restauração. Crie `$KEYS/pg.env` e `$KEYS/provision.env`:

```dotenv
POSTGRES_PASSWORD=<senha administrativa nova>
POSTGRES_DB=portfolio
POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=scram-sha-256
```

```dotenv
DATABASE_ADMIN_URL=postgres://postgres:<senha administrativa nova>@restored-db:5432/portfolio
PORTFOLIO_MIGRATION_PASSWORD=<da configuração vigente>
PORTFOLIO_API_PASSWORD=<da configuração vigente>
PORTFOLIO_WORKER_PASSWORD=<da configuração vigente>
PORTFOLIO_BACKUP_PASSWORD=<da configuração vigente>
```

```sh
(
set -eu
. ~/portfolio-restore.sh
create_restored
database_job api provision "" node_modules/@portfolio/db/dist/cli/provision-roles.js
)
```

`start_restored` toma a [trava do volume](#volume-ativo-do-postgresql), a mesma do `postgres` de `portfolio.service`: dois servidores nunca abrem os mesmos arquivos. Se o banco não ficar pronto em um minuto, o bloco para e mostra o log dele.

Crie `$KEYS/target.env` e `$KEYS/migration.env`, com a mesma URL do login de migração:

```dotenv
PORTFOLIO_RESTORE_DATABASE_URL=postgres://portfolio_migration:<senha>@restored-db:5432/portfolio
```

```dotenv
DATABASE_URL=postgres://portfolio_migration:<senha>@restored-db:5432/portfolio
```

Caracteres especiais da senha precisam de codificação percentual na URL.

#### 6. Autorizar e carregar

Crie `$KEYS/authorization.json`. Os instantes são UTC (`date -u +%FT%TZ` neste host dá o relógio do banco novo), nenhum pode estar no futuro, e a restauração inteira, até o `verify`, precisa caber em `window`. `owner` é um apelido, nunca nome ou e-mail, porque fica na auditoria.

```json
{
  "kind": "restoration",
  "owner": "owner",
  "backupId": "<id do passo 3>",
  "confirmedAt": "2026-12-25T12:00:00Z",
  "window": { "from": "2026-12-25T12:00:00Z", "to": "2026-12-25T16:00:00Z" },
  "source": { "kind": "total-loss", "lossAt": "2026-12-25T11:30:00Z" },
  "incident": { "noIncident": true }
}
```

| Situação | Campo |
| --- | --- |
| Banco original acessível | `"source": { "kind": "available", "stoppedAt": "<instante do passo 2>", "finalBatch": "<key do passo 2>" }` |
| Perda em instante desconhecido | omita `lossAt`; a cobertura é medida até a primeira simulação do `load` |
| Perda total com intervalo sem cobertura, que o proprietário aceita | acrescente a `source`: `"acceptUncovered": { "reason": "<motivo>", "confirmedAt": "<instante>" }` |
| Houve incidente | `"incident": { "confirmed": true, "evidence": "<referência da revogação no GitHub, sem token>" }` |

**Baixe de novo, logo antes do `load`, com o mesmo conjunto do passo 3** (`local/<id>` também: o backup de `WORK` é conferido de novo). Um lote que sumiu de `WORK` desde o passo 3 volta, e nada mais acusaria a falta dele (veja "Limites"). Com o R2 acessível, confira duas coisas na saída:

1. **A linha `batches in the storage` é a mesma no `--list` e no download.** Se diferirem, o bucket mudou entre os dois: repita e, se continuarem diferentes, não siga.
2. **O download saiu sem erro, e a conta de cada prefixo fecha:** `<total> in the storage = <n> in the union + <n> only set aside + <n> expired meanwhile`.
   - `only set aside` são chaves completas no R2 que o proprietário retirou por inteiro. Elas continuam lá por causa do lock, nunca entram na união, e a decisão não dá cobertura. A saída cita cada uma, e todas precisam estar na auditoria. Uma chave com uma versão retirada e outra válida conta na união e aparece como `another version of an erasure batch already set aside`.
   - `expired meanwhile` são as que o ciclo de vida removeu durante o download.
   - Qualquer outra diferença é um lote perdido, danificado ou em conflito: o download sai com erro e diz qual. Não siga.

Outras duas linhas dizem o que está em `WORK`, e a união de cada prefixo é a soma delas: `erasure batches` conta os lotes íntegros cuja chave o R2 ainda lista, mesmo em parte; `in the union and no longer in the storage`, os que só `WORK` ainda tem. Nenhuma das duas precisa ser igual à do R2. Sem o R2 (`--offline`), a primeira conta todos, e a segunda não aparece.

```sh
(
set -eu
. ~/portfolio-restore.sh
job "$R2_NET" operations r2 "" dist/cli/fetch-backup.js --list
job "$R2_NET" operations "r2 restore" "work host inventory.json" \
  dist/cli/fetch-backup.js --set <conjunto>
)
```

```sh
(
set -eu
. ~/portfolio-restore.sh
chmod 0600 "$KEYS"/*.*
own "$KEYS"/*.*
stage load --dry-run
)
```

Confira o banco, o backup e a cobertura mostrados. `residual_seconds` é o tempo sem cobertura de eliminações: informe-o ao proprietário. Se responder `final erasure export sequence regressed`, siga "Exportação final que regrediu". Senão, confirme com o código impresso:

```sh
(
set -eu
. ~/portfolio-restore.sh
stage load --confirm <código>
)
```

Cada etapa relê todos os lotes. Com 9.700 lotes de mil pedidos, cada etapa usa no máximo 400 MB e 5 minutos.

#### 7. Migrar, aplicar as eliminações e recriar o owner

```sh
(
set -eu
. ~/portfolio-restore.sh
database_job api migration "" node_modules/@portfolio/db/dist/cli/migrate.js
stage merge --dry-run
)
```

`erase` e `keep` são os pedidos conhecidos que eliminam ou preservam mensagens. Confirme:

```sh
(
set -eu
. ~/portfolio-restore.sh
stage merge --confirm <código>
)
```

Leve ao proprietário cada linha `owner decision`: é um pedido que falhou e não eliminou a mensagem. Depois crie `$KEYS/owner.env` e `$KEYS/owner.json`, com os dados do owner, que nunca entram por argumento:

```dotenv
PORTFOLIO_ORGANIZATION_ID=<o mesmo da API>
PORTFOLIO_OWNER_FILE=/keys/owner.json
```

```json
{
  "email": "<e-mail do owner>",
  "name": "<nome>",
  "organizationName": "<organização>"
}
```

```sh
(
set -eu
. ~/portfolio-restore.sh
chmod 0600 "$KEYS"/*.*
own "$KEYS"/*.*
database_job api "migration owner" owner.json \
  node_modules/@portfolio/db/dist/cli/bootstrap-owner.js
)
```

#### 8. Conferir e liberar

```sh
(
set -eu
. ~/portfolio-restore.sh
verify_restored
)
```

Só libere tráfego depois de `restoration verify completed`. Se tudo confere e a auditoria do próprio `verify` foi gravada, o bloco escreve em `VERIFIED` a reserva e o instante em que o Docker criou o volume, e os dois blocos seguintes recusam sem essa prova. Ela só vale enquanto nada mais rodar: cada job, `create_restored` e `drop_restored` a apagam antes de começar, inclusive outro `verify` e um `merge --dry-run` que recusa. É essa remoção que impede a prova de passar para um banco recriado. Os dois blocos também confirmam que ela chegou ao disco antes de mudar algo, porque a execução que a publicou pode ter parado logo antes disso. A data que o Docker guarda está em segundos e não identifica um volume: dois podem ter o mesmo nome, rótulo e data. Por isso, a garantia vale para um bloco por vez, e só com as funções do script. Não remova, recrie nem troque o volume por fora do roteiro: se a troca mantiver os três, nada a denuncia. Se depois do `verify` você repetir qualquer etapa, repita o `verify` por último. Não crie nem copie `VERIFIED` à mão.

A liberação troca o [volume ativo](#volume-ativo-do-postgresql) de `portfolio.service`. Pare e remova o contêiner avulso, mantendo o volume. A unidade recusa um volume que outro contêiner monta, mesmo parado:

```sh
(
set -eu
. ~/portfolio-restore.sh
free_restored
echo "volume livre"
)
```

Antes de mudar `/etc/portfolio/portfolio.env`, guarde as linhas antigas em um arquivo `0600`, porque uma delas é uma senha: voltar à origem exige desfazer **todas**. Compare as imagens da reserva com as dele. Se forem outras, troque também, pelas do mesmo manifesto, as cinco `PORTFOLIO_*_IMAGE`, `SERVICE_VERSION` e `SERVICE_COMMIT_SHA`. O roteiro ainda não confere isso, e a release errada pode subir saudável.

No mesmo arquivo, mude o volume e a senha, sem aspas nem espaços. O volume é o `NEW` do script, e a senha é a que você criou em `pg.env`:

```dotenv
PORTFOLIO_POSTGRES_VOLUME=portfolio-restored-2026-12-25
PORTFOLIO_POSTGRES_ADMIN_PASSWORD=<senha administrativa nova>
```

**Não disponível para uso em produção.** `release` ainda grava a troca antes de a unidade conferir as imagens. Se faltar uma, a unidade recusa com `DONE` já gravado: o produto fica fora do ar, e não há volta à origem. O [preparo comum](#imagens-antes-de-iniciar-ou-recarregar-p4r) omite a saída bruta do Docker e do Compose, mas não substitui a [guarda da restauração](#imagens-locais-em-toda-a-restauração). Até o M2, preparo e unidade ainda podem resolver valores diferentes; conferir as imagens do preparo também não vincula a subida à release da reserva.

Suba o stack. **Daqui não se volta:** a troca é gravada antes de o stack subir, porque a API pode eliminar uma mensagem que a origem ainda tem. Toda execução, também a que retoma, confirma que a troca está em disco antes de subir o stack: sem isso, uma queda poderia apagá-la com o banco novo já em uso. O instante impresso é o dela, e é dele que correm os 7 dias da origem. Repetir o bloco mostra o mesmo instante, que fica em `DONE`.

```sh
(
set -eu
. ~/portfolio-restore.sh
release
echo "stack no ar com o banco novo"
)
```

Só siga com `stack no ar com o banco novo`: o PostgreSQL está saudável sobre o volume novo, e a API, o worker, a web e o gateway também. Senão, corrija o que a mensagem ou `journalctl -u portfolio.service` disser. Se a unidade chegou a pedir a subida, ficou um marcador: [reconcilie](#partida-sem-confirmação-b2) antes de repetir o bloco, que até lá recusa sem efeito. A troca e o instante dela ficam como estão. Se a etapa pedir um reinício da máquina, ele apaga os segredos de `KEYS`. As mensagens da guarda indicam a categoria da recusa e omitem a saída bruta do cliente. Se o banco novo não servir, a saída é outra restauração, com outro `ID`, nunca a origem. Confira também um cookie antigo (`401`) e o login do owner.

**Faça um backup do banco novo no mesmo dia.** Os dois blocos recusam se esta restauração não for a vigente ou se o PostgreSQL no ar não estiver sobre `NEW`. O backup externo é um por dia UTC. Se o de hoje já existe, ele é do banco antigo, e o job só o confere:

```sh
(
set -eu
. ~/portfolio-restore.sh
backup_restored backup
)
```

| Saída | O que fazer |
| --- | --- |
| `external backup completed: <id>` | O conjunto é novo. Confira o `<id>`, abaixo |
| `external backup verified: <id>` | O conjunto do dia já existia. Faça o backup local, abaixo; o próximo externo é o das 03:00 UTC |

O `<id>` começa pelo instante do snapshot, em UTC. O backup só é do banco novo se esse instante for posterior ao da troca (`cat "$DONE"`).

```sh
(
set -eu
. ~/portfolio-restore.sh
backup_restored local-backup
)
```

O conjunto fica em `/var/lib/portfolio/backups/<id>/` por 7 dias, no mesmo formato, e pode ser restaurado (passo 3). **Ele não sai do host:** até o externo seguinte, perder o host perde o que o banco novo recebeu desde a troca, menos as eliminações, que continuam indo ao R2 a cada 15 minutos. Para cobrir também esse intervalo, o proprietário copia o diretório para `hold/` com o token administrativo. Nenhum comando do produto faz essa cópia.

Por fim, tire os segredos da memória. Este bloco vale em qualquer momento em que não falte mais nenhum job, mesmo com o Docker parado ou a reserva danificada: ele só usa o `ID`. Ele confere que `KEYS` não é um link e que a montagem é de memória, e não desmonta outra coisa. Confira o caminho impresso: com outro `ID` no script, ele olha outro diretório. Se um contêiner de job ainda roda, ele pode manter a própria cópia da montagem até sair.

```sh
(
set -eu
. ~/portfolio-restore.sh keys
close_keys
echo "segredos fora da memória: $KEYS"
)
```

Guarde `$WORK/state/audit.jsonl` (e `$WORK/recompose/audit.jsonl`, se existir) com a evidência e apague o resto de `$WORK` quando não precisar mais repetir a restauração. Não apague `MARK`, `CHOSEN`, `DONE`, `LOSS` nem `CURRENT`, ao lado dele: sem os três primeiros o descarte da origem não tem prova e recusa, e sem `DONE` a próxima restauração não toma o host.

#### 9. Registrar a origem

A origem fica parada, sem contêiner e fora de rotas e backups. O prazo é de 7 dias a partir da troca, não do registro (`PORTFOLIO_ORIGIN_RETENTION_DAYS` muda o padrão, até 366). Em perda total com `LOST=yes` não há origem: o roteiro termina no passo 8.

```sh
(
set -eu
. ~/portfolio-restore.sh
after_switch
install -d -m 0700 "$ORIGIN"
)
```

Crie `$ORIGIN/origin.env`, `0600`. A senha é a do login de backup, a mesma de `/etc/portfolio/backup.env`:

```dotenv
DATABASE_URL=postgres://portfolio_backup:<senha>@127.0.0.1:5432/portfolio
PORTFOLIO_ORIGIN_STATE_DIRECTORY=/state
PORTFOLIO_ORIGIN_DATA_PATH=/origin/18/docker
PORTFOLIO_ACTIVE_DATA_PATH=/active
PORTFOLIO_ORIGIN_SWITCHED_AT=<instante da troca, do passo 8>
PORTFOLIO_ORIGIN_CONFIRMATION_FILE=/state/confirmation.json
```

```sh
(
set -eu
. ~/portfolio-restore.sh
origin register --dry-run
)
```

Confira caminho, datas e cluster, e confirme:

```sh
(
set -eu
. ~/portfolio-restore.sh
origin register --confirm <código>
)
```

`register`, `recover` e `discard` montam o volume ativo enquanto rodam. Não inicie nem recarregue `portfolio.service` nesse intervalo: ele recusa ou para qualquer outro contêiner que o monte.

Se o banco ativo tiver tablespaces ou `pg_wal` em outro volume, monte cada um também neste job, no mesmo caminho em que o PostgreSQL o vê.

**Usuário do job.** Na imagem oficial do PostgreSQL 18, o volume fica em `/var/lib/postgresql`, os dados em `18/docker`, e `18` pertence ao root. O usuário do servidor (UID 70 no Alpine, 999 no Debian) esvaziaria a origem e só então falharia ao removê-la. O job roda como root do contêiner, sem nenhuma capacidade além de `DAC_OVERRIDE`, para ler e remover arquivos de outro dono, e `SYS_PTRACE`, para ver se outro processo usa a origem. `--pid host` é obrigatório: se o job não enxergar o PostgreSQL ativo, também não enxergaria um que usasse a origem, e recusa. Qualquer usuário que não possa concluir é recusado antes da primeira remoção.

#### 10. Descartar a origem

Acompanhe o prazo com `status`. Ele sai com 1 depois do vencimento, até o descarte, e nunca remove nada:

```sh
(
set -eu
. ~/portfolio-restore.sh
origin status
)
```

Vencido o prazo, o proprietário confirma esta origem, em arquivo próprio, distinto da autorização da restauração. Crie `$ORIGIN/confirmation.json`, `0600`:

```json
{
  "kind": "origin-discard",
  "originId": "origin-2026-12-25",
  "owner": "owner",
  "confirmedAt": "2027-01-01T12:00:00Z"
}
```

```sh
(
set -eu
. ~/portfolio-restore.sh
origin discard --dry-run
)
```

Confira caminho, datas, cluster e o tamanho da árvore. Nada é removido sem o código; se a origem ou a confirmação mudar, simule de novo:

```sh
(
set -eu
. ~/portfolio-restore.sh
origin discard --confirm <código>
)
```

Depois de `origin discarded`, faça a conferência final e remova o volume. Nele só podem ter sobrado o diretório `18`, vazio, e o arquivo da trava, `.portfolio-database.lock`:

```sh
(
set -eu
. ~/portfolio-restore.sh
remove_volume "$OLD"
rm -f "$SEAL"
echo "volume da origem removido"
)
```

`remove_volume` é o único comando do roteiro que remove um volume. Sem `volume da origem removido`, ele continua lá: se a mensagem for `sobrou na origem`, descubra com o proprietário o que é cada arquivo antes de repetir. Antes de remover, o bloco pergunta `status --discarded`, que só sai com 0 e a linha `discard proved: <id>` se `origin.json` registra o descarte **e** a auditoria tem a entrada dele: mesma ação, origem, alvo e instante, com resultado `removed`. Um volume vazio, a última linha ou o `status` comum não bastam. Sem essa prova, o volume e `SEAL` ficam: se a mensagem for `origin was not discarded`, repita o descarte, que conclui o que uma queda interrompeu; se for `origin discard is not proved by its audit`, guarde `$ORIGIN` e procure o proprietário. Backups locais e cópias no R2 têm prazos próprios ([Spec 004, 8.1](../specs/004-infraestrutura.md)).

#### Exportação final que regrediu

O registro do banco original acessível perdeu entradas que os lotes têm, e exportar de novo dá o mesmo resultado. A recomposição une os lotes válidos com essa exportação, e o resultado vira a exportação final. O primeiro job tem a chave `age` e não a de assinatura:

```sh
(
set -eu
. ~/portfolio-restore.sh
recompose --dry-run
)
```

Investigue com o proprietário por que o registro regrediu e confira `entries`, `regressed export` e `required`. Depois:

```sh
(
set -eu
. ~/portfolio-restore.sh
recompose --confirm <código>
)
```

O segundo job tem a chave de assinatura e o token de escrita, e não vê a chave `age` nem o resto de `WORK`. Ele mesmo cifra a união, só para a chave do proprietário que já usa nas exportações, e recusa um pedido feito com outra. No host do banco original, separe só o que ele lê:

```sh
(
set -eu
. ~/portfolio-restore.sh
chosen manifest >/dev/null
grep -E '^PORTFOLIO_(AGE_RECIPIENT|SIGNING_PRIVATE_KEY|SIGNING_KEY_REF|R2_[A-Z_]+)=' \
  /etc/portfolio/erasure-export.env > "$KEYS/signing.env"
echo PORTFOLIO_RECOMPOSITION_DIRECTORY=/restore/recompose >> "$KEYS/signing.env"
job "$R2_NET" operations signing recompose dist/cli/erasure-recompose.js --dry-run
)
```

O `sha256` da união e a `owner key` precisam ser iguais aos do primeiro job. Confirme e apague a chave:

```sh
(
set -eu
. ~/portfolio-restore.sh
job "$R2_NET" operations signing recompose dist/cli/erasure-recompose.js --confirm <código>
rm "$KEYS/signing.env"
)
```

Repita o download do passo 3, troque `finalBatch` pela `key` impressa e volte ao `load --dry-run`. Se a publicação parar no meio, repita `--dry-run` e `--confirm` antes de apagar `signing.env`: ela continua com o mesmo lote (`resuming=`), sem deixar resíduo.

#### Lote danificado que o R2 já não tem

Um lote que não confere bloqueia a restauração, e isso está certo: ele pode ser o único a saber de uma eliminação. O download guarda em `WORK` o que viu dele antes de pedir o resto, e continua a acusá-lo, mesmo que o R2 falhe ou depois só mostre o ciphertext ou nada. O bloqueio só acaba de três formas:

- **Reparo:** se o R2 só estava indisponível, repetir o download o completa. Fora isso, um novo download encontra o par íntegro, ou a parte que faltava ao que está em `WORK`.
- **Expiração:** o R2 comprova que o lock de `erasures/` acabou, o envelope confere e um lote mais novo tem cobertura posterior e sequência igual ou maior. Uma perda já vista antes do fim do lock não expira.
- **Decisão do proprietário:** `--set-aside`, abaixo. É a única saída para o lote que não volta, inclusive em perda total.

`--set-aside` vale para as três fontes: `erasures/<key>`, `hold/<key>` e `local/<key>`, com o número depois da chave se a mensagem o mostrar. O que ele aceita:

| O que está em `WORK` | `--set-aside` |
| --- | --- |
| Lote danificado, ou cópia que perdeu o envelope | Aceita, se o R2 não tiver o que a repara; senão, manda baixar de novo |
| Versão íntegra, com **outra versão íntegra** da mesma chave em `WORK`, na mesma fonte ou em outra | Aceita: o proprietário escolhe qual sai. A outra precisa estar completa, ter a assinatura conferida por uma chave válida do histórico e dizer algo diferente. A última íntegra nunca sai |
| Lote íntegro sozinho, ou ao lado só de cópias perdidas, danificadas, com chave ausente ou revogada, ou iguais a ele | Recusa: retire a cópia danificada, que é a que bloqueia |
| Lote que só precisa de outra chave pública | Recusa: corrija o histórico de chaves |
| Envio que parou antes do envelope | Recusa: nunca foi um lote |

O comando precisa sempre das credenciais do R2 e não tem versão `--offline`: o código vale só para aquele bucket, e é nele que se procura a cópia inteira de um lote danificado. A simulação mostra em `other versions of it` as outras versões da chave e quais são válidas. Se uma chegar, sair ou se danificar antes da confirmação, o código deixa de valer, mesmo que o último lote válido seja o mesmo: simule e decida de novo. Um lote de `local/` não é procurado no R2, que não o tem; se o do host for consertado, basta baixar de novo.

```sh
(
set -eu
. ~/portfolio-restore.sh
job "$R2_NET" operations "r2 restore" work \
  dist/cli/fetch-backup.js --set-aside <erasures/key, hold/key ou local/key> --dry-run
)
```

Retirar um lote não dá cobertura ao que ele sabia:

| Saída | Significado |
| --- | --- |
| `covered` | A assinatura do envelope confere, e há um lote válido posterior com sequência igual ou maior: se o registro estava íntegro, ele contém tudo o que este tinha. Se há suspeita de dano no registro, não confirme antes de investigar |
| `NOT covered` | O lote alcança mais que o último válido, ou a sequência dele não tem prova: falta o envelope, está truncado ou a assinatura não confere. A data nunca basta. Com o banco original acessível, responde por ele a exportação final feita depois dele; se já a fez, siga. Em perda total, só `acceptUncovered` do proprietário |

Confirme:

```sh
(
set -eu
. ~/portfolio-restore.sh
job "$R2_NET" operations "r2 restore" work \
  dist/cli/fetch-backup.js --set-aside <erasures/key, hold/key ou local/key> --confirm <código>
)
```

Os arquivos ficam em `$WORK/rejected`, como evidência, e a decisão vai para a auditoria. Ela só vale para aqueles bytes: outra versão do mesmo lote volta a bloquear, e retirá-la guarda uma segunda cópia (`<key>.2`). Para uma cópia que perdeu o envelope, ela só vale para aquele lugar: se a cópia voltar com outro conteúdo, ou se outra se perder, é outra decisão.

Depois, baixe de novo. O R2 continua a listar o que foi retirado, e o [passo 6](#6-autorizar-e-carregar) mostra como conferir a conta.

#### Abandonar a restauração

Vale até o bloco de `release` gravar a troca (`DONE`), mesmo que o stack não tenha ficado saudável. Depois dela, o banco novo pode ter eliminações que a origem não tem, e o roteiro recusa voltar.

**Não disponível para uso em produção.** O bloco ainda apaga o banco novo sem conferir se as [imagens da origem](#imagens-locais-em-toda-a-restauração) estão no host.

Se já tinha mudado `portfolio.env` no passo 8, desfaça antes tudo o que mudou: o volume, a senha administrativa e, se trocou de release, as cinco `PORTFOLIO_*_IMAGE`, `SERVICE_VERSION` e `SERVICE_COMMIT_SHA`. O bloco só confere o volume: com as imagens da outra release, a origem subiria na versão errada sem aviso. Se a origem ainda serve, traga o stack de volta com o volume antigo, que não foi alterado. O bloco não depende da release: funciona com a reserva danificada ou de um roteiro anterior. Ele exige o que o abandono usa, e recusa na dúvida: o Docker da reserva, a mesma origem, o rótulo de `NEW` e a falta de `DONE`. Só então apaga o banco novo e devolve a leitura ao volume. O banco novo não pode ficar: ele não teria as eliminações que a origem fizer daqui em diante. O bloco pode ser repetido, mesmo depois de uma queda; se a origem não subiu, [reconcilie](#partida-sem-confirmação-b2) antes. Ele também devolve o host: a restauração anterior, se houver, volta a ser a vigente, e outra pode começar, mesmo que a origem não suba:

```sh
(
set -eu
. ~/portfolio-restore.sh abandon
back_to_origin
echo "origem de volta"
)
```

Sem `origem de volta`, ela não voltou. Se faltar o arquivo da permissão original (`SEAL`), o roteiro não prova que fechou esse volume e recusa: confira com o proprietário que ele é a origem desta restauração antes de qualquer `chmod`. Na imagem oficial do PostgreSQL 18, a permissão é `1777`.

Em perda total não há origem para onde voltar, e quem devolve o host é o bloco abaixo.

O dump em claro já sumiu com o contêiner do `load`. Restam os segredos em `KEYS` e, se você não trouxe a origem de volta, o banco novo, que tem dados pessoais, mesmo com o `load` incompleto. Apague os dois:

```sh
(
set -eu
. ~/portfolio-restore.sh abandon
drop_restored
[ "$LOST" = no ] || leave_host # com origem, só back_to_origin devolve o host
close_keys
echo "restauração abandonada"
)
```

Se o bloco recusar, os segredos continuam em memória: tire-os com o [último bloco do passo 8](#8-conferir-e-liberar), que não depende dele.

`WORK` só tem arquivos cifrados, identificadores e a auditoria: depois disso, guarde `state/audit.jsonl` e apague o resto, menos `MARK` e `CHOSEN`. Uma nova tentativa com o mesmo `ID` continua esta restauração; para recomeçar do zero, use outro `ID`.

#### A origem sumiu no meio

Vale entre a reserva do `ID` e a troca, quando o volume de `OLD` deixou de existir, por exemplo com o armazenamento do Docker. Sem ele, nenhum passo continua nem abandona: a reserva diz que há uma origem. Outro `ID` também não serve, porque esta restauração tomou o host.

**Não é perda** um Docker parado, outro contexto, um disco desmontado ou um volume que só não abre. Corrija a causa: os blocos abaixo recusam quando o volume, os arquivos dele, um contêiner que o use ou o disco dele ainda estão no host, e quando uma dessas perguntas fica sem resposta.

Ponha `LOST=yes` em `~/portfolio-restore.sh`, sem mudar mais nada nele, e veja o que foi comprovado:

```sh
(
set -eu
. ~/portfolio-restore.sh abandon
declare_loss
)
```

Mostre ao proprietário a saída, sobretudo a linha `disco`: se ela diz que o disco da reserva não está mais no host, só ele sabe se foi perdido ou apenas retirado. Com a decisão dele, declare:

```sh
(
set -eu
. ~/portfolio-restore.sh abandon
declare_loss <código> <apelido do proprietário>
)
```

A declaração fica em `LOSS`, ao lado de `MARK`: guarde-a com a auditoria. Ela é definitiva: o script com `LOST=no` não volta a valer. Só siga depois de `siga como perda total`: se o bloco parar antes, repita-o. Ele não declara outra vez, só confirma que a reserva já mudada está em disco. O stack continua fechado, e nada foi apagado.

**Se a origem reaparecer antes da troca**, cada passo recusa, inclusive `release`, porque ela voltaria a ser um banco com dados pessoais sem registro nem descarte. A mesma prova da declaração é refeita antes de gravar `DONE`, e uma pergunta sem resposta também recusa. **Pare e leve o caso ao proprietário.** Com ela no host, nenhum passo segue nem abandona, e o roteiro não tem, de propósito, um passo para desfazer a declaração nem para descartar esse volume. Não o ligue, não o apague e não edite a reserva por conta própria. O R2 fora do ar não muda isso, e não é motivo para declarar a perda.

**Depois da troca, a origem não importa para o stack.** `release` pode ser repetido mesmo que ela tenha sumido entre a gravação de `DONE` e a subida: ele só confere o banco novo, a reserva e a vez do host. Não há como declarar perda nem voltar. Se a origem já estava registrada, o registro continua pendente (veja "Retomar"); se não estava, não há o que registrar, e guarde a evidência de que ela sumiu.

Depois, siga do passo em que parou, como perda total com `LOST=yes`, ou use o último bloco de "Abandonar", que libera o host para outro `ID`. A declaração não aceita intervalo sem cobertura: se a exportação final já tinha sido feita e baixada, ela continua valendo (`available`); senão, a autorização é `total-loss`, e só `acceptUncovered` aceita o que faltar.

#### Falhas comuns

A mensagem do comando já diz o que conferir. Estas pedem mais que isso:

| Mensagem | O que fazer |
| --- | --- |
| `confirmation code does not match` | Algo do plano mudou depois da simulação, e nada foi feito. Descubra o que mudou e simule de novo |
| `another local backup operation is already running` | Outro processo usa `WORK` ou `ORIGIN`. Espere-o terminar |
| `postgres volume: already in use by container <id>` em `dk logs "$NEW"` | Outro servidor tem a trava do volume novo. Veja quem é com `dk ps -a --filter "volume=$NEW"`; nada foi alterado. Nunca apague `.portfolio-database.lock` para passar: isso permitiria dois servidores sobre os mesmos arquivos |
| `não é o manifesto que o proprietário confirmou` ou `não é um manifesto final de produção` sobre `~/release-manifest.json` | O arquivo não é o que foi conferido, ou a cópia mudou um byte. Nada foi reservado. Confira de novo com `release-manifest.mts verify` e repita |
| `a reserva de ... está danificada, ou é de outra versão` | Veja primeiro se `RELEASE_SHA256` mudou depois da reserva, e volte ao valor dela: outra release exige outra restauração. Se não mudou, `MARK` ou `CHOSEN` foi alterado ou sumiu. Nada foi feito: não edite nenhum dos dois. Antes de `DONE`, abandone; depois, leve ao proprietário |
| `é outro Docker, e não o da reserva` ou `não disse onde atende` | `CTX` aponta para outro Docker, ou ele não respondeu. Nada foi feito. Volte ao contexto do passo 1. Se `CTX` é o de sempre, a linha do Docker em `MARK` está danificada: não a edite e leve ao proprietário |
| `nada prova em que Docker a restauração ... ficou` | Perda total cuja reserva não diz o Docker, como a de um roteiro anterior, sem nada com o rótulo dela neste aqui. Nada foi feito. Leve ao proprietário |
| `o stack só abre por release ... ou por back_to_origin` | `open_stack` foi chamada sozinha, e nada mudou. Use o bloco de `release` ou o de "Abandonar", que conferem o volume antes |
| `a última partida do stack não tem confirmação` | A guarda tem um marcador pendente, está ocupada, falta ou não respondeu. Nada foi feito. A linha acima da mensagem diz qual é o caso: siga [Partida sem confirmação](#partida-sem-confirmação-b2) e repita o mesmo bloco |
| `não há reserva de ..., ou este bloco não conferiu a versão dela` | Falta o passo 1, ou o bloco foi carregado com `abandon` ou `keys` e tentou prosseguir. Use o bloco como está no guia |
| `... é um link` ou `não é memória` | `KEYS` não é a montagem que o passo 1 fez, e nada foi desmontado. Descubra o que é antes de mexer |
| `a reserva de ... não fixou uma versão` | A reserva é de um roteiro anterior. Veja [Qual release volta ao ar](#qual-release-volta-ao-ar) |
| `tire PORTFOLIO_EXPECTED_MIGRATIONS_HASH de ...` | O hash vem só da reserva. Apague a linha e repita |
| `confira ID, OLD e LOST` | Os valores do início do script não valem. `OLD` igual a `NEW` é o sinal de um `ID` já usado |
| `o volume ativo é ..., e OLD é ...` | O script tem valores de outra restauração, ou `portfolio.env` mudou. Nada foi feito. Descubra qual volume tem o banco de verdade antes de corrigir um dos dois |
| `portfolio.env já aponta para ...` | O passo 8 já mudou o volume ativo. Continue com `release`, ou, para abandonar, desfaça tudo o que o passo 8 mudou nele |
| `não é a origem que a restauração ... reservou`, `foi fechado por outra restauração` ou `não há prova de que esta restauração fechou` | O volume é de outra restauração, ou foi recriado com o mesmo nome. Não force: abri-lo pode trazer de volta mensagens eliminadas. Troque para o script daquela restauração |
| `a restauração vigente deste host é ..., e não ...` | O script é de uma restauração anterior, ou esta já devolveu o host. Nada foi feito. Troque para o script da vigente. Com `nenhuma`, ou se quer retomar uma que voltou à origem, repita o segundo bloco do passo 1 |
| `a restauração ... está em andamento` | Outra restauração tomou o host e não foi liberada. Conclua-a, ou use "Abandonar" com o script dela. Não edite `CURRENT` para passar |
| `nada prova o verify deste ...`, `mudou durante o verify` ou `não disse quando criou` | Nada foi removido nem liberado. Algo rodou depois do último `verify`, ele não terminou, ou o volume é outro. Se `portfolio.env` já aponta para `NEW`, desfaça primeiro o que o passo 8 mudou nele. Se o contêiner avulso já saiu, repita `create_restored` (passo 5), que mantém o volume e os dados. Depois repita o passo 8 desde o `verify` |
| `não deu para confirmar em disco ...` (a prova do `verify`, a troca, a restauração vigente ou a perda) | O registro está à vista, mas o disco não confirmou que o guardou. O bloco parou antes de mudar o banco, o stack ou a origem. Confira o disco (`dmesg`, espaço) e repita o mesmo bloco: ele confirma de novo antes de seguir, sem renovar a reserva nem declarar outra vez. Não recrie `VERIFIED`, `DONE`, `CURRENT` nem `MARK` à mão |
| `não é desta restauração` ou `já existe: use outro ID` | Há um contêiner, rede ou volume com o nome de `NEW` sem o rótulo desta reserva. Não o apague sem saber o que é; use outro `ID` |
| `LOST=yes, mas o volume ... existe neste host` | Há um banco do Portfolio no host: não é perda total. Use `LOST=no` com o volume ativo em `OLD` |
| `não há volume ..., ou o Docker não respondeu` depois da reserva | Confira o Docker, `CTX` e os discos. Se o volume não existe mais, siga "A origem sumiu no meio" |
| `ainda existe` ou `monte-o` | Os dados da origem podem estar no host. Ao declarar a perda, nada foi declarado. Depois de declarada, a origem reapareceu antes da troca: veja "A origem sumiu no meio" |
| `o Compose não entende ...`, `tem um valor com $` ou `linha ...: use NOME=valor` | Um arquivo de ambiente tem uma linha errada, e nada foi feito. A mensagem original foi omitida porque pode conter o segredo. Não rode o comando à mão em um terminal gravado |
| `host erasure directory has something that is not a batch` | Há um arquivo ou nome estranho em `/var/lib/portfolio/erasures`. Descubra o que é antes de tirá-lo de lá: pode ser um lote que alguém renomeou |
| `config package v<N> of the owner inventory is not the one of the backup` | O inventário tem outro pacote para a versão gravada no backup. Confira com o proprietário qual dos dois mudou |
| `restore target database is not empty` | A URL aponta para outro banco, ou um `load` anterior parou no meio. Confira a URL; no segundo caso, veja "Retomar" |
| `this restoration was already merged` | O banco está íntegro e nada foi alterado. Siga para o `bootstrap-owner` e o `verify`, com o mesmo `WORK` |
| `não deu para conferir`, `não deu para ler` ou `não deu para confirmar a permissão` | O script não conseguiu saber, por permissão, erro de disco ou uma consulta que falhou, mesmo que ela tenha respondido, e não supôs a resposta. Corrija a causa e repita o bloco. Na origem, o registro de quem a fechou continua guardado |
| `is not the one that this restoration loaded` ou `the API or the worker is connected` | Suspeite da URL primeiro: pode ser o banco ativo. Nada foi alterado |
| `an incomplete erasure batch is newer than the last valid one` | Um envio parou antes do envelope assinado, e o conteúdo dele não é confiável. Com o banco original acessível, exporte de novo e baixe. Em perda total, só `acceptUncovered` do proprietário aceita o intervalo |
| `final erasure export sequence regressed` | Siga "Exportação final que regrediu" |
| `incomplete erasure batch: <key> (it had a signed envelope and lost a part or was damaged ...)` | O R2 perdeu parte de um lote que o lock deveria proteger, ou a cópia em `WORK` está danificada e o R2 não a repara. Com `<key>.2` ou `at hold/...`, foi essa cópia que se perdeu, e a outra, íntegra, não responde por ela. Descubra com o proprietário o que aconteceu no bucket antes de seguir. Se a parte não voltar, siga [Lote danificado que o R2 já não tem](#lote-danificado-que-o-r2-já-não-tem) |
| `incomplete erasure batch: <key> (its envelope was listed and came missing or empty ...)` ou `(it has an envelope whose signature does not verify ...)` | O bloqueio é o mesmo, com menos prova: no primeiro caso, nenhuma assinatura foi lida; no segundo, o que há não confere com as chaves do inventário, então veja antes se a chave que assinou o lote está nele. Uma cópia íntegra de outro lugar não prova nada sobre esta. Siga a linha acima |
| `erasure batch comparison of <fonte>/ did not finish` | O último download parou antes de comparar todas as cópias. Baixe de novo; `--offline` não resolve |
| `erasure batch <key> was not brought` | O R2 lista um lote completo que não foi baixado nem retirado. Repita o download; se continuar, não siga e guarde a saída |
| `nothing proves that a valid erasure batch covers one that was set aside` | O lote retirado podia saber de algo que os válidos não sabem. Com o banco original acessível, exporte de novo e baixe. Em perda total, só `acceptUncovered` do proprietário |
| `erasure batch <key> has two signed versions: <key> and <key>.2` | Duas cópias da mesma chave têm envelopes diferentes: a de `WORK` e a do R2, dois lugares de `hold/` ou duas fontes, como `erasures/<key> and hold/<key>`. O lock impede que isso aconteça sozinho. A mensagem é a mesma quando uma delas está danificada e, no `load`, quando perdeu o envelope: a simulação do `--set-aside` diz quais são válidas. As duas ficam em `WORK`, e a restauração recusa ambas, mesmo que o R2 volte atrás ou que o lock acabe. Descubra com o proprietário o que aconteceu no bucket. A danificada, ou a que ele rejeitar entre as íntegras, sai com `--set-aside`, pelo nome que a mensagem dá (veja [Lote danificado que o R2 já não tem](#lote-danificado-que-o-r2-já-não-tem)), e o que ela sabia ainda precisa de cobertura. Depois, baixe de novo |
| `erasure batch <key> is not damaged and stays in the union` | Nenhuma outra versão íntegra ficaria no lugar dela. Se a restauração está bloqueada, a que sai é a cópia danificada (veja [Lote danificado que o R2 já não tem](#lote-danificado-que-o-r2-já-não-tem)) |
| `the filesystem refused the operation (EACCES)` ou `(EIO)` em um lote | O arquivo existe e não pôde ser lido, o que não é o mesmo que faltar. Corrija a permissão ou o disco e repita: `--set-aside` também recusa |
| `erasure batch <key> is invalid` | Baixe de novo: um lote truncado é trocado pelo do R2. Se a mensagem continuar, siga [Lote danificado que o R2 já não tem](#lote-danificado-que-o-r2-já-não-tem) |
| `erasure export was published without ... erased messages that no operation names` no passo 2 | O banco original tem uma mensagem eliminada que nenhum lote consegue levar, e o backup pode trazê-la de volta. Não siga. O tratamento precisa da API no ar: traga o stack de volta pelo primeiro bloco de "Abandonar a restauração", siga [Uma mensagem eliminada que nenhum pedido nomeia](#uma-mensagem-eliminada-que-nenhum-pedido-nomeia) e recomece no passo 2 |
| `conflict:` ou `erasure-conflict` | Duas fontes se contradizem sobre um pedido, o que um registro íntegro nunca produz. A eliminação é mantida. Investigue o registro da origem antes de confirmar |
| `erasure operation <id> names two messages` | Escolher uma traria a outra de volta, então nada segue. A mensagem cita as duas fontes, que podem ser lotes ou tabelas do banco. Siga [Uma operação que nomeia duas mensagens](#uma-operação-que-nomeia-duas-mensagens) |
| `restoration check failed` | Não libere o tráfego. O banco não tem o que foi prometido, e a mensagem diz qual operação. Descubra o que o mudou e restaure em outro banco |
| `restoration state was not written with this age identity` | Confira `identity.txt`. Se for a chave certa, o estado foi alterado: recomece em outro `WORK` e outro banco |
| `KEYS pode ir para o disco` | O `ramfs` do passo 1 não está montado, por exemplo depois de um reinício |
| `the filesystem refused the operation (ENOSPC)` no `load` | O dump não coube no `tmpfs`. Aumente `TMP_SIZE` e `MEMORY` |
| `PORTFOLIO_... is not readable by the job user` | O arquivo não pertence a `JOB_USER`. Repita o `chmod` e o `own` do passo 6 |
| `clock_unavailable` no descarte ou na recuperação | O banco ativo não respondeu, e só ele dá o instante. Nada mudou. Com `--confirm`, a recusa fica na auditoria, sem horário. Traga o banco de volta e simule de novo |
| `refusal_not_audited` | A tentativa foi recusada, nada mudou, e a recusa não pôde ser gravada. Confira espaço, dono e permissão de `$ORIGIN` antes de tentar outra vez |
| `origin was not discarded`, `origin discard is not proved by its audit` ou `nada prova o descarte` | O volume e `SEAL` ficam. Veja o fim do passo 10 |
| `target_in_use` ou `origin target is in use` | Veja abaixo |
| `target_identity_mismatch` depois de reiniciar o host | O número do disco pode ter mudado. Veja "Retomar" |
| `origin deadline is more than 366 days after the switch` | O registro é anterior ao limite. A origem continua protegida até o prazo gravado. Para corrigi-lo, guarde `origin.json` com a evidência, tire-o de `ORIGIN` e registre de novo com o mesmo `PORTFOLIO_ORIGIN_SWITCHED_AT` |
| `target_identity_unavailable` | O registro é de uma versão que não gravava a identidade. Veja "Retomar" |

**Origem em uso.** Liste quem usa o volume, inclusive contêineres parados, e remova só os da origem:

```sh
(
set -eu
. ~/portfolio-restore.sh
dk ps -a --filter "volume=$OLD" --format '{{.Names}} {{.Status}}'
)
```

Se `/var/lib/docker` for um bind de outro diretório do host, o job também recusa: ele não distingue isso de um volume entregue a outro processo. No disco raiz ou em partição própria, não há esse caso.

Com a lista vazia, resta o `postmaster.pid` de uma parada com `docker kill` ou queda. Só então apague esse arquivo e repita:

```sh
(
set -eu
. ~/portfolio-restore.sh
in_origin rw rm /origin/18/docker/postmaster.pid
)
```

#### Retomar

| Parou em | Como continuar |
| --- | --- |
| Download | Repita o mesmo comando: ele completa o que falta e troca o que ficou truncado |
| Criação do banco | Repita o bloco: ele completa o que falta |
| `load` | O banco parcial não serve. Apague-o com `drop_restored`, no bloco abaixo, e repita os passos 5 e 6 |
| Migrações, `bootstrap-owner` ou `verify` | Repita. Qualquer etapa repetida pede outro `verify` depois dela |
| `merge` | Repita `--dry-run`. **Se responder `this restoration was already merged`, a fusão está completa:** não a repita, não refaça o `load` e não troque `WORK` nem `ID`; siga para o `bootstrap-owner` e o `verify`, mesmo que o owner já tenha sido recriado. Se mostrar o plano, a queda foi antes do registro: confirme com o código, porque no banco ou tudo foi aplicado, ou nada. Essa repetição revoga o owner, então recrie-o depois dela |
| `recompose` ou `erasure-recompose` | Repita `--dry-run` e `--confirm`. Uma publicação pela metade é completada com o mesmo lote; até lá, uma união diferente é recusada |
| `discard` | Repita `--dry-run` e `--confirm`: o que resta da origem está no volume, com o nome original ou `.portfolio-discard-*`, e a remoção continua dali. Se responder `confirmation_predates_removal`, tudo já tinha sido removido, e o proprietário precisa confirmar de novo, com instante posterior |
| `release` | Repita. Com a troca gravada e confirmada em disco, ele sobe só o banco novo, mesmo que a origem não exista mais. Não apague nem edite `DONE` |
| Reinício do host | `KEYS` se perdeu: repita o segundo bloco do passo 1 e refaça os arquivos. O banco novo volta sozinho. Depois do passo 2 a origem não volta; antes dele, no máximo o PostgreSQL dela, sem a API e o worker. Se o descarte responder `target_identity_mismatch`, use `recover` |

```sh
(
set -eu
. ~/portfolio-restore.sh
drop_restored
)
```

`origin recover` só aceita o mesmo diretório. Leia a identidade pelo job:

```sh
(
set -eu
. ~/portfolio-restore.sh
in_origin ro stat -c '%d %i' /origin/18/docker
)
```

O proprietário confirma em `confirmation.json`, com `originId`, `owner`, `confirmedAt` e o tipo:

| Situação | `kind` |
| --- | --- |
| O registro tem identidade, e o número do disco mudou (`target_identity_mismatch`) | `origin-identity-change`, com `targetDev` e `targetIno` lidos acima, como texto |
| Registro de versão anterior, sem identidade (`target_identity_unavailable`) | `origin-identity`, sem outros campos. Só confirme se tiver certeza de que o diretório é a origem: não há registro com que comparar |

```sh
(
set -eu
. ~/portfolio-restore.sh
origin recover --dry-run
)
```

```sh
(
set -eu
. ~/portfolio-restore.sh
origin recover --confirm <código>
)
```

Se a origem sumiu sem que o descarte tenha sido concluído, o estado continua pendente de propósito: nada prova onde os dados estão. Investigue antes de apagar o registro.

**Limites.** Se um lote sumir inteiro, no R2 ou em `WORK`, antes do `load`, e outro lote válido cobrir o período, nada o denuncia, mesmo dentro do lock e mesmo que só ele conheça uma eliminação: não existe um inventário dos lotes esperados, e o envelope só declara a própria sequência. No R2, o lock de 100 dias impede a remoção, mas não protege a cópia em `WORK`; por isso o download repetido antes do `load`. O mesmo vale para um lote que perdeu o envelope antes de a primeira listagem o mostrar: ele é igual a um envio que parou. Se um lote retirado tinha sequência desconhecida, a exportação final do banco original responde por ele, mas nada prova que o registro desse banco não regrediu abaixo dela. O `backup-verify` também não acusaria a falta: ele confere só os lotes que a listagem mostra, e um par incompleto só gera alerta se restar o envelope. O job vê as montagens de todo processo em execução no host, mas um contêiner parado não aparece, por isso a lista do `docker ps -a`. Contêineres da API e do worker criados fora do Compose não aparecem em `service`: confira com `dk ps`. `systemd-tmpfiles` cria só a raiz `restoration/`; o passo 1 cria o diretório de cada tentativa.

### Envio ao R2, GFS, pacote de configuração e verificação (P3q)

A P3q liga o envio remoto de `@portfolio/operations` a um bucket S3-compatível (R2 em produção; MinIO descartável nos testes) usando só as dependências existentes: [`s3.ts`](../packages/operations/src/s3.ts) assina requisições SigV4 com `node:crypto` e `fetch`, envia `PUT` condicional com `If-None-Match: *` e checksum configurável (`PORTFOLIO_R2_CHECKSUM`, padrão `content-md5`; `sha256`/`crc32` alternativos), lista com `ListObjectsV2` e nunca chama delete, lifecycle ou configuração de lock. As chaves de produção são `daily/<AAAA-MM-DD>/backup-manifest.json` (fixa) com objetos em `daily/<data>/<id>/{database.dump.age,baseline.json.age}`, `weekly/<AAAA-Www>/` e `monthly/<AAAA-MM>/` autossuficientes com o mesmo layout, `erasures/<chave>/{envelope.json,ciphertext.age}` e `config/config-v<N>.json.enc`. O cliente não implementa multipart: todo objeto é um PUT condicional único; o T0/A16 confirma o modo de checksum aceito pelo R2.

- **Backup externo diário e retry:** [`createExternalBackup`](../packages/operations/src/external-backup.ts) executa o snapshot `REPEATABLE READ` e o `pg_dump` com as mesmas regras locais, exporta e verifica o lote de eliminações em `erasures/` antes de publicar o manifesto, cifra dump e baseline com `age`, assina o manifesto `kind: "external"` com Ed25519 e envia dump/baseline condicionalmente antes do manifesto na chave fixa do dia UTC via `Clock` injetado; `readRemoteManifest` recusa manifesto assinado cujo `snapshotAt` UTC não pertence ao dia (`daily/`), à semana ISO (`weekly/`) ou ao mês (`monthly/`) da chave, cobrindo também a virada da meia-noite UTC sem aceitar conjunto copiado de outro período. O histórico de públicas, quando fornecido, precisa conter a `keyRef` corrente (ausência falha antes de gravar). Antes de criar, verifica o manifesto do dia existente; se válido, encerra com `status: "existing"` sem novo manifesto nem objetos; se inválido, alerta (`remote-backup-existing-invalid`) e falha sem gravar outro. Um conflito `412`/`409` na chave fixa após corrida também verifica o conjunto vencedor e encerra; restos parciais ficam ignorados e expiram pelo lifecycle. O CLI `external-backup` (`PORTFOLIO_R2_*`, `PORTFOLIO_BACKUP_DIRECTORY`, `PORTFOLIO_TEMP_DIRECTORY`, chaves públicas atuais/históricas e metadados `config*`) imprime só o ID/chave e usa categorias fixas de erro; o serviço Compose `backup` roda esse CLI, compartilha a trava em `/var/lib/portfolio/backups` (`PORTFOLIO_BACKUP_DIRECTORY`) com `local-retention` e usa `/var/lib/portfolio/backups/.tmp` como temporário privado. O serviço systemd fixa `Restart=on-failure`/`RestartSec=15min` para retentativas no mesmo dia UTC (validador recusa a unidade sem essa política).
- **GFS sem retenção própria:** o backup carrega o histórico de públicas Ed25519 (`PORTFOLIO_SIGNING_PUBLIC_KEYS`) e valida a chave corrente contra validade/revogação, pelo que rotação A→B compensa cópias de fronteira assinadas por A e recusa chave desconhecida ou revogada. Domingo UTC publica `weekly/` da semana ISO corrente e também compensa a semana anterior pendente (por exemplo, falha em 20/12 e sucesso em 27/12 publicam W51 e W52 enquanto o `daily/` anterior existe); nos outros dias compensa a semana anterior a partir do último `daily/` válido daquela semana. Candidatos inválidos recuam com alerta (por exemplo domingo com chave revogada retroativamente usa sábado válido); se o período tem candidatos `daily/` mas nenhum é válido, a compensação falha (`latest daily backup for copy is invalid`) em vez de encerrar com sucesso, e período sem candidatos continua normal. GETs transitórios ao reler conjuntos existentes são tratados como indisponibilidade de armazenamento, não como alerta de conjunto inválido. A falha de um prefixo de cópia é registrada sem impedir a tentativa do outro (`weekly/` e `monthly/` são processados de forma independente, e o erro é propagado ao final). O último dia do mês publica `monthly/` do mês corrente; nos demais compensa o mês anterior a partir do último `daily/` válido do período. Uma retentativa no mesmo dia completa cópias pendentes usando o `daily/` existente, e o próximo backup bem-sucedido compensa falha de fronteira. Cópias copiam manifesto assinado e objetos para o próprio prefixo e são verificáveis sozinhas depois de `daily/` expirar. Locks e lifecycle exclusivos do R2 preservam 7/4/3 backups; o teste `no-retention.test.ts` garante que o código e o Compose não implementam delete/lifecycle/lock, inclusive `x-amz-object-lock-mode`, `POST ?delete` e `?object-lock` (com mutações).
- **Lotes locais de eliminações:** `prune-local-backups` aceita `PORTFOLIO_ERASURE_DESTINATION_DIRECTORY` e remove lotes locais vencidos com o mesmo prazo (padrão 7 dias), validando permissões privadas, envelope assinado, `keyRef` histórico e hash/tamanho do ciphertext antes de remover; lotes inválidos/alterados ou recentes são mantidos com alerta. O `local-retention` do Compose monta também `/var/lib/portfolio/erasures` e fixa essa variável. O CLI `erasure-export` grava cada ciclo em `erasures/` via destino S3, relê e verifica; lote vazio assinado é válido, reenviado a cada ciclo com nova chave/cobertura e mesma sequência.
- **Pacote de configuração:** `upload-config` lê `PORTFOLIO_CONFIG_PAYLOAD_FILE` via `readConfigPayloadFile` (arquivo privado `0600`, nunca logado/argumento), valida `configPayloadSchema`, recusa chave privada antes de cifrar (regras abaixo), sem ecoar o valor; cifra com `age` (`config-v<N>.json.enc`) enviando condicionalmente em `config/`; versão já existente não é sobrescrita (falha fechado; o inventário externo do proprietário registra versão/`configSha256`/tamanho e o operador publica nova versão). O arquivo montado `/etc/portfolio/config-payload.json` deve pertencer a **UID/GID 10005** (o usuário do contêiner; em rootless, o UID mapeado do T0) e modo `0600`; dono divergente ou leitura negada gera erro específico do arquivo/UID em vez de falha genérica. O Compose versiona o job one-shot `config-upload` montando `/etc/portfolio/config-payload.json` somente leitura e usando `net-egress-r2`, sem porta e com o mesmo UID 10005/rootfs somente leitura dos demais jobs.
  - **`signingPublicKeys` tem formato fechado:** só chave pública Ed25519 em SPKI base64 ou PEM, regravada a partir da chave lida, sob `keyRef` com a sintaxe dos manifestos.
  - **Em `secrets`, material de chave privada não identificado é recusado:** a [guarda](../packages/operations/src/private-key-guard.ts) examina nomes e valores em texto, JSON, `.env`, escapes, base64, base32, hexadecimal, listas de bytes e gzip/zlib/zstd, aninhados até 8 níveis; acima disso, recusa. Só passa chave privada lida por inteiro como RSA ou EC. OpenSSH, PGP, PuTTY, PKCS#12, chave cifrada e identidade `age` são sempre recusados.
  - **Tamanho:** o payload em JSON compacto tem até 48 KiB, o que cabe nos 256 MB do job `config-upload` com qualquer conteúdo; acima disso, a mensagem informa o limite.
  - **Nomes:** valor em campo terminado em `private key` (por exemplo, `X_PRIVATE_KEY`) precisa ser uma chave RSA ou EC, em PEM, DER base64, JWK, base64 do PEM ou bloco YAML (`|` ou `>`). Caminho de arquivo nesse campo é recusado; use outro nome.
  - **O que a guarda não garante:** 32 bytes soltos são iguais a um token aleatório. A semente só é reconhecida se a pública correspondente estiver em algum ponto do payload; por isso, publique sempre o histórico completo em `signingPublicKeys`. Também passam a semente dividida entre valores e formas que ela não decodifica, como base58, base85, xz, texto invertido ou conteúdo cifrado por outra ferramenta. A guarda evita engano de operação, não ocultação deliberada: a chave privada não deve ser copiada para o arquivo do payload.
- **Backup pré-migration no R2:** `runPreMigrationGate` e `createLocalBackup` aceitam `remoteErasureDestination`; o gate exige o destino R2 em qualquer banco não vazio e verifica o lote exportado no destino local e no R2 antes de publicar o manifesto, então falha no R2 encerra sem manifesto e sem `migrate`. O CLI `local-backup` exige `PORTFOLIO_R2_ENDPOINT/BUCKET/ACCESS_KEY_ID/SECRET_ACCESS_KEY` para `kind=pre-migration` (e publica no R2 para `manual` quando as quatro variáveis estão completas). O primeiro deploy em banco comprovadamente vazio continua dispensando o backup. Testes cobrem a omissão do destino R2 no gate e no CLI sem migrar nem publicar manifesto.
- **Backup local manual e pré-migration:** são dois jobs do Compose com o mesmo CLI (`dist/cli/local-backup.js`), executados pelo operador. Os dois gravam em `/var/lib/portfolio/backups` e `/var/lib/portfolio/erasures`:

  | Job | Quando | Redes | Arquivo de ambiente |
  | --- | --- | --- | --- |
  | `local-backup` | Antes de uma mudança arriscada; fica 7 dias | `net-migration-pg` | `local-backup.env`, sem `PORTFOLIO_R2_*` |
  | `pre-migration-backup` | Na janela do deploy, antes de `migration` | `net-migration-pg` e `net-egress-r2` | `pre-migration-backup.env`, com as quatro `PORTFOLIO_R2_*` |

  Os dois arquivos têm `DATABASE_URL` do login `portfolio_backup`, `PORTFOLIO_AGE_RECIPIENT`, `PORTFOLIO_SIGNING_PRIVATE_KEY`, `PORTFOLIO_SIGNING_KEY_REF` e `PORTFOLIO_CONFIG_VERSION/SHA256/SIZE`. O tipo e os diretórios são fixados pelo Compose. Com o mesmo comando das unidades:

  ```sh
  compose --profile jobs run --rm --no-deps pre-migration-backup
  ```

  **Arquivo antigo:** até aqui o guia mandava pôr as quatro `PORTFOLIO_R2_*` em `/etc/portfolio/local-backup.env`. O job manual as remove do ambiente, mesmo que o arquivo e o shell do operador ainda as tenham, e o Compose fixa o tipo `manual`; mas migre o arquivo, senão a credencial continua sobrando no disco para o job manual. Tire as linhas do arquivo antigo e leve-as, com as demais variáveis, para `/etc/portfolio/pre-migration-backup.env`:

  ```sh
  sed -i '/^PORTFOLIO_R2_/d; /^PORTFOLIO_BACKUP_KIND=/d' /etc/portfolio/local-backup.env
  ```

  Depois do deploy validado e da observação encerrada, marque o backup com o `id` impresso, e o `local-retention` o remove no prazo. O job de retenção já tem as chaves públicas e não tem a privada:

  ```sh
  compose --profile jobs run --rm --no-deps local-retention \
    dist/cli/mark-pre-migration.js --backup-id <id> --deploy-validated --observation-closed
  ```
- **Papel do PostgreSQL nos jobs:** o `DATABASE_URL` de todos os jobs de backup, retenção, exportação e verificação é o login **`portfolio_backup`**, nunca o superusuário. `local-retention` e `backup-verify` só leem o relógio do banco (`select clock_timestamp()`). O teste do Compose roda todos eles com esse papel (`rolsuper = false`) e o acesso real de `backup-access.sql`.
- **Verificação periódica:** `verify-backups` usa só chaves públicas Ed25519 (`PORTFOLIO_SIGNING_PUBLIC_KEYS` ou par `KEY_REF`/`PUBLIC_KEY`) e `Clock` do PostgreSQL. Confere todos os manifestos `daily/`/`weekly/`/`monthly/` (validando o período do `snapshotAt` assinado contra a chave) e seus objetos, e envelopes/ciphertexts de `erasures/` (assinatura, `sequence`, `coverageAt`, tamanho/SHA-256) sem decifrar, com paralelismo limitado para lotes (`PORTFOLIO_VERIFY_CONCURRENCY`, padrão 64) e concorrência própria e baixa para manifestos/dumps (`PORTFOLIO_VERIFY_MANIFEST_CONCURRENCY`, padrão 2, limitando o pico de memória). Resíduo só com `ciphertext.age` é ignorado (expira pelo lifecycle). A expiração é julgada pela criação de cada objeto, lida do `LastModified` da listagem, que continua conhecida se o lifecycle remover o objeto antes do GET ou do HEAD. Todos os objetos do conjunto são conferidos: dump expirado não esconde baseline perdido ou adulterado. Uma cópia compensada pode reaproveitar objetos enviados dias antes do manifesto; por isso ele leva os metadados `dump-created-at` e `baseline-created-at`, usados quando o objeto já saiu da listagem. O backup repete o HEAD em falha transitória e, se ela persistir, alerta `remote-backup-copy-failed`, falha e não publica a cópia; a tentativa seguinte a completa. Em cópia antiga sem esses metadados, a ausência alerta até o fim do lock contado de `encryptedAt`; daí até o fim do lock do manifesto, o CLI informa `expiration-unconfirmed <manifesto>` na saída padrão, sem alerta, e cabe ao operador conferir. Par `erasures/` incompleto ou envelope/envelope+ciphertext/manifesto que desaparece entre a listagem e o GET depois do fim do lock é expiração parcial esperada do lifecycle, sem alerta de integridade; dentro do lock, envelope sem ciphertext ou objeto ausente continua `erasure-batch-invalid`/`backup-set-invalid` e objeto adulterado alerta com `action_by` anterior ao fim do lock real; ausência de lote válido mantém o alerta de cobertura. GETs transitórios (5xx/429/ligação) têm retry curto (3 tentativas, atraso 100 ms padrão); persistindo, o alerta é `storage-unavailable`, distinto de `backup-set-invalid`/`erasure-batch-invalid`. Alertas com `action_by` explícito: objeto/manifesto/lote inválido, lote ausente, backup diário mais antigo que `PORTFOLIO_MAX_BACKUP_AGE_SECONDS` (padrão 25 h), cobertura atrasada acima de `PORTFOLIO_MAX_COVERAGE_DELAY_SECONDS` (padrão 1 h) e armazenamento indisponível; `PORTFOLIO_ACTION_DEADLINE_SECONDS` define o prazo de ação (padrão 1 h). O timer `portfolio-backup-verify.timer` fica habilitado com o CLI.
- **Limite da verificação em CI:** `pnpm test:integration` cobre o adapter S3 com MinIO descartável (PUT condicional/`412`, checksum inválido recusado pelo servidor, retry do dia, GFS/compensação, lote vazio, config imutável e verificação pública com adulteração/atraso). `pnpm test:compose` executa os serviços Compose externos contra PostgreSQL 18 e MinIO, e comprova também a remoção local de backup e lote de erasure pelo `local-retention`. Esse S3 de teste **não prova** os locks/lifecycle do R2 real (409 `ObjectLockedByBucketPolicy`, precedência lock→lifecycle, expiração real em duas fases com objetos plantados antes): o T14 real permanece no ensaio pesado com credenciais do R2 entregues pelo proprietário, que ainda não foram fornecidas.

**Verificar (P3q):** `pnpm --filter @portfolio/operations test` (unitários, `remote-verification.test.ts`, `no-retention.test.ts`), `pnpm --filter @portfolio/operations test:integration` com PostgreSQL 18, `PORTFOLIO_DOCKER_CONTEXT` explícito e imagem MinIO fixada por digest (sem credenciais reais), `pnpm test:compose` (serviços externos/locais e MinIO descartável), `pnpm test` (Compose/systemd validam os jobs, descrições e timers habilitados) e `pnpm build`/`type-check`/`lint`/`format:check`. A imagem `runtime-operations` empacotada executa `dist/cli/{external-backup,erasure-export,upload-config,verify-backups,local-backup,prune-local-backups,mark-pre-migration,fetch-backup,restore-backup,isolated-origin}.js`.

## Destino aprovado

Desenvolvimento nativo ou Docker Compose com hot reload, dependências isoladas e configuração local. Produção na VPS Linux com Docker Compose e Nginx do host como proxy HTTPS, Certbot, Cloudflare DNS e R2. Dockerfile multi-stage, Node LTS, instalação congelada, usuário sem privilégios, apenas dependências de runtime. API e web acessíveis pelo proxy; banco, fila, worker e coletores em rede interna. Configuração separada por ambiente, sem credenciais nas camadas da imagem.

O ensaio de backup/restauração (`packages/db/scripts/backup-restore.sh`) sobe um container PostgreSQL 18 descartável próprio, da imagem fixada por digest e em porta loopback efêmera, e usa `pg_dump`/`pg_restore` de dentro dessa imagem, sem binários no host, dados reais ou remoção de outros recursos; exige `PORTFOLIO_DOCKER_CONTEXT` explícito. O dump é o da spec 8.1, com snapshot exportado pelo login de backup; a restauração usa o login de migração em banco vazio já provisionado, com `--no-owner --no-acl`, seguida de `db:migrate`, que repõe donos e privilégios ([8.2](../specs/004-infraestrutura.md)).

Na P3, o backup externo diário único às 03:00 UTC (uma execução por dia UTC, com novas tentativas até sucesso; o backup pré-migration é local, separado, não vai ao R2 e não é removido pelo timer antes de o deploy ser validado e a observação encerrada) é cifrado no cliente com `age` (X25519 + ChaCha20-Poly1305) e vai para um bucket Cloudflare R2 exclusivo com prefixos `daily/`, `weekly/`, `monthly/`, `erasures/`, `config/` e `hold/`, com bucket locks por prefixo e lifecycle por idade para GFS 7/4/3 (cerca de 7, 28 e 92 dias; `erasures/` 100/101, sempre maiores que o backup mais longo; `hold/` protegido por regra de lock no prefixo, não por objeto), sem rotina própria de retenção. `daily/` guarda o último backup válido de cada dia UTC; `weekly/`/`monthly/` recebem o último backup bem-sucedido do período, completando pendências em nova tentativa ou no próximo sucesso, e cada cópia é autossuficiente (restaurável após `daily/` expirar). A VPS usa somente token Object Read & Write restrito ao bucket; a restauração usa Object Read only fornecido pelo proprietário; o token administrativo de locks/lifecycle fica com o proprietário fora da VPS. O registro de eliminações fica em `app.erasure_registry` (organização, ID da mensagem, instante e estado `pending`/`done`/`denied`, sem PII; a linha nasce na transação do pedido confirmado e muda na transação em que o worker conclui ou nega; esgotar tentativas deixa a operação `pending`, e um eventual `failed` fica `denied` com o motivo preservado e vai ao relatório para decisão do owner; a migração preenche o histórico). O lote cumulativo em `erasures/` tem envelope claro assinado Ed25519 (versão, `sequence`, `coverageAt`, tamanho/SHA-256 do ciphertext e referência da chave) e ciphertext `age` com as entradas (só no ciphertext), é reenviado a cada ciclo do timer, mesmo sem novidade, admite lote vazio válido distinto de ausente, e a verificação periódica usa somente envelope e chave pública; `configSha256` confere a integridade histórica do ciphertext do pacote `config/` e `erasureSequence` é o maior `sequence` lido na mesma snapshot do backup (`snapshotAt`); a execução usa somente a versão vigente do inventário externo, nunca anterior à última rotação ou revogação, e o pacote leva só a chave pública Ed25519 com histórico e validade, nunca a privada. A restauração valida envelope/assinatura/`sequence`/`coverageAt >= snapshotAt`, roda as migrações necessárias e só então une o registro por organização e operação, com o worker parado: `done` e `pending` eliminam, `denied` não elimina e encerra a operação pendente, e os jobs correspondentes são descartados, inclusive na dead-letter. As regras completas, inclusive banco legado, cobertura até a perda e `hold/` antigo, estão em 8.1 da [spec 004](../specs/004-infraestrutura.md). Depois, apaga sessões/verificações/tokens OAuth de `auth.account`, revoga concessões e só então libera o tráfego; qualquer falha de validação bloqueia. Com o banco original acessível, é preciso exportar dele antes de restaurar, sem exceção; só em perda total o proprietário pode aceitar o intervalo sem cobertura, com confirmação explícita e auditada. A origem restaurada fica isolada e sem tráfego por prazo configurável (padrão 7 dias), com alerta, descarte somente após confirmação específica do owner e auditoria; o timer não a remove. Após incidente, o roteiro revoga primeiro as autorizações do app no GitHub pelo meio oficial (Settings→Applications→Authorized OAuth Apps e/ou `DELETE /applications/{client_id}/grant`, com evidência e `204`, ou pela tela sem token) e só depois apaga os tokens locais; trocar o `GITHUB_CLIENT_SECRET` não revoga tokens emitidos. O `access_log` global e o do `default_server` do listen do apex, além do `error_log` global/`default_server`, são inspecionados no T0/T40. A tabela `UNLOGGED` do rate limit é criada por SQL manual versionado com schema/snapshot e `db:check` coerentes. Jobs do host rodam em contêineres de execução única nas redes necessárias; redes com saída à internet para GitHub OAuth, SMTP/relay, R2 e heartbeat são próprias e não `internal:true`, com destinos permitidos/negados testados. Traces, métricas e logs vão ao SigNoz (retenção 7/30/14 dias; `@opentelemetry/sdk-logs@3.2.0` e `@opentelemetry/exporter-logs-otlp-http@0.303.0` na mesma linha; logs via caminho único com allowlist/redação antes de sair do processo e cópia local Docker com rotação); o `error_log` do Nginx segue sanitizado localmente. ACL de acesso `--x` e ACL padrão `rw-` via `systemd-tmpfiles.d` (worker Nginx conecta sem criar/remover/renomear), regras de firewall versionadas carregadas no boot antes do stack; a UI do SigNoz é exposta só por encaminhador mínimo na rede do SigNoz em socket Unix com ACL do operador via SSH, e ClickHouse/Keeper/metadados somente por `docker exec`, nunca por IP.

O checklist histórico de DNS e storage documentou provisionamento anterior, não a disponibilidade atual. Não há stack Docker do portfólio implantada por esta entrega.

## Checklist antes de migrar o domínio

1. Confirmar qual daemon Docker sobreviverá à reinicialização, acesso do operador, capacidade e portas livres. Na última inspeção, Nginx, Docker e renovação do Certbot estavam ativos; a API Docker do usuário não pôde ser consultada. Não alterar os outros sites.
2. Preparar variáveis e [mídia](integracoes/storage.md), persistência de banco, backups e restauração ensaiada. Subir o digest aprovado e validar readiness, idiomas, estáticos, proxy, autenticação e telemetria.
3. Criar virtual host próprio para `alfredopetri.dev.br` e `www`, validar configuração Nginx, certificado e redirecionamento de `www` ao domínio principal. Conferir registros DNS sem substituir registros de e-mail.
4. Só efetuar a mudança aprovada após validar o novo destino. Testar HTTPS e renovação, registrar DNS anterior e [procedimento de rollback](releases.md). Falha: restaurar o destino anterior e revalidar. Não declarar migração concluída a partir de um checklist antigo.

## SigNoz, alertas e heartbeat no host (P3s)

Variáveis, alertas e comportamento da telemetria estão em [observabilidade](observabilidade.md#signoz-retenção-alertas-e-heartbeat-p3s). No host:

- **Firewall e contêineres:** `portfolio-firewall.service` cria `/run/portfolio-firewall/loaded` só depois de carregar o `.nft`, e o systemd apaga o diretório quando a unidade para ou falha. Todo contêiner com rede do Portfolio monta esse arquivo (`x-firewall-gate`), então o Docker não consegue iniciá-lo sem o firewall, nem ao religar contêineres `unless-stopped` no boot. O Docker e os contêineres de outros projetos não dependem do firewall do Portfolio.
- **Trocar o `.nft`:** use `systemctl reload portfolio-firewall.service`, que substitui a tabela de forma atômica e mantém a anterior se o arquivo for inválido. `restart` para o stack antes de remover a tabela.
- **Mudar `signoz.env` ou `alerts.env`:** use `systemctl restart portfolio-telemetry.service`, que também religa o encaminhador da UI (`PartOf` nele e `Wants` na telemetria). Só a unidade do encaminhador para e inicia o contêiner dele. Um `docker compose up` manual sem `alerts.env` no ambiente recria a UI sem o relay.
- **Senha administrativa do PostgreSQL:** o healthcheck executa `SELECT 1` com ela. Ao trocá-la no banco, troque também `PORTFOLIO_POSTGRES_ADMIN_PASSWORD` em `portfolio.env` e recrie o contêiner; senão, ele fica `unhealthy`.
- **Origem isolada:** ao restaurar, registre o estado em `/var/lib/portfolio/origins/<id>/`. O alerta de vencimento só lê esse caminho.
- **`local-retention`:** roda depois do backup e tenta de novo após 5 minutos, para não perder o dia quando os dois timers disparam juntos.
- **Validador do Compose:** [`validate.mts`](../infra/compose/validate.mts) compara o Compose renderizado, nunca o texto, com os valores esperados: opções, montagens, volumes, tmpfs, definição de cada rede (com as sub-redes do `.nft`), variável da imagem e variáveis do host que cada serviço recebe. [`literal-secrets.mts`](../infra/compose/literal-secrets.mts) recusa segredo literal em qualquer campo, por nome ou por valor, e variável do host fora de `environment`, `image` e do nome das redes. Uma URL secreta que não esteja em `HEARTBEAT_URL`, `DATABASE_URL` ou semelhante só é reconhecida se tiver credencial ou formato de ping. Algo novo em um serviço exige incluí-lo ali, com revisão.

**Verificar:** `pnpm test` (validador, unidades, inventário, avaliador e heartbeat) e `PORTFOLIO_DOCKER_CONTEXT=rootless pnpm test:compose`. Dê a cada execução um `TMPDIR` só dela: apagá-lo durante o teste remove os sockets e o `compose.yml` das pilhas vivas, e API, web e gateway RUM ficam `unhealthy`. Os testes trocam as sub-redes fixas `172.30.*` por livres e podem rodar ao lado de outra pilha. `PORTFOLIO_SIGNOZ_RESTARTS=10` repete a parada e o início do SigNoz sobre os mesmos volumes. O `.nft` inválido no boot e os dois reboots reais ficam no T44.
