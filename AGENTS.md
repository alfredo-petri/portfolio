# Agents Guide

Este arquivo define como agents de IA devem atuar neste repositório.

## Hierarquia

```
Agent (orchestrator)
  ├── Sub-agents (sub-agents/)
  │     └── Skills (skills/) + Tools (tools/)
  └── Skills e Tools diretamente quando aplicável
```

## Ordem de precedência

1. `constitution.md` — princípios imutáveis (prevalecem sempre)
2. Este `AGENTS.md` — regras operacionais e stack
3. Arquivos em `aicontext/` — contexto de domínio específico
4. `README.md` — propósito, estrutura e setup

## Regras operacionais

- Ler `constitution.md` antes de qualquer trabalho relevante
- Identificar o domínio afetado e abrir apenas o `aicontext/` necessário
- Inspecionar código e contratos existentes antes de propor mudanças
- Seguir o fluxo: `specification → contracts → planning → tasks → implementation`
- Não fazer mudanças silenciosas de contrato, payload ou comportamento documentado
- Toda ambiguidade de arquitetura, contrato ou regra de domínio bloqueia — questionar antes de implementar
- Manter `aicontext/` e `components-registry.md` atualizados após cada feature entregue

## Stack

| Camada | Tecnologia |
|--------|-----------|
| Framework | Next.js 15+ (App Router) |
| Linguagem | TypeScript strict |
| UI | Tailwind CSS + shadcn/ui |
| Temas | next-themes (system preference) |
| i18n | next-intl — pt-BR default, en segundo locale |
| Data fetching | TanStack Query + Server Components |
| Forms | React Hook Form + Zod |
| Blog | MDX + @tailwindcss/typography |
| Media | Cloudflare R2 (S3-compatible) |
| Testes | Vitest + Testing Library + Playwright |
| Deploy | Vercel |

## Design system

- Padrão: Typographic Minimalism — dark-mode primary
- Accent: `cyan-500` (#06b6d4) / `cyan-400` no dark
- Base: zinc-950/zinc-50 (dark/light)
- Fontes: Geist Sans + Geist Mono
- Dark mode: system preference via next-themes
- Tokens: CSS vars shadcn/ui convention — ver `aicontext/design-system.md`

## Arquitetura

- Feature-based: cada feature em `src/features/<nome>/`
- Padrão interface/adapter obrigatório para repositórios, serviços e integrações
- Server Components por padrão — Client Components apenas quando necessário
- Ver `aicontext/architecture.md` para decisões e contratos

## Mapa de contexto de domínio

| Domínio | Arquivo | Quando abrir |
|---------|---------|-------------|
| Design system | `aicontext/design-system.md` | Qualquer mudança visual ou de tokens |
| Arquitetura | `aicontext/architecture.md` | Novas features, padrões, interfaces |
| Blog | `aicontext/blog.md` | Features de blog, MDX, renderers, storage |
| Projetos | `aicontext/projects.md` | Features de showcase de projetos |
| Contato | `aicontext/contact.md` | Formulário de contato, validação |

## Componentes

- Todo novo componente → registrar em `components-registry.md` no mesmo changeset
- Componentes reutilizáveis entre features → `src/components/`
- Componentes de feature → `src/features/<nome>/components/`
- Sem lógica de negócio inline em componentes de UI

## Testes

- Regras de negócio → Vitest (unitário obrigatório)
- UI crítica → Testing Library (componente)
- Fluxos críticos → Playwright (E2E)
- Não testar: conteúdo MDX estático, CSS trivial, seções sem comportamento

## Commits

Conventional Commits em inglês:
```
feat(blog): add MDX post renderer with type variants
fix(contact): validate email format before submission
chore(setup): configure Husky pre-commit hooks
docs(readme): add architecture diagram
```
