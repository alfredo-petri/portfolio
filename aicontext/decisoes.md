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
