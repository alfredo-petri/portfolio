# Desenvolvimento e entrega

## Antes de agir

Verifique branch e diff, preserve alterações locais e confirme o domínio no [índice](INDEX.md). Sem dependência obrigatória de ferramenta de agente. Quando instalado, o RTK pode reduzir saída de terminal; comandos nativos são válidos. Não exponha dados privados em exemplos ou logs.

Use Node 26 LTS e **somente pnpm** para dependências e scripts. A versão de pnpm vem do [manifesto](../package.json); o [lockfile](../pnpm-lock.yaml) é a fonte das versões resolvidas. `pnpm install --frozen-lockfile`, `pnpm exec` e `pnpm dlx`. O repositório é um workspace: na raiz, `pnpm add` sem destino falha.

- Dependência de um pacote: `pnpm --filter @portfolio/<pacote> add <dep>` (ou `add -D`, `remove`, `update`).
- Ferramenta compartilhada da raiz (lint, formato, Changesets, hooks): `pnpm add -Dw <dep>`. Nunca instale dependência de app na raiz.
- Um único `pnpm-lock.yaml`, na raiz, sem edição manual e sem lockfile de outro gerenciador. Manifesto e lockfile mudam no mesmo commit.
- Conflito no lockfile durante um rebase: adote o `pnpm-lock.yaml` da `main`, rode `pnpm install` para reaplicar os manifestos da branch, confira com `pnpm install --frozen-lockfile` e revise o diff. Nunca resolva o lockfile linha a linha.
- Cada entrada de `allowBuilds` em [`pnpm-workspace.yaml`](../pnpm-workspace.yaml) é justificada no guia de [infraestrutura](infraestrutura.md). Antes de adicionar uma biblioteca, confira alternativas instaladas e justifique o custo e a compatibilidade no guia responsável.

## DDD, SDD e TDD

1. **DDD:** identifique contexto, vocabulário, ator, agregado, invariantes e efeitos. Separe regra de domínio, caso de uso e adapters. Use estrutura proporcional ao problema; não crie abstrações vazias.
2. **SDD:** em uma única spec numerada registre objetivo, escopo, exclusões, requisitos, critérios de aceite, contratos, plano técnico, testes e tarefas. Ordem: specification → contracts → planning → tasks → implementação. Esclareça ambiguidades de arquitetura, contrato ou domínio antes de implementar. Exija spec e plano aprovados.
3. **TDD:** reproduza o comportamento ausente ou bug com teste falhando pelo motivo esperado. Implemente o mínimo, confirme verde, refatore e rode os testes afetados (`pnpm test:changed` ou `pnpm test <arquivo>`). Cubra caminho principal e borda relevante. Consulte [testes](testes.md).
4. Mantenha UI, API, MCP e worker sobre o mesmo caso de uso. Alterações em contratos, payloads, comportamento ou invariantes precisam de avaliação de impacto, consentimento e migração explícita.

## Convenções

- Código, nomes e Conventional Commits em inglês (`feat(blog): add revision comparison`). TypeScript strict; proibir `any`, `@ts-ignore` e coerções desnecessárias. Exceção indispensável exige comentário de motivo. `const`/`let`, igualdade estrita, preferir arrow functions.
- Arquivos em kebab-case; componentes, tipos e interfaces em PascalCase; funções, variáveis e hooks em camelCase (hooks começam com `use`); constantes em UPPER_SNAKE_CASE. Imports externos → internos → relativos.
- Componentes de apresentação sem regras de negócio. Evitar callbacks inline que causem renderizações desnecessárias e mutação manual do DOM controlado pelo framework. Co-localizar módulos e testes; compartilhar entre features só quando houver consumo real.

## Antes de entregar

- Conferir diff, contratos, comportamento e documentação. Registrar componentes no [design system](design-system.md), regras nos módulos, decisões confirmadas e exemplos públicos junto da implementação.
- Atualizar notas e Changeset de toda implementação conforme [releases](releases.md). Informar comandos, resultados, pendências e guias alterados ou por que já estavam válidos.
- **A CI decide:** a suíte completa roda só no GitHub, e o job `ci` precisa passar no SHA entregue. Localmente, rode só os testes do que a etapa tocou. Não repita na máquina o que a CI já cobre, nem para revisar. Comandos e divisão em [testes](testes.md#projetos-e-ci).
- Pre-commit: lint-staged, ESLint e Prettier em arquivos staged. Os JSON de texto da web são lidos [antes do Prettier](testes.md#diagnóstico-do-playwright-p4b), que citaria o texto. Pre-push: tipos e os testes rápidos afetados pela mudança, em cerca de um minuto, sem Docker nem banco, e só entre os [revisados como seguros para a máquina](testes.md#testes-que-o-pre-push-pode-rodar). Alterações exclusivamente documentais usam o contrato de documentação.
