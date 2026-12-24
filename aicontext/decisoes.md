# Decisões de engenharia

## 2026-12-24 — Imagens de release e artefatos OCI (Spec 004, P3l)

- **Dockerfile multi-target e estágios compartilhados:** um `Dockerfile` com alvos `runtime-web`, `runtime-api`, `runtime-worker` e `runtime-rum-gateway` evita duplicar as etapas de instalação/compilação e compartilha o cache do buildx entre as quatro imagens; cada alvo de exportação faz o `pnpm deploy` do próprio pacote a partir do mesmo estágio compilado. O `runtime-base` remove o `npm`/`corepack` herdados do Node, eliminando dependências de build do runtime e o `tar` antigo que o Trivy reportava.
- **pnpm sem gerenciador alternativo:** como a imagem Node 26 não traz corepack, o `docker/install-pnpm.mjs` baixa o tarball oficial `pnpm-11.8.0.tgz`, verifica o `sha512` e instala só o binário; o build continua proibido de usar npm/yarn. O cache de instalação é reaproveitado entre os alvos.
- **Metadados do descritor no build:** `SERVICE_VERSION`, `SERVICE_COMMIT_SHA`, `PUBLIC_ORIGIN`, `DEPLOYMENT_ENVIRONMENT`, `CREATED_AT`, `MIGRATIONS_HASH`, `CI_RUN_REF` e `DESCRIPTOR_SHA256` entram como argumentos validados por `scripts/release-descriptor.mts verify-build`; `release-descriptor.json` é copiado ao contexto e o build compara o `sha256:` real dos bytes, todos os campos do descritor e o `migrationsHashOf` recalculado, falhando em divergência de `migrationsHash`, `ciRunRef`, `DESCRIPTOR_SHA256` ou metadado. O `release-descriptor.json` tem schema fechado, campos sem sufixos/segredos, hash `sha256:` dos bytes exatos e `migrationsHash` compatível com o baseline de operações. O build da web recebe só o contrato explícito (sem variáveis Vercel) e compila o wrapper Node quando `WEB_ADAPTER=node`; o build estático da P3h permanece inalterado.
- **Manifestos e OCI layout:** `scripts/release-manifest.mts` recusa tags mutáveis e exige `sha256:` em imagem, SBOM e proveniência; o intermediário é ligado ao hash do descritor e o final selado ao hash do intermediário e a evidências `ci`/`heavy-drill`/`t44`/`validation` com os mesmos quatro digests; `verify --manifest` de manifesto final exige `--descriptor` e `--intermediate`, recalculando o hash do intermediário. `scripts/release-oci.mts` funde os quatro layouts sem reescrever blobs, confere atestações SPDX/SLSA e labels por serviço, e a CI de PR usa só registry loopback descartável com credencial sintética; em `main` o OCI layout, descritor e intermediário viram artefato em `release-artifacts` (não oculto, com `if-no-files-found: error` e conferência após download), sem selo final nem pub oficial nesta fatia.
- **Identidade confiável na `main` e revisão da P3l:** em push à `main` (com `PORTFOLIO_RELEASE_OUTPUT_DIR` definido), a identidade do descritor vem do ambiente confiável da execução — `GITHUB_SHA`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT` e o relógio do runner — e a execução falha se ausentes; a fixture sintética (`a…`/timestamp fixo/`local`) só vale em PR/sem artefato e não passa com diretório de artefato. O artefato principal deixa de viver em diretório oculto; o build vincula a imagem ao descritor exato e o teste T33 deriva o meta da web da versão/commit do descritor, inclusive após bump; `.dockerignore` exclui `**/.env*`; T27 da imagem cobre recusa de tráfego/job durante a drenagem, com pool preso/saída 1 registrados nas suítes P2/P3b.
- **Imagem web mínima e corrigíveis:** dependências só de build da web passaram a `devDependencies` (incluindo `shadcn`, React, Tailwind, Radix, fontes e `@astrojs/sitemap`), deixando o runtime com Astro/adapter/clsx/zod e sem `@types/*`/Vitest/MSW; `pnpm-workspace.yaml` fixa overrides `domutils@4.1.2`, `fast-uri@3.1.9` e `ip-address@10.7.8` para eliminar os altos corrigíveis da varredura Trivy fixada `0.77.0@sha256`. A varredura falha fechado para `HIGH`/`CRÍTICAL` corrigível.
- **Decisões da coordenação e pendências:** D-039, D-045, D-046, D-051 e D-053 são decisões da orquestração privada não versionadas; esta entrega não as reinterpreta nem altera seus contratos. D-057 (assinatura da release e chave fora do GitHub) pertence à P3u e não é implementada aqui. D-059 segue a linha de relógio injetado; os fixtures desta fatia usam `createdAt` fixo e não mudam a janela de timestamps do gateway. O ensaio pesado/T44, o selo final e a publicação no GHCR ficam para etapas posteriores; o custo/tempo do novo job `images` permanece uma observação para o orçamento de CI (DP-05/T0).
- **Tempos e riscos:** `pnpm test:images` constrói as quatro imagens (~2 min em cache frio no ambiente local), varre com Trivy (~15–20 s após o banco de vulnerabilidades) e exercita os processos reais; o job da CI deve ser monitorado contra o limite de minutos da CI privada.

## 2026-12-24 — Empacotamento em JavaScript (Spec 004, T26, P3k)

- **Exports condicionais:** os pacotes mantêm `types`, `development` e `production` apontando para `src/*.ts`, com `default` para `dist/*.js`. Node no runtime empacotado usa `default`; Vite/Vitest e o build da web continuam lendo o source sem build prévio; os scripts de processo direto declaram `--conditions=development`. A alternativa de trocar `exports` para `dist` e compilar antes de todo teste tornaria o desenvolvimento e os testes dependentes de um `dist` possivelmente velho.
- **`--legacy` em vez de `injectWorkspacePackages`:** o deploy usa `--prod --legacy --no-optional --ignore-scripts` a partir de um workspace descartável. Isso evita alterar o lockfile, gravar dependências `file:` absolutas e deixar o estado do workspace do checkout alterado; o custo é limpar depois o `.ts` de terceiros e o link simbólico do próprio pacote no `node_modules` empacotado.
- **`files` e limpeza do runtime:** como `dist/` está no `.gitignore`, cada manifesto lista `files`; o stage de runtime remove todo `*.ts`/`*.mts`/`*.cts` de `node_modules` (inclusive fontes/declarações de terceiros como `zod` e `@better-auth/core`) e links que apontem para fora do pacote. O pacote empacotado contém só JavaScript, `package.json`, migrations/SQL do `db` e dependências de produção, sem `devDependencies`.
- **`check-migrations` fora do runtime:** `cli/check-migrations` e `migration-check` dependem de `drizzle-kit` (devDependency) e ficam fora do `dist`; o runtime executa `migrate`, `bootstrap-owner`, `revoke-grant` e `provision-roles` por `node dist/cli/*.js`.
- **Web:** o build Astro da P3h permanece como está (estático por padrão e adapter Node por flag); o empacotamento da imagem da web e o wrapper compilado ficam na P3l.

## 2026-12-24 — RUM no navegador e endurecimento do wrapper web (Spec 004, P3j)

- **Flag de build `WEB_RUM=true`:** o script RUM não é uma tag fixa no template. A integração Astro só emite o asset com hash e injeta a tag module quando a flag é `true`; ausente (padrão da Vercel) não muda o HTML, os assets nem o CSS, que exclui `src/rum` e `CHANGELOG.md` da varredura do Tailwind e não admite utilitário novo vindo de testes/e2e além das classes já presentes na main (`visible`, `table`, `sepia`); o build padrão fica byte-idêntico à main `6382ec4` (CSS `routes.COx0WSVl.css`, SHA-256 `dc21f945…`); só a ausência desliga a flag e qualquer outro valor, inclusive `false`, falha o build. Com a flag ligada, os builds estático e Node continuam equivalentes e o mesmo digest serve os três modos de runtime.
- **Script próprio sem dependência:** lê `service.version` sem `+sha` e `vcs.revision` 40 hex do `<meta name="version">`, gera `service.instance.id` por carregamento e envia o envelope OTLP mínimo fechado por `fetch` keepalive com `mode: "cors"` (na mesma URL, preserva `Origin` no Firefox/WebKit sem depender de CORS na resposta), `credentials: "omit"` e `no-referrer`, sem `deployment.environment` (campo carimbado pelo gateway), sem cookie/referrer/PII, sem CORS e sem retry. Web Vitals saem em `visibilitychange`/`pagehide` e só reenviam quando LCP/CLS/INP mudam; LCP de página carregada oculta é omitido, entradas posteriores ao primeiro `hidden` são descartadas (inclusive as lidas por `takeRecords` ao esconder), CLS só é enviado quando `PerformanceObserver.supportedEntryTypes` inclui `layout-shift` e a página já esteve visível (sem CLS falso em Firefox/WebKit e sem CLS de carga oculta nunca exibida; CLS 0 no Chromium visível sem deslocamentos), CLS usa a maior janela de sessão (1 s/5 s), timestamps são limitados à janela D-059 no envio e erros são deduplicados e têm teto por carregamento com lote atrasado (20 spans, até 3 envios). Para o p75 e os alertas da P3s, o critério de agregação é o último `web_vital.value` por `service.instance.id` e `web_vital.name` (não todas as amostras do carregamento). O fingerprint é SHA-256 de tipo+asset relativo+linha/coluna, sem mensagem/stack. O teste Playwright roteia a origem apex em `production` e hostnames de teste explícitos na allowlist em `preview`/`isolated` para os sockets Unix reais do wrapper e do gateway, e roda contra servidor HTTP real no Firefox e WebKit (CI instala Chromium, Firefox e WebKit), além do teto de 105.624 B gzip (102.945 B com RUM).
- **Revisão da P3h aplicada na P3j:** só arquivo ausente (incluindo `ENAMETOOLONG`) responde 404; outros erros de abertura/leitura respondem 500 com `no-store`; `#` cru/decodificado no alvo responde 400 sem `Location`; `/_server-islands/*` (inclusive barras repetidas e decodificação simples ou dupla, como `//_server-islands/x` e `/%255fserver-islands/x`) responde o 404 bilíngue para GET e POST; a drenagem é dirigida por eventos e o arquivo de liberação vale nos dois ramos de spawn; descritores são consultados até zero com prazo nas duas raízes (cópia grande e `dist/client`); sockets de teste ficam em `tmpdir()`..

## 2026-12-22 — D-048: a VPS busca a release

| Decisão | Alternativa avaliada | Impacto |
| --- | --- | --- |
| A VPS busca no GitHub a release aprovada, com credencial só de leitura; o GitHub não acessa o servidor | Actions entrar por SSH ou runner próprio na VPS | Nenhuma credencial de produção no GitHub nem acesso de entrada. O deploy é manual até haver automação |

**Pendentes do proprietário:** quem assina a release e qual token de leitura a VPS usa. Nenhuma opção está aprovada; detalhes em 11.2 da [spec 004](../specs/004-infraestrutura.md).

## 2026-12-22 — Contrato de configuração de produção (Spec 004, P3a)

- **Pacote próprio:** as regras de ambiente ficam em `@portfolio/runtime-config`, porque API, worker, web e gateway RUM precisam do mesmo resultado. Duplicá-las por app deixaria os gates divergirem.
- **Gate único:** só `PORTFOLIO_RUNTIME_ENV=production` ativa as regras de produção. A ausência é recusada quando `NODE_ENV` ou `DEPLOYMENT_ENVIRONMENT` é `production`, para que esquecer a variável não desligue os gates.
- **Proxy confiável:** só o peer imediato conta (`hop === 0`): o socket Unix, ou loopback exato em TCP de desenvolvimento. Lista de redes e contagem de saltos foram descartadas por permitirem IP forjado.

## 2026-12-23 — Ciclo de vida da API e do worker (Spec 004, P3b)

- **Socket órfão:** só a conexão recusada prova abandono. O arquivo é movido e testado de novo antes de ser apagado, porque conferir e apagar em dois passos poderia remover o socket de outra instância que iniciasse no intervalo. A proteção reduz esse risco, mas supõe um processo por slot: o Node não oferece trava de arquivo, e inícios simultâneos no mesmo slot não são suportados.
- **Concorrência global:** um limitador no processo envolve os handlers do pg-boss, que só limita por fila. Buscar jobs por conta própria evitaria que um job adquirido esperasse vaga, mas exigiria refazer a drenagem e a expiração que a biblioteca já oferece.
- **Host do coletor:** a configuração não valida o host de `OTEL_EXPORTER_OTLP_ENDPOINT`. O nome interno é definido pelo Compose, e quem restringe o destino é a rede.

## 2026-12-23 — Operações, backup local e exportação de eliminações (Spec 004, P3p)

- **Pacote `@portfolio/operations`:** formatos, snapshot/baseline, cifra `age`, assinatura Ed25519, backup local, exportação de eliminações e retenção ficam num pacote próprio consumido pelos jobs do host, sem dividir regras entre scripts. `age-encryption@0.4.0` implementa o formato `age` X25519 + ChaCha20-Poly1305 (compatível com ferramentas `age`) em vez de um formato artesanal; Ed25519 usa `node:crypto`. A cifra e a assinatura usam pares distintos, inclusive nos ensaios, e chaves de produção nunca entram em testes, logs ou argumentos.
- **Relógio único:** `snapshotAt` e `coverageAt` são lidos de `clock_timestamp()` na transação do PostgreSQL; o `Clock` injetado (`PostgresClock` em produção, controlado nos testes) define os prazos e timestamps de execução, sem relógio próprio do processo. Segue a linha de relógio injetado da D-059 (a janela de timestamps do gateway RUM não mudou nesta fatia; a D-059 confirmada no repositório é a que trata a janela de 24 h/5 min com relógio injetado).
- **Falha primeiro:** a exportação de eliminações roda em transação nova logo após o snapshot; se falhar, o manifesto não é publicado e o gate não chama `migrate`. Em banco legado 0.4.2 sem `app.erasure_registry`, o backfill lê `app.operation`/`app.domain_event` na nova transação e usa `sequence`/`erasureSequence` 0. O lote é reenviado a cada ciclo do timer como objeto novo, mesmo sem novidade, com `coverageAt` novo e a mesma `sequence`.
- **Backup local:** mesmo formato do backup externo (dump e baseline cifrados com `age`, manifesto claro assinado Ed25519), em diretório `0700`/`umask 077`, temporários `0700` limpos em sucesso/erro/sinal com varredura inicial de resíduos, e retenção local padrão de 7 dias. O `pre-migration` é protegido pelo timer até o deploy validado e a observação encerrada (`pre-migration-state.json`), mantendo e alertando mesmo vencido. R2, GFS e envio remoto ficam para a P3q; esta fatia não os implementa.
- **Decisões da coordenação:** D-039, D-045, D-046, D-051 e D-053 são decisões da orquestração privada e não ficam versionadas; D-057 (Alfredo assina cada release com chave fora do GitHub; a VPS só instala release assinada) pertence à P3u, não à P3p. A D-059 é a única registrada no repositório e foi aplicada como precedente de relógio injetado; a interpretação confirmada da falha de exportação é que ela impede o manifesto e o `migrate` (spec 004, §8.1/T13).
- **Rodada 1 de revisão (P3p):** a exportação só se torna válida com um destino durável (`write`/`read`) relido e verificado antes do manifesto, inclusive local; CLI e gate recusam ausência de destino. O provisionamento passa a conceder ao `portfolio_backup` somente a leitura documentada sobre objetos existentes (`backup-access.sql`), para o backup pré-migration funcionar num banco 0.4.2 antes do `grants.sql` sem enfraquecer privilégios futuros; o gate trata schema `drizzle` sem registros como banco vazio e o hash de migrations sem linhas é determinístico. O CLI é empacotado sem `@portfolio/db` em runtime (segue `exports`/`files`/`dist` da P3k). Concorrência local usa uma trava exclusiva explícita; `SIGHUP`/`SIGTERM`/`SIGINT` limpam temporários e o prune remove/alerta resíduos de `SIGKILL`; o histórico de chaves públicas é indexado por `keyRef`; a retenção exige `deployValidated` e `observationClosed` (cada um só cobre seu lado); falhas de retenção saem com código diferente de zero; o gate rejeita `kind` diferente de `pre-migration`; o timer systemd e o comando de marcação foram versionados.
- **Rodada 2 de revisão (P3p):** a liveness da trava deixou de depender de `kill(pid, 0)` no namespace local: o lock é um diretório criado atomicamente com `owner.json` atômico e um socket Unix de posse, consultado via `/proc/self/fd` para suportar paths longos e recuperação entre contêineres/host (PID 1 morto ou systemd não bloqueiam; holder ativo em outro namespace continua recusado). A reivindicação é serializada por `.operation.reclaim`, com `rename` atômico e corrida de barreira provando um só vencedor. Estado do pré-migration grava temporário no `.tmp` do pai e renomeia; marcação/prune ignoram e limpam temporários antigos no conjunto, e a remoção de backup é atômica para `.tmp/removing-*`. O destino de eliminações precisa devolver exatamente o envelope assinado exportado; outro envelope válido falha antes do manifesto. A primeira migration que commita o Drizzle antes de `grants.sql` falha com orientação de repetir `db:provision-roles` e se recupera ao re-provisionar; tabela de migrations ilegível falha fechado, sem declarar banco vazio. O sinal do CLI espera o encerramento do `pg_dump` (incluindo SIGKILL de filho que ignora SIGTERM) antes de sair. O teste de deploy usa apenas o checkout próprio e o sandbox temporário. (A unit systemd/contêiner one-shot foi transferida para a P3m na rodada 3.)
- **Rodada 3 de revisão (P3p):** `infra/systemd` e o timer de retenção local pertencem à P3m, não à P3p: a P3p entrega a biblioteca, os CLIs e a retenção local, e o timer em contêiner one-shot na rede do PostgreSQL (sem publicar porta/host→contêiner) fica registrado como requisito obrigatório da P3m. A liveness da trava só aceita `ECONNREFUSED` como prova de abandono; timeout, `EACCES` e outros erros recusam a operação, ausência (`ENOENT`) é tratada à parte, a reivindicação verifica identidade/token e o `release` só remove a própria trava pelo token. A remoção de backup guarda o restante parcial em `.tmp` para o ciclo seguinte (nunca devolve conjunto inválido ao diretório final). `createLocalBackup` exporta eliminações em transação nova após o snapshot, provado com inserção intermediária; o fixture legado 0.4.2 inclui `pgboss` real sem `grants.sql`; arquivos e diretórios do backup e do destino de eliminações passam por `fsync` antes de `migrate`, com ordem e falha injetada comprovadas.
- **Rodada 4 de revisão (P3p):** removido o teste de fronteira que lia changeset e proibia `infra/systemd` (quebrava o PR de versão que consome changesets e a P3m); a fronteira P3p/P3m fica registrada em guias/spec/PR, e a P3m pode criar `infra/systemd` sem quebrar a suíte. Trava antiga sem dono ou com `owner.json` vazio é recuperada quando o socket não tem listener (`ECONNREFUSED`); `owner.json` passa por `fsync` antes de visível; o CLI mostra a causa específica de falhas seguras e o guia traz o roteiro de recuperação. `release` renomeia a trava antes de fechar o socket, e a prova de não sobreposição passou a usar 200 rodadas de barreira com quatro processos separados. `createLocalBackup` bloqueia o manifesto para relógio que recua na exportação e para ciphertext adulterado no temporário antes do `rename`. `aicontext/seguranca.md` registra que `db:provision-roles` também concede a leitura documentada ao `portfolio_backup` via `backup-access.sql` antes do `grants.sql`.

## 2026-12-23 — Web com adapter Node e socket comum (Spec 004, P3h)

- **Socket Unix comum:** a remoção de socket órfão, o `bind` sem sobrescrever socket vivo e o `chmod 0660` saíram da API para [`@portfolio/unix-socket`](../packages/unix-socket/src/index.ts), pacote sem dependências usado pela API e pela web (e depois pelo gateway RUM). `@portfolio/runtime-config` ficou restrito à validação de ambiente, sem operação de filesystem/rede nem dependência de Fastify ou da web; a API mantém o mesmo comportamento e as mensagens citam a variável do serviço.
- **Teto e sinais da web:** `SHUTDOWN_TIMEOUT_MS` da web fica entre 3000 e 4000 ms (padrão 4000), e `SIGTERM`/`SIGINT` repetidos não reabrem a drenagem.

## 2026-12-23 — Registro de eliminações (Spec 004, P3e)

- **Gatilho adiado em vez de porta no caso de uso:** o registro reflete o estado da operação, sem regra de negócio nova. O gatilho alcança todo escritor de `app.operation`, inclusive a versão anterior durante a sobreposição de slots ou depois de um rollback, quando o backfill já não roda. Também é a forma de tomar a trava depois da conclusão do job, no commit. O custo é uma regra fora do TypeScript: o Drizzle não a conhece, e quem a protege são o `db:check`, o CA22 e os testes de integração.
- **Recuperar em vez de impedir:** o pg-boss conclui o job quando a devolução falha no fim da drenagem, e isso não é configurável. O worker recupera os pedidos `pending` sem job. `contact.notify` ficou para a P3g, que resolveu o caso com `perJobResults` (D-044).
- **Esgotamento marcado em `app.operation.exhausted_at`:** a alternativa era guardar a dead-letter por 10 anos, mas a regra dependeria da retenção de uma fila, e concluir ou apagar a cópia faria o pedido voltar sozinho. A coluna não é um estado novo: 8.1 mantém `pending`, que a restauração aplica. Quem marca é a reconciliação, porque a expiração e a queda do processo também esgotam o job, sem passar pelo handler.
- **Migration com `lock_timeout` de 3 s:** a 0002 altera `app.operation`, e os envios entram na fila atrás dela. Falhar e repetir custa menos que parar os envios por uma transação presa.
- **Pendência para a P3r:** em 6.4 da [spec 004](../specs/004-infraestrutura.md) (as da P3f e da P3g estão concluídas).

## 2026-12-23 — Limite de envios compartilhado (Spec 004, D-032, P3d)

- **Incremento em um comando:** `insert ... on conflict do update` conta e devolve o total. Ler e depois gravar deixaria envios simultâneos passarem do limite, como o teste com barreira demonstra.
- **Relógio do banco:** a janela usa `now()` do PostgreSQL, o único relógio comum aos slots.
- **Limpeza na API:** só ela usa a tabela. No worker, a limpeza daria a outro processo acesso à tabela e dependeria do agendamento por minuto do pg-boss.
- **Resposta `503`:** é o código que o contrato do envio já prevê para indisponibilidade. Vale também para o envio sem endereço de cliente, que é falha do proxy, não do cliente.
- **`preview` exige o segredo:** a D-032 permite memória só em `development` e `isolated`.

## 2026-12-23 — Telemetria dos servidores (Spec 004, D-044, P3g)

- **Lista do que sai, não do que é proibido:** bloquear chaves conhecidas deixaria passar qualquer campo novo. A lista única vale para spans, métricas e logs.
- **Corpo do log exportado é o evento:** padrões reconhecem IP e e-mail, mas não um nome próprio. A mensagem, que é texto livre, fica só no stdout.
- **Amostragem decidida pela API:** seguir a flag ou o trace ID do cliente deixaria um anônimo forçar ou impedir a exportação.
- **Prazo próprio no envio final:** o exporter OTLP só interrompe conexão ociosa. Um coletor que responde aos poucos prendia o encerramento até o temporizador forçado.
- **`perJobResults` para não perder jobs na drenagem:** uma rotina de recuperação própria resolveria `contact.notify`, mas faria o mesmo esforço e deixaria o mesmo risco em `operations.purge`; com `perJobResults`, a falha de devolução vira retentativa no pg-boss em qualquer fila. A recuperação de eliminações continua para os jobs que a versão anterior já concluiu sem executar.
- **Esgotamento medido no ciclo de recuperação:** a gauge `portfolio.erasure.exhausted_pending` é atualizada na mesma transação que marca e conta os pedidos, sem IDs, para o alerta não depender de consultar operações no SigNoz.

## 2026-12-23 — Gateway RUM (Spec 004, P3i)

- **Parser HTTP próprio sobre `net.Server`:** o gateway é uma entrada pública anônima; usar `node:http` deixaria smuggling de corpo excedente e pipelining dependerem do parser do Node. O parser mínimo sobre o socket Unix limita cabeçalhos/linhas, rejeita duplicados, `Content-Length`+`Transfer-Encoding`, chaves fora do envelope e restos além do corpo declarado, aplica prazos totais de cabeçalho/corpo sem reset por byte e fecha com resposta genérica, sem conteúdo ecoado. O custo é manter esse parser coberto por testes de bytes crus.
- **Reconstrução em vez de repasse:** o payload ao coletor é montado só com os campos fechados que passaram pela validação; qualquer campo estrutural extra, atributo desconhecido, valor fora da faixa, PII/IP/cookie ou campo reservado recebido é descartado antes de sair. `deployment.environment` recebido é removido/substituído pelo ambiente efetivo da regra única e contado em `portfolio.rum.deployment_environment_replaced`; nunca é ecoado/logado/exportado. O navegador não precisa conhecer o ambiente.
- **Amostragem no gateway:** o navegador não conhece `RUM_SAMPLE_RATIO`; a decisão é tomada por lote, depois da validação, para que um lote inválido ainda receba `400` e um lote válido descartado receba `200` sem sair para o coletor.
- **Coletor sem fila:** cada lote válido faz um único `POST` ao coletor com prazo de 1 s, sem seguir redirecionamento, sem repassar cabeçalhos do cliente e com limite de encaminhamentos simultâneos; falha vira `503` e não retém a conexão nem afeta os healthchecks. O corpo da resposta do coletor é descartado sem leitura.
- **Teto e drenagem:** `SHUTDOWN_TIMEOUT_MS` do gateway fica em 3000–4000 ms (padrão 4000), na faixa da web/API; sinais persistentes/idempotentes são registrados antes do bind, conexões ociosas ou com cabeçalho não aceito fecham, e requisições aceitas com corpo em curso, cabeçalho aceito ou encaminhamento concluem até o teto (com a conexão recusada na drenagem, sem prometer `ready` 503 nela). O limite por cliente e o teto de borda continuam no Nginx (P3n); o gateway não vê IP nem o registra. Acima do limite de conexões, responde `503` curto com prazo de 250 ms e destrói o socket sem conta-lo como conexão aceita.
- **Contingência:** `RUM_VERSION_ALLOWLIST` opcional no inventário 6.1 aceita pares `version:SHA` validados sem ecoar valores (além de `extraVersionPairs` no configurador), mantendo o par local e recusando combinações cruzadas; a ligação do passo operacional de ativação/remoção na aposentadoria fica para a operação de borda/promoção.
- **Janela de timestamps (D-059):** `startTimeUnixNano`/`endTimeUnixNano` ficam entre 24 h no passado e 5 min no futuro em relação a um relógio injetado (`RUM_TIMESTAMP_PAST_WINDOW_MS`/`RUM_TIMESTAMP_FUTURE_WINDOW_MS`), com fim >= início; fora disso o lote inteiro recebe `400` genérico, sem exportar/ecoar/logar. `0` e uint64 máximo são recusados.
- **Bordas de transporte:** um BOM UTF-8 inicial é recusado com `400` genérico antes do parse; método válido diferente de `POST` (incluindo minúsculo e longo) recebe `405 Allow: POST`; `Content-Length` decimal acima do teto recebe `413` mesmo com muitos dígitos; cabeçalhos automáticos descartados não ASCII ou repetidos são ignorados sem erro, mantendo rigor em framing, `Host`, `Origin` e `Content-Type`; o span HTTP do gateway usa o início real da requisição e o fim pelo relógio monotônico, alinhado à métrica mesmo com salto do relógio de parede, e o log local e o exportado carregam `trace_id`/`span_id` desse span.

## 2026-12-22 — D-040: biblioteca Morpheus

O proprietário aprovou a decisão D-040: a biblioteca de aparência passou a se chamar Morpheus, sem aliases nem período de coexistência. O [repositório](https://github.com/alfredo-petri/morpheus) está em `alfredo-petri/morpheus` (o endereço anterior só redireciona), a tag anotada `v0.6.0` aponta para o commit `fa144648399f70d6c5de0fd4435c592c51547b8e`, o pacote é `@alfredo-petri/morpheus`, o servidor documental é `morpheus-docs` e as URIs usam `morpheus://`.

| Decisão | Alternativa avaliada | Impacto |
| --- | --- | --- |
| Adotar Morpheus sem aliases e fixar o leitor documental do Portfolio na v0.6.0 pelo SHA do commit | Manter o nome anterior ou aceitar aliases | Renomear `morpheusReader`, `MORPHEUS_DIR`, `.cache/morpheus`, mensagens e referências vigentes. O Portfolio consome apenas o leitor documental e a skill; `docs:check` passa a executar a suíte completa da v0.6.0. Registros históricos preservam os nomes e SHAs da época. |

## 2026-12-22 — Travas do owner único (Spec 004, P2-OP-02)

A coordenação substituiu o `FOR UPDATE` na organização por `FOR NO KEY UPDATE` no bootstrap e na revogação. O modo anterior conflita com o `FOR KEY SHARE` das chaves estrangeiras: uma autorização com a concessão travada que ainda grava auditoria entrava em deadlock com a revogação, reproduzido em teste.

| Decisão | Alternativa avaliada | Impacto |
| --- | --- | --- |
| `FOR NO KEY UPDATE` no bootstrap e na revogação | Manter `FOR UPDATE` e travar a organização com `FOR KEY SHARE` antes de cada autorização | Bootstrap e revogação continuam serializados entre si, sem consulta extra por autorização nem `UPDATE` em `app.organization` para o papel que só autoriza. Exige respeitar o [limite das travas](seguranca.md). |

## 2026-12-22 — Fechamento da P2 (Spec 003)

- Eliminação administrativa: falha inesperada na transação responde `500 internal_error` (não `503`), com `Cache-Control: no-store` e sem efeito.
- Bootstrap concorrente: a linha da organização é travada com `FOR UPDATE` antes de procurar concessão ativa, mantendo uma única concessão `owner` ativa. O modo passou a `FOR NO KEY UPDATE` na [P3](#2026-12-22--travas-do-owner-único-spec-004-p2-op-02).
- Notificação concorrente com eliminação: a transação que registra a notificação e conclui o job relê a mensagem com `FOR SHARE`; eliminada ou ausente, conclui o job sem gravar `contact_notification`.
- Métricas de fila: escolher o snapshot mais recente de `getQueueStats` por `capturedOn`, sem assumir `stats.at(-1)` como o mais novo.
- Dependências: uma versão de produto e um TypeScript em todo o workspace; OpenTelemetry em `@opentelemetry/sdk-trace@3.2.0` com `api@1.10.0` e peers alinhados.

## 2026-12-21 — Bootstrap e múltiplas concessões (Spec 003)

- `PORTFOLIO_ORGANIZATION_ID` é obrigatório e validado (UUID) no bootstrap, o mesmo ID da API; falhar antes de gravar. Repetir o bootstrap com o mesmo ID é idempotente.
- Várias concessões ativas: cada uma autoriza sozinha ação e idioma, sem cruzar atributos; revogadas e expiradas são ignoradas, os idiomas são a união e a concessão autora é escolhida deterministicamente (papel e depois id).

## 2026-12-20 — API, autorização e worker (Spec 003)

Escolhas aprovadas para a primeira fatia da API, a partir do módulo de contato. Detalhes e critérios na [Spec 003](../specs/003-api-worker.md).

| Decisão | Alternativa avaliada | Impacto |
| --- | --- | --- |
| GitHub OAuth com cadastro fechado | E-mail e senha, link mágico, passkey | Sem envio de e-mail nem senhas; exige app OAuth e callback público na P3 |
| Organização e concessões em tabelas próprias | Plugin `organization` do Better Auth | Pertencer não concede; adotar o plugin depois exige migração |
| PostgreSQL 18 fixado por digest | PostgreSQL 17 | Uma major em local, CI, backup e VPS |
| Contato sem provedor de notificação | Provedor transacional ou SMTP | Nenhuma PII em terceiros; mensagens lidas na administração |
| Limite em memória: 5 envios/10 min por cliente | Contador no PostgreSQL ou captcha | Vale para uma instância; `trustProxy` definido na P3. Substituído pelo [limite compartilhado](#2026-12-23--limite-de-envios-compartilhado-spec-004-d-032-p3d) |
| Eliminação assíncrona com escopo por idioma; `locale`, `trim` e recusa de campo extra no contrato do contato | Arquivamento agendado ou adiar a prova de revogação | Prova revalidação e revogação na execução |
| Operações de envio apagadas em 24 h e na eliminação | Sem prazo | Menos dados pessoais guardados; replay só dentro da janela |
| Cinco pacotes por contexto (`@portfolio/*`) | Um pacote central | Regra de imports verificável entre domínio e infraestrutura |
| Códigos de erro estáveis, localização no consumidor | Texto localizado na API | Um catálogo por interface |
| Versão única de produto | Versão por app | Uma nota e um número por entrega |
| Estado, evento e job na mesma transação, sem relay | Relay de outbox ou só job | Sem processo extra; o histórico persiste além da retenção da fila |

## 2026-12-20 — Emenda 2.0 e transição

O portfólio passou a incluir CMS multilíngue, colaboradores, personalização, agentes e operação própria. A versão anterior da constituição descrevia apenas um site público. A emenda aprovada mantém contratos, tipagem, acessibilidade, privacidade e aprovações; substitui as escolhas abaixo. Para consultar o bootstrap original, use o histórico Git até `418fcaa`.

| Decisão | Alternativa avaliada | Impacto |
| --- | --- | --- |
| Astro com ilhas React + Fastify e worker | Next.js completo ou dois frameworks de páginas | Conteúdo majoritariamente estático e administração independente; migrar roteamento, fontes, imagens, lint e tema. |
| PostgreSQL, Drizzle, Tiptap JSONB | MDX no Git como fonte editorial | Publicação sem rebuild, tradução e revisão transacionais. Blocos interativos cadastrados em código. |
| pg-boss | Adicionar Redis e BullMQ de saída | Menos serviços; reavaliar cache distribuído, limites e filas com métricas de carga. |
| Inglês padrão e pt-BR secundário | Ordem inversa | Localizar URLs e migrar referências anteriores explicitamente. |
| VPS Docker + Nginx + SigNoz | Hospedagem gerenciada | Controle de entrega e telemetria; manutenção, certificados, restauração e capacidade passam a ser responsabilidade do operador. |
| Better Auth e políticas contextuais | Perfix | Autoria, idioma e aprovação dependem do recurso. Perfix estava `UNLICENSED` na avaliação. |
| AI SDK e módulos selecionados de Integrações | Transplantar a central | Evitar vínculos com Next e Mongoose; propor adapters reutilizáveis quando validados. |
| Bibliotecas MIT em repositórios próprios | Submodules e cópia de fontes | Consumo por tag com pnpm e compatibilidade independente. Reutilizar o leitor do Morphic em vez de manter três servidores iguais. |
| DDD + SDD + TDD e Changesets | Plano informal e notas apenas por commits | Aprovar contratos, validar comportamento e registrar versões. Build e E2E completos migram do pre-push para CI. |

O novo guia de infraestrutura substitui o checklist histórico. Ele não atesta migração de DNS, emissão de certificados ou funcionamento em produção.

## 2026-12-20 — Web em Astro e exceções transitórias até a P3

A [spec 002](../specs/002-web-astro.md) foi aprovada com todas as recomendações. Enquanto a hospedagem continuar na Vercel (plano Hobby), duas exceções à constituição valem **somente até a entrega da P3** (containers, telemetria e entrega). A P3 precisa encerrá-las e atualizar este registro.

| Exceção | Regra afetada | Motivo | Encerramento |
| --- | --- | --- | --- |
| E2E sobre `astro preview`; a Vercel reconstrói a `main` em vez de promover o artefato validado; bloqueio de merge por convenção e revisão, sem proteção de branch | Constituição VIII e [releases](releases.md), item 2 | Não há imagem de release antes da P3, e o repositório privado sem plano pago não tem proteção de branch | Imagem testada e promovida pelo digest, com CI bloqueando a promoção |
| Web sem Web Vitals reais nem erros JS exportados; apenas versão e SHA no HTML e medição de laboratório | Constituição VII e [observabilidade](observabilidade.md) | Não há coletor antes da P3 | Exportação OTLP para o SigNoz |

Os redirecionamentos antigos usam `redirects` do `vercel.json` sem `trailingSlash`, em regras ordenadas, com 307 no 0.3.0. A reversão de produção usa o Instant Rollback com os passos da spec, que incluem desfazer o rollback para reativar a publicação automática.

### Ferramentas da web (0.3.0)

| Escolha | Motivo |
| --- | --- |
| TypeScript `~6.0.3` em todo o workspace | `typescript-eslint` aceita até `<6.1.0` e `@astrojs/check` até a 6; a 7 fica para quando ambos a suportarem |
| ESLint 10 com `eslint-plugin-astro` 3 e `eslint-plugin-jsx-a11y` 6.10 | O ESLint 9 saiu de suporte. O `jsx-a11y` ainda declara peer até a 9, mas o `eslint-plugin-astro` 3 o suporta oficialmente com o ESLint 10; o aviso de peer é aceito |
| `exactOptionalPropertyTypes: false` sobre o preset `strictest` do Astro | Os componentes gerados pelo shadcn/ui não compilam com a opção; o restante do preset continua |
| Geist auto-hospedada com `font-display: optional` e pré-carga | O protótipo declarava `--font-sans` circular e renderizava em fonte serifada; a troca tardia de fonte causava CLS acima de 0 |
| Vitest com `--no-experimental-webstorage` | O `localStorage` global do Node 26 escondia o do Happy DOM |

## 2026-12-21 — Revisão da P1 na web

- **Foco acessível:** controles e itens do menu de tema usam contorno de 2px em `--foreground` (`outline`, não anel ciano) porque `--ring` tem cerca de 2,4:1 no tema claro. Nenhum valor de token mudou. O item do menu usa contorno interno e mantém o ícone de seleção separado; o botão não anima o contorno. Coberto por teste de navegador que mede o contorno renderizado com Tab e setas nos dois temas.
- **Preferências (D-029):** escolhas de idioma e tema e as preferências do sistema são preservadas; o contraste e o foco acessível valem em qualquer configuração. Sem preferência salva, tema segue o sistema e o idioma segue a URL.
- **`smoke:redirects`:** argumentos são validados estritamente; `--expect-sha` sem valor, com SHA que não tenha 40 hexadecimais ou repetido encerra com erro, em vez de desligar a verificação do SHA em silêncio.
- **Changesets:** a política valida cada entrada contra os nomes reais dos pacotes `@portfolio/*` do workspace e exige bump efetivo e nota em todas. `release:version` agrega as notas de todos os pacotes do grupo `fixed`, em ordem de nome, sem duplicatas, sem placeholders do Changesets e preservando o histórico do `CHANGELOG.md` da raiz.
- **Lighthouse (Q11):** medição local de laboratório sobre o build de produção com Lighthouse 12.8.2 e HeadlessChrome 161, 100 de desempenho e 100 de acessibilidade em `/` e `/pt-br`. Antes de qualquer build de release ou produção com `WEB_RUM=true` (não só antes de ativá-la por padrão), repetir a medição com `WEB_RUM=true` sobre o build de produção servido por `astro preview`, registrando versão, ambiente, método e resultado no PR (desempenho/acessibilidade ≥95 e CLS de laboratório 0). Não substitui a revisão humana de CA-12 (leitor de tela e zoom de 200%).
- **`jsdom` no lockfile:** não é dependência declarada nem usada; permanece como peer opcional resolvido pelo `pnpm` no lockfile gerado antes da limpeza. Não editar o lockfile à mão; uma regeneração completa com `pnpm` pode removê-lo junto com outras resoluções órfãs.

- **Política de changesets (rodada 2):** o parser usa `@changesets/parse`, o mesmo do Changesets, então aceita e recusa a mesma sintaxe (chave com aspas simples ou dupla, aspas balanceadas, chaves únicas, tipos de bump reconhecidos). A política valida todo changeset adicionado ou modificado, inclusive renomeado, antes de dispensar mudanças só de documentação; documentação sem changeset continua aceita, e o fluxo de versão legítimo continua aceito. A validação roda na CI de produto em PR.
- **R20:** o `<meta name="version">` passou para o cabeçalho compartilhado, garantindo exatamente uma tag por página, inclusive na 404.

