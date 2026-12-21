# Estratégia de testes

## Disponível agora

- `pnpm docs:setup` prepara em `.cache/morphic` o leitor de [Morphic v0.1.0](https://github.com/alfredo-petri/morphic/tree/v0.1.0/tools/docs-mcp) fixado pelo SHA em `morphicReader` do [manifesto](../package.json) e confere o `HEAD`. `pnpm docs:check` recusa outro SHA, inclusive em `MORPHIC_DIR`. Os testes usam cliente stdio real, listagem e leitura de Markdown por tool e recurso, uma seção, pesquisa, negação de acesso externo, integridade da skill e links dos guias.
- `pnpm lint`, `pnpm format:check`, `pnpm type-check`, `pnpm test` e `pnpm -r build` rodam em cada pacote do workspace e na [CI de produto](../.github/workflows/ci.yml). Na web, o [Vitest](../apps/web/vitest.config.ts) usa Node para módulos puros e para a Container API do Astro (o HTML é analisado com Happy DOM dentro do teste) e Happy DOM com Testing Library nos componentes React. Não há `--passWithNoTests`: pacote sem teste falha. Node 26 tem `localStorage` global próprio, por isso os workers do Vitest rodam com `--no-experimental-webstorage`.
- Na raiz, `node --test scripts/` cobre as ferramentas: a [política de changesets](../scripts/changeset-check.mts) (matriz, pacotes reais, entradas malformadas, duplicadas e de pacote inexistente, além de histórico Git real), o [release-version](../scripts/release-version.mts) com Changesets real em fixture isolada (dois pacotes `fixed`, com e sem nota, agregação determinística sem duplicatas nem placeholders), o pin do leitor MCP e o estado do workspace (sem Next, um lockfile, uma versão de TypeScript). Os testes que criam repositórios Git removem as variáveis `GIT_*` herdadas dos hooks.
- `smoke-redirects.ts` tem o parser de argumentos testado no Vitest (`smoke-args.test.ts`): `--expect-sha` sem valor, com forma `=` vazia, SHA fora de 40 hexadecimais, opção repetida/desconhecida ou base inválida encerra com status 2.
- `indexing.build.test.ts` faz dois builds reais da web, com `VERCEL_ENV=production` e `preview`, e confere `robots.txt`, sitemap com alternates e `noindex`. O `outDir` fica dentro de `node_modules/.cache`, porque o Astro move arquivos com `rename()`, que falha entre sistemas de arquivos.
- `pnpm test:e2e` roda o [Playwright](../apps/web/playwright.config.ts) sobre o build servido por `astro preview --ignore-lock` (o preview do Astro 7 usa trava e pode rodar em segundo plano), em celular, tablet e desktop com Chromium, na CI após o build. Cobre axe (WCAG 2.0 a 2.2, A/AA) nos dois temas e idiomas e na 404, contraste medido no navegador para o texto crítico (o axe às vezes deixa `color-contrast` como “inapplicable” nestas páginas), contraste do indicador de foco renderizado (`focus.spec.ts`): Tab real em pular conteúdo, Home, idioma, botão de tema e links da 404, e setas reais em todos os itens do menu de tema, exigindo ≥ 3:1 contra os fundos adjacentes nos dois temas e indicador dentro do menu; verifica também tema sem flash e sem deslocamento, movimento reduzido, teclado, idioma sem JS, 404 e o orçamento de JS da Home (Q11). Rodar `pnpm build` antes.
- **Revisão humana (CA-12):** o leitor de tela e o zoom de 200% não são automatizados. O roteiro e o resultado ficam no PR. O Lighthouse mobile de laboratório (Q11) é uma medição separada, registrada no PR com versão, ambiente e método.
- O Playwright `1.66` suporta Ubuntu 26.04, o `ubuntu-latest` atual da CI. Localmente, sem privilégios para `--with-deps`, as bibliotecas de sistema ausentes podem ser extraídas com `apt-get download` e apontadas em `LD_LIBRARY_PATH`; nesse modo o navegador pode encerrar de forma intermitente, e a CI é a referência.

## Contrato de produto

| Camada | Técnica e critérios |
| --- | --- |
| Domínio e hooks | Vitest em Node para lógica pura, bordas, invariantes, filtros, transformações e schemas. Happy DOM nos hooks que exigem DOM. |
| React | Vitest, Happy DOM, Testing Library, `user-event` e `jest-dom`. Verificar nomes acessíveis, teclado, navegação, estados de formulário e tema. |
| Integração | Fastify `inject()`, adapters substituíveis e PostgreSQL real para concorrência, transações, isolamento, reentrega e revogação. |
| Contratos | Paridade dos efeitos e permissões por UI/API/MCP. Uma revisão por operação, não uma por tentativa. |
| Navegador | Playwright sobre a imagem de release: home, projetos, blog, troca de idioma, dark mode, teclado, contato, admin, prévia e SEO. Mobile, tablet e desktop. |

Testar o que uma pessoa ou consumidor observa. Não testar texto estático, CSS trivial, componentes sem comportamento ou cópias da implementação. Corrigir bugs com teste de regressão. Quando o DOM simulado não representar o comportamento, usar navegador real.
