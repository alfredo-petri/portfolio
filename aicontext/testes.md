# Estratégia de testes

## Disponível agora

- `pnpm docs:setup` prepara em `.cache/morphic` o leitor de [Morphic v0.1.0](https://github.com/alfredo-petri/morphic/tree/v0.1.0/tools/docs-mcp) fixado pelo SHA em `morphicReader` do [manifesto](../package.json) e confere o `HEAD`. `pnpm docs:check` recusa outro SHA, inclusive em `MORPHIC_DIR`. Os testes usam cliente stdio real, listagem e leitura de Markdown por tool e recurso, uma seção, pesquisa, negação de acesso externo, integridade da skill e links dos guias.
- `pnpm lint`, `pnpm format:check`, `pnpm type-check`, `pnpm test` e `pnpm -r build` rodam em cada pacote do workspace e na [CI de produto](../.github/workflows/ci.yml). Na web, o [Vitest](../apps/web/vitest.config.ts) usa Node para módulos puros e para a Container API do Astro (o HTML é analisado com Happy DOM dentro do teste) e Happy DOM com Testing Library nos componentes React. Não há `--passWithNoTests`: pacote sem teste falha. Node 26 tem `localStorage` global próprio, por isso os workers do Vitest rodam com `--no-experimental-webstorage`.

## Contrato de produto

| Camada | Técnica e critérios |
| --- | --- |
| Domínio e hooks | Vitest em Node para lógica pura, bordas, invariantes, filtros, transformações e schemas. Happy DOM nos hooks que exigem DOM. |
| React | Vitest, Happy DOM, Testing Library, `user-event` e `jest-dom`. Verificar nomes acessíveis, teclado, navegação, estados de formulário e tema. |
| Integração | Fastify `inject()`, adapters substituíveis e PostgreSQL real para concorrência, transações, isolamento, reentrega e revogação. |
| Contratos | Paridade dos efeitos e permissões por UI/API/MCP. Uma revisão por operação, não uma por tentativa. |
| Navegador | Playwright sobre a imagem de release: home, projetos, blog, troca de idioma, dark mode, teclado, contato, admin, prévia e SEO. Mobile, tablet e desktop. |

Testar o que uma pessoa ou consumidor observa. Não testar texto estático, CSS trivial, componentes sem comportamento ou cópias da implementação. Corrigir bugs com teste de regressão. Quando o DOM simulado não representar o comportamento, usar navegador real.
