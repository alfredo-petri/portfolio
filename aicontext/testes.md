# Estratégia de testes

## Disponível agora

- `pnpm docs:check` usa o leitor de [Morphic v0.1.0](https://github.com/alfredo-petri/morphic/tree/v0.1.0/tools/docs-mcp). Preparar o checkout conforme [manual](../docs/mcp.md). Os testes usam cliente stdio real, listagem e leitura de Markdown por tool e recurso, uma seção, pesquisa, negação de acesso externo, integridade da skill e links dos guias.
- `pnpm lint`, `pnpm type-check`, `pnpm test` e `pnpm build` validam o protótipo. [Vitest](../vitest.config.ts) atualmente usa JSDOM. `--passWithNoTests` sinaliza bootstrap, não cobertura. Remover ao incluir o primeiro teste funcional. Playwright está instalado, ainda sem suíte de produto.

## Contrato de produto

| Camada | Técnica e critérios |
| --- | --- |
| Domínio e hooks | Vitest em Node para lógica pura, bordas, invariantes, filtros, transformações e schemas. Happy DOM nos hooks que exigem DOM. |
| React | Vitest, Happy DOM, Testing Library, `user-event` e `jest-dom`. Verificar nomes acessíveis, teclado, navegação, estados de formulário e tema. |
| Integração | Fastify `inject()`, adapters substituíveis e PostgreSQL real para concorrência, transações, isolamento, reentrega e revogação. |
| Contratos | Paridade dos efeitos e permissões por UI/API/MCP. Uma revisão por operação, não uma por tentativa. |
| Navegador | Playwright sobre a imagem de release: home, projetos, blog, troca de idioma, dark mode, teclado, contato, admin, prévia e SEO. Mobile, tablet e desktop. |

Testar o que uma pessoa ou consumidor observa. Não testar texto estático, CSS trivial, componentes sem comportamento ou cópias da implementação. Corrigir bugs com teste de regressão. Quando o DOM simulado não representar o comportamento, usar navegador real.
