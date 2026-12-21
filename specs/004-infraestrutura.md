# 004 — Infraestrutura, containers, entrega e operação

**Proposta em 2026-12-21, não aprovada.** Esta spec documenta a etapa P3 da [sequência da fundação](001-foundation.md#sequência-após-a-entrega): containers, Compose, CI de entrega, GHCR privado, migrações explícitas, backups, telemetria SigNoz, corte do proxy e reversão. Nenhuma implementação, publicação de imagem, alteração de VPS, Nginx, DNS, TLS ou serviço externo é autorizada por esta proposta.

**Dependências e bloqueio de implementação.** A implementação só começa depois de P1 (`specs/002-web-astro.md`) e P2 (`specs/003-api-worker.md`) estarem integradas na `main` e com CI verde no SHA da `main`; a branch desta etapa deve ser rebaseada sobre essa `main`, reexecutar a suíte completa e manter apenas os arquivos da P3. Os arquivos 002/003 ainda não estão na `main` desta proposta; após a integração, seus links relativos passam a ser validados. Na base inspecionada, `main` está em `483c007` e ainda contém só a spec 001; 002 está no snapshot de `feat/web-astro` em `62fa560` e 003 no de `feat/api-worker` em `70d8416`. O restante é verificado novamente antes de agir.

**Autorizações.** A publicação de imagens no GHCR exige autorização prévia explícita do proprietário. Qualquer mudança em produção — instalar/atualizar o stack na VPS, aplicar migrations reais, publicar imagens usadas fora do ambiente isolado ou trocar o proxy do domínio — exige autorização explícita registrada, com escopo e SHA/digests. A validação isolada não depende de acesso a produção. Nesta etapa de especificação não houve acesso à VPS, Docker, segredos ou serviços externos.

## 1. Objetivo e escopo

**Inclui:** Dockerfiles multi-stage sem privilégios; Compose de desenvolvimento e produção; alternativa nativa com pnpm; workspace e scripts sem duplicação; workflow de CI de produto com imagens, E2E sobre a imagem de release, backup/restauração e telemetria; GHCR privado; versão única; promoção do mesmo digest testado; migrations explícitas com lock e prontidão; configuração de proxy confiável e IP real; cookies, `Origin` e CORS de produção; proteção de dados nos logs; captura de Web Vitals e erros JS no navegador; SigNoz self-hosted e retenção; vhost Nginx dedicado gerado das regras aprovadas; backup externo cifrado, restauração isolada, RPO/RTO propostos; corte e reversão do proxy para a Vercel; rollback de imagens e dados; encerramento das exceções P1 e das pendências P2.

**Exclui:** mudar DNS, certificados, configuração de outros sites ou o proxy atual antes de autorização; apagar ou despublicar o projeto/alias da Vercel; instalar ou configurar o SigNoz na VPS nesta proposta; implementar funcionalidades de P4–P6 (SSR de `/admin`, conteúdo, MCP remoto); criar segredos ou credenciais; publicar releases/tags/imagens antes da autorização; armazenar dados de produção em ambiente isolado.

## 2. Estado verificado e restrições preservadas

- O domínio canônico `https://alfredopetri.dev.br` e `www` são servidos pelo proxy Nginx atual da VPS para a Vercel até o corte autorizado. O TLS, a renovação Certbot, os demais virtual hosts e a configuração do Nginx do host permanecem intocados; a P3 só cria um vhost próprio adicional no momento autorizado.
- A Vercel e seu alias público continuam existindo como destino de reversão durante e depois do corte, até decisão explícita em contrário. Nenhum passo desta spec remove projeto, alias ou domínio da Vercel.
- A web continua estática por padrão (Q2 da P1). A API e o worker introduzidos pela P2 passam a ser implantados em produção pela primeira vez nesta etapa. O PostgreSQL 18 e o pg-boss substituem qualquer suposição de banco local/CI.
- Não há stack Docker do portfólio implantada. Na última inspeção, a API Docker do usuário não pôde ser consultada e a sobrevivência do daemon a reinicializações, arquitetura, capacidade, portas livres e estado real de Nginx/Certbot/DNS não estão confirmados. Esses dados são verificados por leitura antes da implementação e do corte, sem alterar nada.
- A web, a API e o worker compartilham a versão do produto na raiz; as bibliotecas públicas Morphic/Scriptum são dependências Git versionadas independentes e não entram nas imagens deste repositório.

## 3. Topologia, proxy e fronteira de rede

### 3.1 Origem única (recomendação padrão)

Um único domínio público, `https://alfredopetri.dev.br`, atende site, arquivos estáticos, API, autenticação e, no futuro, MCP e administração. `www.alfredopetri.dev.br` redireciona em 308 para o apex preservando caminho e query. Não há CORS entre site e API porque a origem do navegador é a mesma. A topologia alternativa com subdomínio separado de API fica rejeitada para a P3: exigiria cookies de domínio mais amplo, CORS com credenciais e mais superfície de erro; só seria aceita por spec aprovada com análise de segurança e migração.

```text
Internet :443
  └─ Nginx do host (TLS/Certbot existentes; vhost dedicado adicional)
       ├─ /            → 127.0.0.1:8080 container web estático (padrão)
       ├─ /v1/         → 127.0.0.1:3000 API
       ├─ /auth/       → 127.0.0.1:3000 API
       ├─ /rum/v1/traces → OTLP HTTP interno (POST same-origin, somente traces do navegador)
       └─ /mcp/        → reservado para P6; não exposto nesta etapa
  Redes Docker internas:
    web (estático; expõe só loopback do host via porta publicada em 127.0.0.1)
    api ↔ postgres, api ↔ coletor OTLP
    worker ↔ postgres, worker ↔ coletor OTLP
    job de migration (one-shot) ↔ postgres
    SigNoz (UI, coletor, ClickHouse) em rede interna própria, sem porta pública;
      UI acessível somente por túnel SSH/VPN ou rede administrativa
    Postgres, worker e coletores não publicam portas no host em produção
```

- Healthchecks `/health/live` e `/health/ready` não são roteados pelo vhost público; são consultados em loopback/rede interna pelo Compose e pelo operador. O smoke público usa `/`, `/pt-br`, cabeçalhos, redirecionamentos e uma requisição inválida sem efeito.
- O Nginx do host encerra TLS, rejeita métodos inesperados conforme rota, limita tamanho de corpo (contato ≤ 16 KiB; `/rum/` ≤ 64 KiB; limites validados em teste) e faz proxy apenas para os upstreams loopback. O coletor OTLP não escuta em interface pública; `/rum/` só aceita `POST` para ingestão de traces, remove `Cookie`, `Authorization`, `X-Forwarded-For` e `Referer` antes de encaminhar, e não expõe UI nem API administrativa do SigNoz.
- Outros sites do Nginx não são recarregados seletivamente por edição global; a mudança autorizada grava o arquivo do vhost dedicado, valida com `nginx -t` e faz `reload`. Qualquer conflito de `server_name`/listen detectado antes do corte interrompe o procedimento.

### 3.2 Proxy confiável, IP real, cookies e Origin

- **Proxy confiável:** o Fastify recebe uma lista exata de proxies confiáveis (padrão de produção: loopback `127.0.0.1/32` e `::1/128`, salto 1), nunca `trustProxy: true`, rede aberta ou salto ilimitado. O Nginx sobrescreve `X-Forwarded-For` com `$remote_addr`, define `X-Forwarded-Proto $scheme`, `X-Real-IP $remote_addr` e remove cabeçalhos equivalentes enviados pelo cliente. O Fastify só lê o encadeamento vindo de um peer da lista e usa o IP desse peer para o limitador; valor forjado de cliente não altera o limite nem aparece em logs.
- **Limite de envio da P2:** o limitador em memória por processo só é válido com uma réplica da API. A P3 fixa `API_REPLICAS=1` (rejeita valor maior) até uma spec aprovar limitador compartilhado ou roteamento por cliente; documenta que reinício zera contadores em memória e que reenvios idempotentes contam no limite.
- **Cookies:** Better Auth emite cookies host-only (sem `Domain`), `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/`, somente sobre HTTPS em produção. Sem cookies compartilhados entre subdomínios; nenhum conteúdo de cookie vai para logs, spans ou métricas. Sessão revogada continua valendo imediatamente na requisição seguinte (P2).
- **Origin/CORS/CSRF:** `WEB_ORIGINS` em produção é exatamente `https://alfredopetri.dev.br` (mais origens locais explícitas apenas em desenvolvimento/testes). Requisições administrativas que alteram estado continuam exigindo `Origin` da lista; `Origin: null`, origem ausente ou diferente recebe `403 origin_not_allowed` sem efeito. Não há CORS aberto para `/v1/admin/` nem `Access-Control-Allow-Origin: *` com credenciais; o navegador só chama a própria origem. Upload direto ao R2, quando existir, terá CORS próprio de bucket por caminho assinado, fora da origem da aplicação.
- **Proteção de dados nos logs:** Pino sem `req.body`, sem `Cookie`, `Authorization`, `Set-Cookie`, `X-Forwarded-For`, `X-Real-IP`, `remoteAddress`/`remotePort`; o processador OTel da P2 continua removendo endereços e PII. No vhost do portfólio o access log do Nginx fica desligado ou registra apenas método/status sem IP, query string, referer ou user-agent; `error_log` fica em nível `warn` sem linhas de requisição. Docker usa rotação de logs com limite de tamanho/arquivos e não grava segredos. Testes capturam logs de sucesso e erro para provar ausência de nome, e-mail, mensagem, IP, cookie e token.

### 3.3 Web estática e evolução

A web é servida como arquivos estáticos gerados por `apps/web` dentro de uma imagem de runtime estática sem Node (servidor não privilegiado fixado por digest). O servidor aplica cache imutável em assets com hash, cache curto em HTML, compressão, 404 bilíngue e cabeçalhos de segurança sem duplicar os da aplicação. Se uma etapa futura (`/admin`, prévias dinâmicas) exigir SSR, uma spec própria aprova o adapter Node da web e adiciona um serviço web Node com as mesmas regras de digest, usuário e rede; a topologia de origem única permanece.

## 4. Imagens, versão única e GHCR privado

### 4.1 Dockerfiles multi-stage

- Três imagens independentes: `ghcr.io/alfredo-petri/portfolio-web`, `ghcr.io/alfredo-petri/portfolio-api`, `ghcr.io/alfredo-petri/portfolio-worker`, privadas. Plataforma padrão `linux/amd64` apenas depois de confirmar a arquitetura da VPS; outra plataforma só por configuração validada.
- Estágios: `deps` com Node 26 LTS fixado por digest e pnpm do `packageManager`, instalação com `pnpm install --frozen-lockfile`; `build` compila TypeScript/web; estágio de dependências de produção via `pnpm deploy --filter <pacote> --prod` (ou equivalente com pnpm) inclui apenas dependências de runtime e os pacotes internos necessários; runtime Node 26 LTS slim fixado por digest para API/worker e runtime estático fixado por digest para web.
- Runtime: usuário e grupo sem privilégios (UID/GID 10001; web com usuário próprio não root), sem capability efetiva (`cap_drop: ALL`), `no-new-privileges`, filesystem raiz somente leitura com `tmpfs` mínimo, `init: true`, sem daemon Docker, sem shell de diagnóstico acessível por rede. API/worker não precisam de root para porta interna >1024. Segredos e configuração entram só por ambiente/arquivo montado em runtime, nunca em camadas, labels, build args ou cache.
- `.dockerignore` exclui `.git`, `node_modules`, `.env*`, `.next`, caches, relatórios, `test-results`, `.cache` e arquivos locais. Build não usa `npm`/`yarn` nem lockfile alternativo. Imagens levam OCI labels de versão, revisão (SHA) e fonte, SBOM e provenance gerados pelo buildx; varredura de vulnerabilidades fixa ferramenta e falha em vulnerabilidade alta/crítica corrigível. Nenhum segredo ou token é impresso em logs.
- **Migrations incluídas:** API e worker carregam `packages/db/migrations` e o pacote `@portfolio/db` no runtime, montados somente leitura, pois a prontidão da P2 lê os hashes no carregamento. Um teste de imagem confere que as migrations existem e que a falta delas produz recusa explícita, não início silencioso. O caminho de migração usa a mesma imagem/digest de API (ou job `migrate` derivado dela), nunca uma reconstrução.

### 4.2 Versão única, digests e promoção

- Uma versão de produto para web, API e worker, derivada do Changesets na raiz. CI testa que as três imagens do mesmo commit têm a mesma versão, mesmo SHA e migrações correspondentes; divergência falha o build. Nenhuma aplicação usa versão própria.
- O CI constrói uma vez por commit no `main` verde, gera o manifesto de release (`version`, `commit`, `createdAt`, os três `@sha256:` digests, hash das migrations e referência à execução CI) como artefato e registra no histórico de releases. Promoção de ambiente (isolado → produção) referencia os mesmos digests; nunca se reconstrói para promover. Tags mutáveis como `latest` não são usadas no deploy.
- O Compose de produção recebe os digests por variável/arquivo de release validado; tags são proibidas por teste. Rollback reutiliza o manifesto anterior.
- Publicação no GHCR: somente após autorização prévia; workflow usa `GITHUB_TOKEN` com `packages: write` e `contents: read`, pacote privado verificado (pull anônimo negado), credencial de pull na VPS com apenas `read:packages`, retenção padrão das últimas 5 versões (limite 3–20) incluindo o alvo de rollback. PRs constroem imagens somente em modo local/load, sem push nem login em registry.

## 5. Configuração, alternativas e limites (D-029)

Alternativas suportadas têm padrão justificado, validação Zod/checagem de implantação e limite explícito; configuração inválida falha antes de iniciar ou de trocar tráfego. O restante fica fixo (PostgreSQL 18 por digest, sem Redis, GHCR privado, origem única).

| Tema | Padrão justificado | Alternativa suportada e condição | Validação e limites |
| --- | --- | --- | --- |
| Execução local | Compose de desenvolvimento com Postgres 18 fixado e hot reload | Execução nativa com pnpm usando o mesmo Postgres externo local em loopback | Mesmos schemas de ambiente; nunca segredos de produção; portas só em loopback; `PORTFOLIO_DOCKER_CONTEXT` explícito como na P2 |
| Web | Estática em runtime não root | Node adapter somente por spec futura aprovada | Padrão `static`; valor desconhecido recusado; sem Node no runtime estático |
| Topologia | Origem única apex | Subdomínio de API rejeitado na P3 | `PUBLIC_ORIGIN` HTTPS único; `WEB_ORIGINS` exatos, sem `*`/HTTP em produção |
| Réplicas | API 1; worker concorrência 2 | Worker 1–4; API >1 bloqueada até limitador compartilhado | Inteiros; `API_REPLICAS=1` validado; pool total abaixo do `max_connections` reservado |
| Trust proxy | Loopback, 1 salto | Lista exata de CIDR do proxy quando o endereço mudar | Rejeita `true`, `0.0.0.0/0`, `*`, saltos >1 e listas vazias em produção |
| Cookies/Origin | Host-only, `Secure`, `HttpOnly`, `SameSite=Lax`; allowlist exata | Nenhuma origens cruzadas na P3; CORS do R2 separado | Rejeita `Domain`, `SameSite=None` ou origem fora da lista; `Origin: null` negado |
| Logs | Pino `info`; access log do portfólio desligado; rotação 10 MB × 5 | `debug` só em desenvolvimento/teste; outro tamanho limitado a 1–50 MB e 1–10 arquivos | `trace`/`debug` proibido em produção; redação não desativável |
| Otimização/entrega | OTLP habilitado para coletor interno; traces 100% até medir capacidade; RUM 100% | Amostragem de traces 0,01–1; RUM 0,1–1; desligar somente por flag explícita de contingência com alerta | Endpoint HTTPS/interno obrigatório em produção; redação sempre ativa; corpo RUM ≤ 64 KiB e limite de requisições por cliente no Nginx |
| Retenção SigNoz (proposta) | Traces 7 d; métricas 30 d; logs 14 d | Cada sinal 1–90 d dentro de orçamento de disco medido | Rejeita fora dos limites; alerta ao atingir 70/85% do disco e retenção forçada antes de encher |
| Backups | Diário `pg_dump -Fc`, 03:00 UTC; pré-migration obrigatório; 7 diários, 4 semanais, 3 mensais | Frequência 1–24 h; retenção configurável dentro de 7–90 diários; RPO/RTO propostos abaixo | Sem destino externo ou chave de cifra em produção, a configuração falha; backup falho/atrasado gera alerta |
| Recursos | Limites conservadores revisados após medição; headroom mínimo de disco | Ajuste após ensaio isolado com evidência de CPU/RAM/disco | Não iniciar acima do orçamento do host; valores finais dependem de capacidade confirmada (seção 11) |
| Releases | Retenção de 5 versões no GHCR | 3–20 versões | Sempre preservar o release anterior e o alvo de rollback |

## 6. Banco, migrações explícitas, prontidão e pendências P2

- **Aplicação das migrations:** somente `pnpm db:migrate` (imagem/job one-shot com o mesmo digest da release) aplica Drizzle, schema `pgboss` e reconciliação de filas/agendamento, sob advisory lock no PostgreSQL; executar duas vezes ou duas instâncias concorrentes não duplica schema, fila nem efeito e a segunda espera/termina sem erro. API e worker iniciam com `migrate: false`, nunca criam filas nem migram. Antes de migrar em produção, um backup externo é concluído e verificado; falha do backup ou da migration aborta a troca de tráfego.
- **Prontidão:** `/health/ready` só responde 200 com banco acessível, migrations no hash esperado e todas as filas presentes, dentro do prazo definido na P2; caso contrário 503 com corpo `{ status, version }` sem detalhes sensíveis. Um processo novo não fica pronto se o banco estiver atrás. O healthcheck do Compose usa isso e não substitui a validação explícita da migration. Migrações seguem expandir → migrar dados → contrair em releases distintos; nunca se remove coluna ainda lida pela versão anterior.
- **Encerramento do pendente de migrations na imagem:** confirmado por teste de imagem que `packages/db/migrations` está presente em API/worker e no job de migração; o carregamento atual permanece, sem fallback silencioso.
- **Encerramento das costuras de teste da P2:** `decorateJobs` e `afterNotificationRecord` deixam o caminho de produção; variantes de composição para teste ficam em módulo/fixture de teste ou são selecionadas apenas por fábrica de teste compilada fora do entrypoint de runtime. Teste de imagem/bundle confirma que o entrypoint de produção não aceita variável de ambiente que injete essas costuras.
- **Encerramento do limite de confiança de proxy e CORS/cookies:** seção 3.2, com `trustProxy` validado na inicialização e testes de IP real; domínio público, `BETTER_AUTH_URL=https://alfredopetri.dev.br`, cookies e `Origin` de produção definidos fora do repositório e validados sem logar valores.
- **Limite conhecido mantido:** a API em memória da P2 não compartilha contadores entre processos nem sobrevive a reinícios; a P3 mantém uma réplica e registra a limitação. Não se introduz Redis.

## 7. CI, entrega e encerramento das exceções P1

### 7.1 CI de produto e imagem

Sobre a CI da P1/P2, a CI de produto passa a construir as três imagens no commit e no PR (sem push), subir o Compose de produção isolado com os digests recém-construídos, aplicar migrations em banco vazio e em banco já migrado, rodar testes de integração/contrato, E2E Playwright sobre a imagem de release (não `astro preview`), provas de proxy/IP/cookies/logs, backup/restauração sintéticos, restauração isolada, bloqueio do coletor e verificação de telemetria com coletor de teste. Job de verificação de release confere versão única, `changeset:check`, lockfile congelado, SBOM/provenance e ausência de segredos. A CI do PR não publica imagem nem toca produção. Falha em qualquer check bloqueia merge e promoção; com repositório privado sem proteção de branch, a promoção verifica explicitamente o status verde da CI no SHA do merge e nunca promove commit sem essa evidência.

### 7.2 Publicação, promoção e deploy

- Após autorização prévia, push na `main` verde publica as três imagens privadas, associa tag imutável de versão, GitHub Release e manifesto com digests; releases são serializadas (concorrência exclusiva, sem commits recursivos e Changesets consumido uma vez). O PR de versão continua exigindo revisão humana.
- A validação isolada roda sobre os mesmos digests em projeto/redes/volumes/portas e banco próprios, com dados sintéticos, sem credenciais de produção. Evidências ficam vinculadas ao SHA/digests (CI e registro de ensaio).
- Produção: deploy inicial e qualquer troca de tráfego manual exigem autorização explícita. Depois de fluxo de produção autorizado e validado, o deploy pode ser automático a partir da `main` verde, usando o mesmo digest do manifesto, nunca reconstruindo. Concorrência de deploy é exclusiva; migrations rodam uma vez com lock, backup prévio e prontidão antes de apontar/recarregar o proxy.
- O release workflow só cria tag/publica GitHub Release/GHCR quando o portão de autorização estiver habilitado pelo proprietário; antes disso, `changesets/action` continua apenas abrindo/atualizando o PR de versão.

### 7.3 Exceções P1 encerradas nesta etapa

| Exceção | Estado anterior | Encerramento na P3 e evidência |
| --- | --- | --- |
| Q6(i) E2E sobre `astro preview` | Válida só até a P3 | Playwright roda contra containers da release (web estático + API + worker + Postgres) no Compose e na CI; nenhum `astro preview` na validação de release |
| Q6(ii) Vercel reconstrói em vez de promover | Exceção de promoção | Produção passa a receber o mesmo digest validado; workflow de deploy não reconstrói nem publica HTML reconstruído; SHA/versão expostos conferem com o manifesto |
| Q6(iii) merge sem bloqueio de CI | Convenção de branch privada | Promoção condicionada a CI verde no SHA; deploy recusa manifesto cuja execução CI não seja verde; se o GitHub não oferecer proteção, a checagem é feita no próprio workflow e registrada na evidência |
| Q12 Telemetria só de laboratório | Exceção à Constituição VII até a P3 | Web Vitals reais (LCP, INP, CLS), erros JS, requisição/rota normalizada e versão no navegador exportados para SigNoz via `/rum/`; Lighthouse/CI continuam como evidência de laboratório |

## 8. Backups, restauração, RPO/RTO e rollback

### 8.1 Backup externo

- Job agendado no host (systemd timer ou cron do operador, fora do processo da aplicação) executa `pg_dump -Fc` com o binário PostgreSQL 18 da imagem fixada por digest, contra o PostgreSQL de produção sem parar o serviço. Executa também obrigatoriamente antes de toda migration e sob demanda antes de operação destrutiva.
- O dump é cifrado no cliente antes de sair da VPS (chave pública/idade ou GPG; chave privada de restauração guardada fora do host e fora do Git) e enviado a bucket/prefixo separado em armazenamento externo S3-compatível (recomendado Cloudflare R2, provedor já usado para mídia, com credencial de escrita mínima e credencial de leitura/restauração distinta). Nenhuma credencial aparece em logs, nomes de arquivo ou repositório. Retenção padrão 7 diários, 4 semanais, 3 mensais configurável dentro dos limites; falha, atraso acima do RPO, tamanho anômalo ou ausência de checksum geram alerta no SigNoz/canal definido.
- **RPO proposto: 24 horas** para perda total do host, reduzido pelo backup manual/pré-migration. **RTO proposto: 4 horas** para reconstrução em host/VPS disponível. São propostas sujeitas à aceitação do proprietário e revisão após ensaio cronometrado; se a capacidade ou o custo não permitirem, a frequência/RPO é ajustada antes do corte, sem prometer recuperação não ensaiada.

### 8.2 Restauração isolada

`pg_restore` sempre em banco novo e vazio (container PostgreSQL 18 fixado, rede/projeto isolado), nunca sobre o banco de produção. Aplicar checagens de contagem, integridade, hash de migrations e prontidão da API apontada para o banco restaurado; rodar smoke sintético e conferir versão. Corrupção, dump truncado ou chave errada deve falhar antes de qualquer troca. Um ensaio de restauração é executado na CI (base sintética da P2) e periodicamente no ambiente isolado com evidência datada, duração e responsável; restauração real em produção exige confirmação explícita e janela autorizada.

### 8.3 Rollback de imagens e de dados

- **Imagens:** manter o manifesto/digests anteriores no GHCR e o arquivo de release anterior; rollback = subir o Compose com os digests anteriores, aguardar prontidão e confirmar versão/SHA. Sem rebuild e sem apagar volumes. Compatibilidade N/N-1 garantida pelo padrão expandir/contrair; uma migration incompatível não autoriza rollback cego para imagem antiga.
- **Dados:** não há migrations "down" automáticas. Falha durante migration ou corrupção ⇒ parar tráfego novo se necessário, restaurar o backup pré-migration verificado em banco novo isolado, validar contagens/hashes e só então autorizar a troca da aplicação para o banco restaurado, preservando o banco afetado para investigação. Operação destrutiva exige confirmação explícita.
- **Proxy:** seção 9; o banco novo não é apagado ao voltar o proxy para a Vercel.

## 9. Corte do proxy, reversão e retorno à Vercel

Pré-condições para iniciar o corte: P1/P2 integradas; CI verde; imagens publicadas com autorização; validação isolada completa; backup pré-migration verificado; stack novo respondendo em loopback; vhost novo validado em Nginx isolado; autorização explícita para a mudança produtiva.

1. **Registro:** salvar cópia exata do vhost atual do domínio (`nginx -T`/arquivo), upstream(s) da Vercel, certificados/SANs e `nginx -t` original; confirmar que outros sites não serão alterados. Não alterar DNS nem Certbot.
2. **Stack novo em loopback:** com autorização, subir Postgres/worker/API/web/SigNoz e migration na VPS com portas só em loopback; validar prontidão, versão e logs sem PII. Nenhum tráfego público muda ainda.
3. **Vhost dedicado:** gerar o arquivo do vhost a partir das regras canônicas de redirecionamento (mesma fonte da P1, com regras de idioma/barra final e `www`), validar sintaxe e comportamento em Nginx de teste; instalar apenas o vhost novo após autorização, rodar `nginx -t` e `reload` (não reiniciar todos os sites).
4. **Verificação pública:** HTTPS apex e `www` (308 ao apex), `/` e `/pt-br`, canonical/hreflang, assets, redirecionamentos legados (307/308 e cadeias aprovadas), `/v1` inválido sem efeito, `Set-Cookie` seguro, `Origin` negado, cabeçalhos de cache/segurança, `<meta name="version">` igual ao SHA do manifesto, TLS/certificado inalterados. Falha ⇒ reverter imediatamente.
5. **Reversão do proxy:** restaurar o vhost/upstream anterior da Vercel, `nginx -t` e `reload`; confirmar que domínio e `www` voltam a servir o build Vercel anterior e registrar o SHA observado. O projeto/alias da Vercel permanece intacto; não se remove nada.
6. **Observação:** manter vhost anterior, alias Vercel e backups durante a janela de observação (mínimo 72 h) e até a P7/decisão explícita; monitorar disponibilidade, erros, latência, fila, disco, backup e TLS. Remoção da Vercel, de imagens ou volumes exige autorização própria.
7. **Rollback após corte:** primeiro rollback de imagens para o release anterior compatível; se o defeito for de dados, restauração isolada e troca autorizada; se for do proxy, retorno à Vercel conforme passo 5. Todo incidente registra SHA/digest, versão e evidência da reversão.

## 10. Telemetria SigNoz e navegador

- **Serviços:** SigNoz self-hosted (coletor OTel, ClickHouse, UI) em rede interna; portas OTLP 4317/4318 acessíveis apenas a API, worker e ao proxy loopback do endpoint `/rum/`. Nenhum serviço do SigNoz é publicado na internet. Acesso do operador à UI apenas por túnel SSH/VPN/rede administrativa. Imagens fixadas por digest; volumes persistentes; recurso e disco monitorados.
- **Aplicações:** OTLP configurado por ambiente em produção; propagação HTTP→job→worker já da P2; `service.name`, `service.version`, `deployment.environment`, `service.instance.id` e SHA/release nos recursos; métricas de latência p50/p95/p99, erros, event loop, fila, retentativas, falhas definitivas, profundidade de fila, pool/consultas do PostgreSQL, containers/reinícios e disco. Atributos de alta cardinalidade, URLs brutas, IDs, IP, PII e prompts são proibidos e testados. Exportação em lote com timeout curto; coletor indisponível não bloqueia nem atrasa o site nem publica conteúdo (continua RNF5 da P2).
- **Navegador:** coletor OTel/browser leve carregado na web estática envia Web Vitals reais (LCP, INP, CLS), erros JS, rota normalizada sem query/caminho de ID, versão/SHA e ambiente via `POST` same-origin `/rum/v1/traces`; nunca envia cookie, usuário, formulário, conteúdo de contato, referer completo ou IP como atributo. Amostragem configurável; endpoint rejeita origem cruzada por política de mesma origem, limita corpo/taxa e não registra payload em log. O Nginx repassa sem IP e sem cookies; o coletor aplica redação e remoção de atributos de rede antes da exportação. Eventos de erro JS e Web Vitals podem ser correlacionados à versão implantada.
- **Alertas e verificação:** definir no SigNoz alertas para disponibilidade, 5xx, latência, erro/atraso de fila, falha de backup, disco/CPU/RAM, reinícios e expiração de certificado. Canal de notificação externo (e-mail/webhook) e responsável ainda não definidos — ver seção 11. Antes do corte, validar em ambiente isolado com fluxo sintético de sucesso e erro, correlação por versão, alerta de indisponibilidade e prova de que coletor fora do ar não bloqueia API/job/web.

## 11. Capacidade, custos e lacunas para decisão

Nada abaixo foi medido nesta sessão; não acessar VPS, Docker ou serviços externos. A implementação registra medições no ensaio isolado e não apresenta estimativas como confirmadas.

**Lacunas operacionais a verificar por leitura antes de implementar/cortar:** daemon Docker que sobrevive à reinicialização e acesso do operador; arquitetura (amd64/outra), CPU, RAM, swap, disco livre/IOPS e portas livres; estado real do Nginx, sobreposição de `server_name`/listen e versão; certificados atuais cobrindo apex e `www`; registros DNS sem tocar em e-mail; se o SigNoz cabe no mesmo host ou exige host/armazenamento adicional. Sem essas confirmações, valores de limites/retenção e a topologia de hospedagem do SigNoz não são finalizados.

**Dúvidas reais de produto, custo ou risco para o proprietário:**

1. **Capacidade e custo do SigNoz/PostgreSQL no host:** confirmar orçamento de recursos (ou host separado) para ClickHouse/SigNoz, PostgreSQL, três serviços e backups, e aceitar retenção inicial proposta (7/30/14 dias) ou definir outra. Menor retenção reduz investigação; maior aumenta disco/custo. Padrão proposto: mesmo host se a medição couber com headroom; caso contrário, decidir antes do corte se adia RUM/retém menos ou aprova host adicional.
2. **Destino e custo do backup externo e custódia de chaves:** confirmar bucket/prefixo fora do host (recomendação: R2 com credenciais separadas e cifra no cliente), orçamento de armazenamento/egress e quem guarda a chave de restauração. Sem isso não há RPO externo válido.
3. **RPO/RTO:** aceitar ou ajustar 24 h / 4 h e a frequência diária proposta, considerando que maior frequência/menor RPO pode exigir mais armazenamento/WAL e custo; o RTO de 4 h depende de host substituto/acesso e será confirmado em ensaio cronometrado.
4. **Canal de alertas e responsável:** definir para onde vão os alertas de produção (e-mail, webhook etc.) e quem responde; sem canal, falhas de backup, disco e disponibilidade ficam só na UI interna do SigNoz.
5. **Hospedagem/limite do CI privado:** builds de três imagens, E2E, backup/restauração e serviços do SigNoz podem consumir minutos significativos em runners privados; confirmar se o custo/limite atual é aceitável ou se o ensaio pesado fica apenas em runner manual/agendado, mantendo o contrato essencial por PR.

Não são dúvidas de produto a resolver agora: a web permanece estática até spec que traga `/admin`/prévia SSR; a topologia de origem única e os padrões da seção 5 ficam recomendados.

## 12. TDD, matriz de testes e evidências

### 12.1 Primeiro teste a falhar (marco de proxy confiável)

Depois de P1+P2 integradas, criar primeiro um teste de configuração da API em `apps/api` que monta a validação de produção com `trustProxy` ausente/aberto e afirma: (a) configuração sem proxy confiável ou com `*`/`true` falha na inicialização; (b) requisição cujo peer não está na lista ignora `X-Forwarded-For` forjado; (c) peer confiável com um salto usa o IP real para o limitador; (d) nenhum dos IPs aparece em log/span/métrica. O teste falha inicialmente porque a P2 mantém `trustProxy` desligado/configuração sem essa política — falha pela asserção de comportamento, não por import ausente. Implementar o mínimo (configuração Zod + `trustProxy` da lista + Nginx de teste), confirmar verde e refatorar.

### 12.2 Matriz de critérios mensuráveis

| ID | Critério mensurável | Nível / como verificar | Evidência |
| --- | --- | --- | --- |
| T01 | Compose de produção só aceita digests `sha256`; three services de app com mesmo `version`/`commit`; tag mutável recusada | Teste de contrato + script de validação | Saída de teste e manif de release anexado à CI |
| T02 | Imagens API/worker/web rodam com UID≠0, rootfs somente leitura, sem capabilities, portas internas >1024; `packages/db/migrations` presentes; entrypoint de produção sem costuras de teste | Teste de imagem com `docker image inspect`/execução + leitura de bundle | Log do job de imagem e inspeção do SBOM |
| T03 | `pnpm install --frozen-lockfile` em clone limpo, build das três imagens com Node 26 LTS/pnpm e varredura sem vulnerabilidade alta/crítica corrigível | CI isolada | Log CI verde e relatório SBOM/scan |
| T04 | Compose de desenvolvimento sobe Postgres 18 fixado, API, worker e web com hot reload ou alternativa nativa com mesmos schemas; portas publicadas só em loopback; segunda subida não recria schema/volume | Teste de Compose isolado + script | Log do job de dev smoke |
| T05 | `nginx -t` aceita vhost dedicado gerado; matriz de redirecionamentos `/pt-BR`, `/en`, barras finais, query e `www→apex` retorna exatamente status/Location aprovados em Nginx real; outros vhosts de fixture ficam idênticos | Teste HTTP contra container Nginx + diff de fixtures | Relatório HTTP e diff de configuração |
| T06 | Requisições ao vhost roteiam `/` e `/pt-br` à web, `/v1/` e `/auth/` à API, `/rum/v1/traces` apenas POST ao coletor; health não é público; `/mcp/` não exposto | Teste de integração de proxy | Matriz de respostas HTTP por rota |
| T07 | `X-Forwarded-For` forjado por cliente é ignorado; proxy confiável de 1 salto fornece IP real ao limitador; peer fora da lista não altera IP; configuração insegura falha ao iniciar | Teste de unidade/config Fastify + Nginx de teste | Testes verdes e captura de configuração inválida |
| T08 | Cookies de sessão em produção têm `Secure`, `HttpOnly`, `SameSite=Lax`, `Path=/` e sem `Domain`; `Origin` não permitido/`null` em mutação administrativa ⇒ 403 sem efeito; nenhum `Access-Control-Allow-Origin: *` com credenciais | Teste de integração `inject()` + curl no proxy isolado | Respostas e cabeçalhos capturados |
| T09 | Logs de sucesso/erro/4xx/5xx não contêm nome, e-mail, mensagem, IP fictício, cookie, Authorization, query string ou `X-Forwarded-For`; access log do portfólio desligado/sem IP; exportador OTel remove atributos de rede | Captura de logs e exporters em memória + grep de logs de container | Arquivos de captura/asserções do teste |
| T10 | Migração em banco vazio e segunda execução são idempotentes; duas execuções concorrentes serializam pelo advisory lock sem erro nem duplicação; API/worker não migram ao iniciar | Teste de integração com PostgreSQL 18 real | Log de execução e estado do banco (schema/filas/hash) |
| T11 | Com migration pendente, banco indisponível ou fila ausente, `/health/live` continua 200 e `/health/ready` responde 503 em ≤2 s; com tudo em dia responde 200 `{status,version}` | `inject()` + Compose healthcheck | Matriz de respostas e logs de healthcheck |
| T12 | Falha de backup pré-migration ou de migration aborta o deploy antes de trocar tráfego; backup válido permite prosseguir | Teste de orquestração/script com falha injetada | Log do teste e código de saída do deploy |
| T13 | Backup `pg_dump -Fc` cifrado sai do host para bucket S3-compatível de teste; restauração em PostgreSQL novo contém mesmas contagens/hash de migrations e API fica pronta; dump corrompido/sem chave falha sem tocar produção | Teste de integração com S3 compatível local + restauração isolada | Relatório de contagens/checksums e duração do ensaio |
| T14 | Retenção remove apenas backups além de 7/4/3 (ou configurada); backup ausente/atrasado/além do RPO gera alerta visível | Teste com relógio controlado + verificação de alerta | Saída do teste e evento de alerta capturado |
| T15 | Rollback de imagens para o release N-1 sobe com os mesmos digests, fica pronto e reporta versão N-1 sem reconstrução; dados persistem; schema N/N-1 compatível | Compose isolado + teste de prontidão/versão | Manifesto anterior + log de readiness |
| T16 | Simulação de corte em Nginx isolado: antes serve fixture Vercel; após troca serve stack nova nos dois idiomas; falha restaura vhost anterior e volta a servir fixture com SHA antigo; DNS/TLS/outros vhosts intactos | Teste de proxy/rollback em container | HTTP antes/depois/rollback e diff de config |
| T17 | E2E Playwright sobre a imagem de release em celular/tablet/desktop cobre `/`, `/pt-br`, tema, teclado/axe, 404, contato e erro; não usa `astro preview` | CI E2E contra Compose de produção | Relatório Playwright e vídeos/traces de falha |
| T18 | Fluxo sintético de sucesso e erro da API/worker/web chega ao SigNoz/coletor de teste com trace correlacionado HTTP→job→worker, `service.version`/SHA iguais ao manifesto e sem PII | Teste de integração de telemetria + inspeção no SigNoz isolado | Captura de traces/métricas/logs e dashboards |
| T19 | Coletor OTLP desligado/porta fechada não bloqueia `POST` de contato nem job além do limite da P2 e não gera rejeição não tratada | Teste de integração com porta fechada | Tempo de resposta e log de diagnóstico sem PII |
| T20 | Navegador envia LCP/INP/CLS, erro JS, rota normalizada e versão via `/rum/` sem cookie/query/IP/PII; payload grande ou método errado é rejeitado; nenhum evento sai para outro domínio | Playwright + captura no coletor de teste + inspeção de rede | Eventos capturados e asserções de privacidade |
| T21 | Retenção e amostragem inválidas são recusadas; disco simulado em 70/85% gera alerta e política de retenção impede crescimento ilimitado | Teste de configuração + simulação de orçamento | Configurações rejeitadas e alertas emitidos |
| T22 | Workflow de publicação está bloqueado por portão de autorização; PR não faz push; `main` verde publica GHCR privado (pull anônimo 401/403, pull autorizado funciona) e manifesto com digests; retenção preserva alvo de rollback | Revisão/ teste de workflow + verificação de registry no momento autorizado | Log do workflow, resposta do registry e manifesto |
| T23 | Deploy automático só promove digest cuja CI do SHA está verde; concorrência de deploy serializada; segundo deploy concorrente espera/recusa sem sobrepor containers | Teste de workflow/script com status falso e execução concorrente | Logs de recusa/serialização |
| T24 | Versão única em raiz/pacotes/imagens/tag/notas; Changeset obrigatório para código; release consome Changesets uma vez sem recursão; exceções P1 Q6/Q12 têm evidência de encerramento | CI + teste de release em fixture | Relatório de versão/notas e links de CI |
| T25 | `nginx -T` do host (ou fixture equivalente) mostra somente adição do vhost dedicado; certificados/Certbot e demais sites sem diff; `www` redireciona ao apex; smoke de produção pós-corte confere SHA/versão | Inspeção autorizada + smoke HTTP | Snapshot antes/depois e saída do smoke |

## 13. Plano, tarefas e ordem de implementação

1. **T0 — Pré-verificações (somente leitura):** confirmar P1/P2 integradas e CI verde; rebase da branch; inventário autorizado de daemon/arquitetura/recursos/portas/Nginx/Certbot/DNS; confirmar ausência de conflito de vhost e cobertura de certificado. Nenhuma escrita em produção.
2. **T1 — Contratos e configuração:** schemas Zod de ambiente/configuração de produção, alternativas da seção 5, validação de digests/versão; primeiro teste TDD de proxy confiável (12.1); testes de configuração inválida.
3. **T2 — Dockerfiles e imagens:** multi-stage sem privilégios para web/api/worker; migrations no runtime; remoção das costuras de teste do entrypoint de produção; `.dockerignore`; labels/SBOM/scan; testes de imagem.
4. **T3 — Compose e execução local:** Compose de desenvolvimento e produção parametrizado por digests; healthchecks, redes internas, loopback, rotação de logs, limites validados; alternativa nativa documentada.
5. **T4 — Proxy Nginx e segurança de borda:** gerador do vhost a partir das regras de redirecionamento da P1; roteamento de origem única; `/rum/`; headers; proteção de access log; testes T05–T08 em Nginx real isolado, sem tocar o Nginx do host.
6. **T5 — Migrações, prontidão e limites P2:** job one-shot com lock, backup prévio, falha abortando deploy; prontidão e correções das pendências P2; teste de concorrência e costuras.
7. **T6 — Backups e restauração:** job externo cifrado, retenção, alertas, configuração validada; restauração isolada e ensaio cronometrado; T13/T14.
8. **T7 — Telemetria:** SigNoz em Compose interno; OTLP e RUM do navegador; redação/limites; alertas e testes T18–T21; validar falha de coletor não bloqueante.
9. **T8 — CI e entrega:** CI de produto com imagens, Compose, migrations, backup/restauração, E2E sobre release, telemetria; workflow de release/publicação com portão de autorização e GHCR privado; manifesto/digests; T01/T03/T17/T22–T24.
10. **T9 — Isolado, corte e documentação:** executar validação isolada completa e registrar evidências; preparar runbook de corte/rollback e rollback de imagens/dados; atualizar guias e índices afetados na implementação (infraestrutura, observabilidade, releases, testes, arquitetura, segurança, INDEX, README/docs de uso) e Changeset. O corte real só ocorre após autorização explícita e com evidência de T25.

## 14. SemVer, migração de consumidores e critérios de conclusão

- **SemVer:** a entrega de implementação adiciona Changeset `minor` sobre a versão do produto na `main` quando do merge (o número é calculado pelo Changesets; P1/P2 podem tê-lo avançado). Nota em inglês: “Added production container images, Compose stacks, private GHCR publishing, explicit migrations, encrypted off-host backups, single-origin Nginx routing, reversible cutover and SigNoz telemetry. Deployment requires Docker, PostgreSQL 18 and explicit owner authorization.” Não há mudança de contrato HTTP/domínio nesta spec.
- **Migração:** operação local passa a poder usar o Compose documentado ou permanecer nativa; produção só existe após autorização. Consumidores externos de URLs não mudam (regras de idioma/redirect preservadas). A Vercel permanece até corte; o retorno é documentado.
- **Conclusão da etapa:** P1/P2 integradas; CI verde no SHA; T01–T25 com evidência aplicável; nenhuma exceção P1/P2 aberta; validação isolada aprovada; imagem publicada só após autorização; corte e reversão ensaiados; sem segredos/PII em artefatos; duas revisões independentes com `code-review` carregada no HEAD vigente; aprovação formal do proprietário e autorizações registradas para qualquer efeito produtivo.

## 15. Referências

[Constituição](../constitution.md) · [Arquitetura](../aicontext/arquitetura.md) · [Decisões](../aicontext/decisoes.md) · [Desenvolvimento](../aicontext/desenvolvimento.md) · [Infraestrutura](../aicontext/infraestrutura.md) · [Observabilidade](../aicontext/observabilidade.md) · [Segurança](../aicontext/seguranca.md) · [Testes](../aicontext/testes.md) · [Releases](../aicontext/releases.md) · [Storage](../aicontext/integracoes/storage.md) · [Spec 001](001-foundation.md) · `specs/002-web-astro.md` (P1, integrada antes da implementação) · `specs/003-api-worker.md` (P2, integrada antes da implementação)
