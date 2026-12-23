# Versões, CI e entrega

## Estado atual

A versão do produto fica no [manifesto da raiz](../package.json), que o leitor MCP informa, e as notas no [CHANGELOG](../CHANGELOG.md). Os pacotes `@portfolio/*` formam um grupo `fixed` do [Changesets](../.changeset/config.json).

- **PR:** a [CI de produto](../.github/workflows/ci.yml) roda `release:check` (versão da raiz igual à dos pacotes) e `changeset:check` ([política](../scripts/changeset-check.mts)). Implementação na raiz ou em pacote precisa de changeset em que todas as entradas nomeiem pacotes `@portfolio/*` reais do workspace, com bump efetivo (`patch`, `minor` ou `major`) e nota não vazia; pacote inexistente, linha malformada, duplicata ou bump inválido recusam. A sintaxe é lida com `@changesets/parse` (a mesma do CLI) e todo changeset adicionado ou modificado é validado antes de dispensar mudanças só de documentação. Só documentação editorial dispensa changeset. Um PR de versão que apenas consome changesets é aceito; misturado com código sem nota, é recusado. A decisão usa o diff com a base, nunca o nome da branch. O mesmo workflow tem o job `integration`, com serviço PostgreSQL 18 fixado pelo digest da P1, `pnpm db:migrate` duas vezes (CA21), `pnpm --filter @portfolio/db db:check` e `pnpm test:integration`, incluindo o ensaio CA22 sem skip com `PORTFOLIO_DOCKER_CONTEXT=default`, e o job `nginx`, com Nginx real fixado por digest e upstreams falsos (`pnpm test:nginx`) na matriz `1.28.3` (referência de produção) e `1.29`. A P2 adiciona um changeset `minor` próprio; a versão final é a seguinte à da `main` no merge.
- **Versão:** em push na `main`, o [workflow de versão](../.github/workflows/release.yml) abre ou atualiza o PR “Version Packages” com `pnpm release:version` (`changeset version`, cópia da versão para a raiz e agregação determinística das notas de todos os pacotes do grupo `fixed` no `CHANGELOG.md` da raiz, em ordem de nome, sem duplicatas nem placeholders, preservando o histórico). Não há tag, GitHub Release, publicação, aprovação nem merge automáticos até a P3. O repositório permite que o GitHub Actions crie PRs (`can_approve_pull_request_reviews=true`) mantendo `default_workflow_permissions=read`; o workflow pede apenas `contents: write` e `pull-requests: write`. O merge do PR de versão exige revisão humana. Como PRs abertos pelo `GITHUB_TOKEN` não disparam outros workflows, feche e reabra o PR (ou envie um commit) para a CI rodar antes do merge.
- O `0.2.0` não recebe tag retroativa. O [workflow documental](../.github/workflows/docs.yml) compara o manual com o MCP real em push e PR.

**Deploy (D-048, aprovado, ainda sem automação):** a VPS busca no GitHub a release aprovada, com credencial só de leitura; o GitHub não acessa o servidor. Até a automação existir, o operador faz o deploy manualmente. Quem assina a release e qual token de leitura usar [seguem pendentes](decisoes.md#2026-12-22--d-048-a-vps-busca-a-release).

Até a P3, valem as [exceções transitórias](decisoes.md#2026-12-20--web-em-astro-e-exceções-transitórias-até-a-p3): a Vercel publica a `main` reconstruindo o build, e a reversão segue a [spec 002](../specs/002-web-astro.md#migração-e-reversão).

## Contrato aprovado

1. Conventional Commits em inglês. Toda implementação para `main` exige Changeset com impacto e nota útil; dispensar somente alterações editoriais de documentação sem código. `patch` para correções, `minor` para funcionalidade compatível, `major` para quebra pública. Até `1.0.0`, documentar incompatibilidades e migrações mesmo no MVP.
2. CI de pull request: instalar com lockfile, lint, formato, tipos, testes, cobertura de documentação, build da imagem e E2E. Falhas bloqueiam promoção. Nenhum artefato de PR recebe acesso a produção.
3. Em `main`, serializar a entrega, consumir Changesets uma vez e evitar recursão de commits automáticos. Gerar versão, changelog, notas localizadas e histórico estruturado para `/admin/releases`. Associar versão, SHA, data, release GitHub e digest imutável do GHCR.
4. Testar a imagem versionada antes de promover. Publicar o mesmo digest, implantar via Compose (automaticamente quando houver o agente da D-048) e validar healthcheck e smoke tests. Em falha, reativar o último digest saudável. Migrações de banco precisam de compatibilidade e plano de recuperação próprio.
5. Web, API e worker compartilham uma única versão de produto, na raiz.
6. Bibliotecas públicas independentes são fixadas em tags Git via pnpm. Nunca sobrescrever uma tag. Atualizar dependências por revisão de compatibilidade e contrato do consumidor.

Texto, configuração visual e instruções de agentes têm revisões independentes do SemVer do software. Restaurar cria nova revisão. Não exigir deploy para alterar um artigo ou escolher um preset existente.
