# Versões, CI e entrega

## Estado atual

Versão do checkout em [package.json](../package.json), notas em [CHANGELOG](../CHANGELOG.md). O [workflow documental](../.github/workflows/docs.yml) compara o manual com o MCP real em push e PR. Na fundação, o incremento local para `0.2.0` e as primeiras tags `v0.1.0` das bibliotecas foram preparados manualmente. Não reaplicar esses incrementos ao configurar Changesets. A automação completa abaixo ainda precisa ser implementada. Até a P3, valem as [exceções transitórias](decisoes.md#2026-12-20--web-em-astro-e-exceções-transitórias-até-a-p3): a Vercel publica a `main` reconstruindo o build, e a reversão segue a [spec 002](../specs/002-web-astro.md#migração-e-reversão).

## Contrato aprovado

1. Conventional Commits em inglês. Toda implementação para `main` exige Changeset com impacto e nota útil; dispensar somente alterações editoriais de documentação sem código. `patch` para correções, `minor` para funcionalidade compatível, `major` para quebra pública. Até `1.0.0`, documentar incompatibilidades e migrações mesmo no MVP.
2. CI de pull request: instalar com lockfile, lint, formato, tipos, testes, cobertura de documentação, build da imagem e E2E. Falhas bloqueiam promoção. Nenhum artefato de PR recebe acesso a produção.
3. Em `main`, serializar a entrega, consumir Changesets uma vez e evitar recursão de commits automáticos. Gerar versão, changelog, notas localizadas e histórico estruturado para `/admin/releases`. Associar versão, SHA, data, release GitHub e digest imutável do GHCR.
4. Testar a imagem versionada antes de promover. Publicar o mesmo digest, implantar automaticamente via Compose e validar healthcheck e smoke tests. Em falha, reativar o último digest saudável. Migrações de banco precisam de compatibilidade e plano de recuperação próprio.
5. Bibliotecas públicas independentes são fixadas em tags Git via pnpm. Nunca sobrescrever uma tag. Atualizar dependências por revisão de compatibilidade e contrato do consumidor.

Texto, configuração visual e instruções de agentes têm revisões independentes do SemVer do software. Restaurar cria nova revisão. Não exigir deploy para alterar um artigo ou escolher um preset existente.
