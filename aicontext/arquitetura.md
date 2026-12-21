# Arquitetura e limites

## Estado implementado

O workspace pnpm tem um pacote, [`apps/web`](../apps/web/package.json): Astro com saída estática, uma ilha React (`ThemeToggle`), Tailwind v4 e shadcn/ui, em inglês (`/`) e português (`/pt-br`), com a Home e a 404 bilíngue. A raiz contém apenas ferramentas, governança e documentação; `apps/api` e `apps/worker` chegam na etapa seguinte. A publicação ainda passa pela Vercel até a P3 ([infraestrutura](infraestrutura.md)). A leitura MCP local cobre os [guias públicos](../docs/INDEX.md). Os módulos abaixo descrevem o destino aprovado.

## Topologia aprovada

Um monorepo pnpm com três processos Node 26 LTS. Um banco PostgreSQL com migrations Drizzle, sem compartilhamento de tabelas como interface entre domínios.

| Unidade planejada | Responsabilidade |
| --- | --- |
| `apps/web` | Astro + React, Tailwind v4, shadcn/ui e Radix. Site e `/admin`; pré-renderizar conteúdo estável, SSR via adapter Node para publicação dinâmica e prévias. Hidratar ilhas somente quando necessário. |
| `apps/api` | Fastify, Better Auth, políticas, validação Zod, casos de uso, rotas HTTP e MCP. |
| `apps/worker` | pg-boss, agendamentos, pesquisa, propostas de conteúdo e traduções. Sem dependência do ciclo de uma requisição. |
| `packages/` | Contratos entre processos, persistência e i18n compartilhados conforme uso. Bibliotecas externas são dependências Git versionadas independentes. |

## Mapa de contexto

O Portfolio possui apresentação, projetos, contato, políticas de acesso, administração e composição. [Scriptum](integracoes/scriptum.md) define conteúdo, comunidade e automação editorial. [Morphic](integracoes/morphic.md) define identidade, composição e revisões visuais. O host injeta identidade, autorização, persistência, [mídia](integracoes/storage.md) e observabilidade. A aplicação usa uma organização inicialmente; as bibliotecas exigem organização explícita.

Dentro de cada domínio, co-localize UI e testes por feature. Regra pura → serviço de aplicação → porta injetada → adapter de infraestrutura. O domínio não importa framework, ORM ou SDK de provedor. UI, worker e MCP não acessam tabelas nem importam adapters concretos. Para estado remoto interativo, avaliar TanStack Query apenas quando a estratégia de cache do servidor for insuficiente.

## Concorrência e publicação

Salvar proposta e evento na mesma transação. Chave de operação estável por organização, ator, recurso, revisão, idioma e versão do agente. Repetição equivalente reaproveita o resultado, payload diferente com a mesma chave conflita, regeneração intencional inicia outra operação. Reentregas não duplicam efeitos persistidos; chamadas externas podem se repetir.

`PostPublished` invalida caches e atualiza sitemap; traduções só são agendadas conforme política. `DesignRevisionPublished` afeta apenas organização e superfície correspondentes. Não invalidar outras organizações. Propostas de IA nunca substituem publicação diretamente.

## MCP

O leitor atual só oferece documentação explícita. Os servidores remotos planejados em `/mcp/morphic` e `/mcp/scriptum` usam HTTP, OAuth, contratos versionados e políticas de domínio. O MCP próprio do Portfolio agrega operações locais, incluindo projetos, experiência, contato, versões e métricas autorizadas. Registrar para cada operação: schema, efeitos, escopo, risco, confirmação, resposta, teste e skill aplicável. Não transformar leitura de instruções em permissão.
