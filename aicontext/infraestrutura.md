# Infraestrutura e operação

## Desenvolvimento atual

Usar Node 26 LTS, pnpm do manifesto e `pnpm install --frozen-lockfile`. `pnpm dev` sobe a web em `http://localhost:4321`. O [workspace](../pnpm-workspace.yaml) reserva `apps/*` e `packages/*`. Em `allowBuilds`, `sharp` (dependência do serviço de imagens do Astro, ainda sem uso, com binários pré-compilados), `esbuild` (transitivo do Vite/tsx, usa binário de plataforma já instalado) e `msw` (transitiva do Vitest e do CLI do shadcn; o build só instala um service worker de mocks) ficam sem script de instalação. Reavaliar ao trocar plataforma ou versão. O leitor local requer a [ferramenta compartilhada](../docs/mcp.md).

Para API e worker, `PORTFOLIO_DOCKER_CONTEXT=rootless packages/db/scripts/test-postgres.sh start` sobe o PostgreSQL 18 descartável e imprime a URL administrativa; configure `DATABASE_URL` e `TEST_DATABASE_URL` em `.env.local` (ignorado pelo Git). `pnpm db:migrate` aplica migrations e filas manualmente; `pnpm dev:api` e `pnpm dev:worker` iniciam os processos com recarga; `pnpm test:integration` exige `TEST_DATABASE_URL` e, para o CA22, Docker no contexto explícito (na CI o CA22 falha em vez de pular se o contexto/Docker faltar). O bootstrap da concessão `owner` é `pnpm --filter @portfolio/db bootstrap-owner` com `PORTFOLIO_ORGANIZATION_ID` e os argumentos `--email`, `--name` e `--organization-name`; repetir com o mesmo e-mail é idempotente. A CI de produto roda lint, formato, tipos, unitários, build e E2E no job `verify`, e migrations, `db:check`, integração e backup/restauração em PostgreSQL 18 no job `integration`.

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

Na P3, o backup diário cifrado no cliente vai para um bucket Cloudflare R2 exclusivo com prefixos `daily/`, `weekly/`, `monthly/`, `erasures/`, `config/` e `hold/`, com bucket locks por prefixo e lifecycle por idade para GFS 7/4/3 (cerca de 7, 28 e 92 dias; `erasures/` 100/101, sempre maiores que o backup mais longo; `hold/` protegido por regra de lock no prefixo, não por objeto), sem rotina própria de retenção. `daily/` guarda o último backup válido de cada dia UTC; `weekly/`/`monthly/` recebem o último backup bem-sucedido do período, com compensação no próximo sucesso, e cada cópia é autossuficiente (restaurável após `daily/` expirar). A VPS usa somente token Object Read & Write restrito ao bucket; a restauração usa Object Read only fornecido pelo proprietário; o token administrativo de locks/lifecycle fica com o proprietário fora da VPS. O registro externo `erasures/` é um lote cumulativo assinado (organização, ID e horário de eliminações e pedidos confirmados pendentes, sequência e cobertura), reenviado ao menos 1×/dia mesmo sem novidade, com lote vazio válido distinto de ausente e `erasureSequence` no manifesto de cada backup; a restauração usa o lote válido mais recente, reaplica pedidos pendentes diretamente sem depender de concessões (descartando jobs), roda as migrações necessárias, apaga sessões/verificações/tokens OAuth de `auth.account`, revoga concessões e falha fechada se o lote faltar/assinatura inválida/sequência menor/cobertura atrasada (inclusive para `hold/`, salvo confirmação auditada do proprietário em perda total). Um pacote cifrado de configuração/segredos versionado é enviado a cada mudança. Jobs do host rodam em contêineres de execução única nas redes necessárias. Traces, métricas e logs vão ao SigNoz (retenção 7/30/14 dias; logs via caminho único com allowlist/redação antes de sair do processo e cópia local Docker com rotação); o `error_log` do Nginx segue sanitizado localmente. ACL de acesso `--x` e ACL padrão `rw-` via `systemd-tmpfiles.d` (worker Nginx conecta sem criar/remover/renomear), regras de firewall versionadas carregadas no boot antes do stack e administração do SigNoz por socket Unix restrito/SSH ou `docker exec`, nunca por IP.

O checklist histórico de DNS e storage documentou provisionamento anterior, não a disponibilidade atual. Não há stack Docker do portfólio implantada por esta entrega.

## Checklist antes de migrar o domínio

1. Confirmar qual daemon Docker sobreviverá à reinicialização, acesso do operador, capacidade e portas livres. Na última inspeção, Nginx, Docker e renovação do Certbot estavam ativos; a API Docker do usuário não pôde ser consultada. Não alterar os outros sites.
2. Preparar variáveis e [mídia](integracoes/storage.md), persistência de banco, backups e restauração ensaiada. Subir o digest aprovado e validar readiness, idiomas, estáticos, proxy, autenticação e telemetria.
3. Criar virtual host próprio para `alfredopetri.dev.br` e `www`, validar configuração Nginx, certificado e redirecionamento de `www` ao domínio principal. Conferir registros DNS sem substituir registros de e-mail.
4. Só efetuar a mudança aprovada após validar o novo destino. Testar HTTPS e renovação, registrar DNS anterior e [procedimento de rollback](releases.md). Falha: restaurar o destino anterior e revalidar. Não declarar migração concluída a partir de um checklist antigo.
