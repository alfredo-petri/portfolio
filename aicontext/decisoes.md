# Decisões de engenharia

## 2026-12-20 — Emenda 2.0 e transição

O portfólio passou a incluir CMS multilíngue, colaboradores, personalização, agentes e operação própria. A versão anterior da constituição descrevia apenas um site público. A emenda aprovada mantém contratos, tipagem, acessibilidade, privacidade e aprovações; substitui as escolhas abaixo. Para consultar o bootstrap original, use o histórico Git até `418fcaa`.

| Decisão | Alternativa avaliada | Impacto |
| --- | --- | --- |
| Astro com ilhas React + Fastify e worker | Next.js completo ou dois frameworks de páginas | Conteúdo majoritariamente estático e administração independente; migrar roteamento, fontes, imagens, lint e tema. |
| PostgreSQL, Drizzle, Tiptap JSONB | MDX no Git como fonte editorial | Publicação sem rebuild, tradução e revisão transacionais. Blocos interativos cadastrados em código. |
| pg-boss | Adicionar Redis e BullMQ de saída | Menos serviços; reavaliar cache distribuído, limites e filas com métricas de carga. |
| Inglês padrão e pt-BR secundário | Ordem inversa | Localizar URLs e migrar referências anteriores explicitamente. |
| VPS Docker + Nginx + SigNoz | Hospedagem gerenciada | Controle de entrega e telemetria; manutenção, certificados, restauração e capacidade passam a ser responsabilidade do operador. |
| Better Auth e políticas contextuais | Perfix | Autoria, idioma e aprovação dependem do recurso. Perfix estava `UNLICENSED` na avaliação. |
| AI SDK e módulos selecionados de Integrações | Transplantar a central | Evitar vínculos com Next e Mongoose; propor adapters reutilizáveis quando validados. |
| Bibliotecas MIT em repositórios próprios | Submodules e cópia de fontes | Consumo por tag com pnpm e compatibilidade independente. Reutilizar o leitor do Morphic em vez de manter três servidores iguais. |
| DDD + SDD + TDD e Changesets | Plano informal e notas apenas por commits | Aprovar contratos, validar comportamento e registrar versões. Build e E2E completos migram do pre-push para CI. |

O novo guia de infraestrutura substitui o checklist histórico. Ele não atesta migração de DNS, emissão de certificados ou funcionamento em produção.

## 2026-12-20 — Web em Astro e exceções transitórias até a P3

A [spec 002](../specs/002-web-astro.md) foi aprovada com todas as recomendações. Enquanto a hospedagem continuar na Vercel (plano Hobby), duas exceções à constituição valem **somente até a entrega da P3** (containers, telemetria e entrega). A P3 precisa encerrá-las e atualizar este registro.

| Exceção | Regra afetada | Motivo | Encerramento |
| --- | --- | --- | --- |
| E2E sobre `astro preview`; a Vercel reconstrói a `main` em vez de promover o artefato validado; bloqueio de merge por convenção e revisão, sem proteção de branch | Constituição VIII e [releases](releases.md), item 2 | Não há imagem de release antes da P3, e o repositório privado sem plano pago não tem proteção de branch | Imagem testada e promovida pelo digest, com CI bloqueando a promoção |
| Web sem Web Vitals reais nem erros JS exportados; apenas versão e SHA no HTML e medição de laboratório | Constituição VII e [observabilidade](observabilidade.md) | Não há coletor antes da P3 | Exportação OTLP para o SigNoz |

Os redirecionamentos antigos usam `redirects` do `vercel.json` sem `trailingSlash`, em regras ordenadas, com 307 no 0.3.0. A reversão de produção usa o Instant Rollback com os passos da spec, que incluem desfazer o rollback para reativar a publicação automática.
