# Versões, CI e entrega

## Estado atual

A versão do produto fica no [manifesto da raiz](../package.json), que o leitor MCP informa, e as notas no [CHANGELOG](../CHANGELOG.md). Os pacotes `@portfolio/*` formam um grupo `fixed` do [Changesets](../.changeset/config.json).

- **PR:** a [CI de produto](../.github/workflows/ci.yml) roda `release:check` (versão da raiz igual à dos pacotes) e `changeset:check` ([política](../scripts/changeset-check.mts)). Implementação na raiz ou em pacote precisa de changeset em que todas as entradas nomeiem pacotes `@portfolio/*` reais do workspace, com bump efetivo (`patch`, `minor` ou `major`) e nota não vazia; pacote inexistente, linha malformada, duplicata ou bump inválido recusam. A sintaxe é lida com `@changesets/parse` (a mesma do CLI) e todo changeset adicionado ou modificado é validado antes de dispensar mudanças só de documentação. Só documentação editorial dispensa changeset. Um PR de versão que apenas consome changesets é aceito; misturado com código sem nota, é recusado. A decisão usa o diff com a base, nunca o nome da branch. Essas verificações rodam no job `static`, com lint, formato, tipos e build. Os testes rodam em partes paralelas, conforme os [projetos de teste](testes.md#projetos-e-ci), e o job `ci` só passa se todos os outros passarem e todo arquivo de teste tiver rodado: é o resultado a conferir antes do merge. O job `images` constrói as cinco imagens de release (web, API, worker, gateway RUM e operações) com SBOM/proveniência, usa registry OCI descartável em loopback sem login/push ao GHCR, varre com Trivy fixado e preserva OCI layout/descritor/manifesto intermediário como artefato na `main`; o descritor e os manifestos são validados por `scripts/release-descriptor.mts` e `scripts/release-manifest.mts`, e o selo final/publicação ficam para etapas posteriores (ver [infraestrutura](infraestrutura.md)). Um push novo no mesmo PR cancela a execução anterior; na `main`, toda execução termina. A P2 adiciona um changeset `minor` próprio; a versão final é a seguinte à da `main` no merge.
- **Reexecutar a CI da `main`:** só o evento de push mais recente do commit na `main`, com a última tentativa verde, autoriza a base seguinte ([regra](testes.md#o-que-o-job-ci-garante)). Não reexecute um push verde sem necessidade: enquanto a nova tentativa roda, ou se ela falhar ou for cancelada, os PRs para a `main` e o próximo push reprovam por falta de base.
  1. Se a reexecução não terminou verde, corrija a causa externa e use **Re-run failed jobs** (ou **Re-run all jobs**) na execução desse push mais recente, sem cancelar, até ela concluir com sucesso; reexecutar um push antigo do mesmo commit não o substitui. O GitHub aceita reexecuções [até 30 dias depois da execução original, no máximo 50 vezes](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs).
  2. Confira se a execução verde tem o artefato `test-inventory` e então reexecute os jobs que falharam no PR bloqueado.

     Na `main` ou no PR, o job `ci` lê os relatórios `test-report-*` de todos os jobs, e eles duram só 7 dias, enquanto a reexecução é aceita por até 30. **Re-run failed jobs** refaz apenas os relatórios dos jobs que rodam de novo. O mesmo vale para as medições e para as imagens entregues ao job `test-image`: os jobs que não rodam de novo mantêm os artefatos da tentativa antiga, achados pelo ID. Se `static` roda de novo, `images` e `test-image` também rodam. Se algum dos outros já expirou ou sumiu, use **Re-run all jobs** na execução certa: a do push mais recente do commit na `main` ou a mais recente do PR. Isso nunca vale para a referência da adoção, citada abaixo.
  3. Se a última conclusão é verde, mas o inventário sumiu ou expirou, rode a Product CI por `workflow_dispatch` na `main` atual, com `confirm_sha` igual ao SHA dela. O dispatch não substitui um push que não está verde. A `main` precisa continuar nesse SHA, e o push dele, na mesma tentativa verde, até o fim: se algo mudar durante a execução, ela reprova sem gravar inventário.
  4. Se não for possível obter nova conclusão verde, por exemplo porque o prazo acabou, pare e leve o caso ao proprietário: a regra terá de ser revista. O sucesso antigo não libera a base e ainda impede a reversão exata.

  Nunca reexecute a execução `52091344488`, a referência fixa da adoção: uma tentativa verde substituiria o artefato fixado, e qualquer outra invalidaria a referência.
- **Reverter um squash que falhou:** quando a Product CI do último squash da `main` falha sempre, a única saída sem inventário próprio é a reversão exata dele ([regras e limites](testes.md#o-que-o-job-ci-garante)). Ela exige que o push mais recente do pai direto esteja verde e tenha publicado o próprio inventário; o de um push anterior, de um PR ou de um `workflow_dispatch` não serve. Por isso não vale para a primeira adoção: o pai dela, `333b443`, só tem a referência de transição. Se o push da adoção falhar, corrija a causa externa e reexecute os jobs dele até ficar verde; se isso não for possível, pare e leve o caso ao proprietário.
  1. Execute de novo os jobs que falharam até haver duas tentativas concluídas com `failure` no mesmo passo. Não cancele nenhuma: um cancelamento ou um sucesso invalida a prova. Depois disso, não reexecute mais o commit que falhou até a reversão entrar: uma nova tentativa em andamento, cancelada ou verde recusa a reversão. Um PR verde para outra branch com esse commit não substitui o push e não atrapalha a reversão.
  2. Depois de `git fetch origin`, com a árvore limpa, crie a branch a partir da `main` só com a reversão e um changeset novo. Troque o nome do arquivo, o pacote e o motivo; a correção vem em outro PR.

     ```sh
     failed=$(git rev-parse origin/main)
     note=.changeset/revert-failed-change.md
     git switch --quiet --no-track --create revert-failed-change "$failed"
     git revert --no-commit "$failed"
     printf '%s\n' '---' '"@portfolio/web": patch' '---' '' \
       'Revert the change that kept failing on main.' '' \
       "This reverts commit $failed." > "$note"
     chmod 644 "$note"
     git add "$note"
     git commit --quiet -m "revert: restore the last certified main"
     ```

     O formato é mais estrito que o do CA-18, porque o job `ci` não instala o parser do Changesets: nome em kebab-case minúsculo, diferente de `readme.md` e inexistente antes e depois do squash; arquivo comum (`100644`) com fim de linha LF; pacotes entre aspas duplas, sem repetição nem linha extra no cabeçalho; e a linha `This reverts commit <SHA completo>.`, sozinha, com ponto final e uma única vez.
  3. Integre com squash, com a `main` ainda no commit que falhou e a CI do PR verde, e confira a CI do push. Se a `main` avançar antes disso, o PR reprova até em reexecução: a reversão exata vale só para o último squash.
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
