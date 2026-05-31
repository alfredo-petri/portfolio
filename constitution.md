# Constitution — Engineering Principles

**Version**: 1.0.0
**Status**: Active

Este documento define os princípios de engenharia imutáveis deste projeto. Prevalece sobre convenções locais, preferências situacionais e pressão de prazo.

---

## I. Finalidade

Portfolio técnico pessoal e blog — construído como produto real para demonstrar arquitetura, organização de código, qualidade, acessibilidade, performance, testes, DX e tomada de decisão técnica.

**Tipo**: Web app (Next.js SSR + Server Components) — portfolio público, sem autenticação.
**Audiência do produto**: Engenheiros seniores e engineering managers avaliando capacidade técnica.
**Audiência do código**: Agentes AI e o próprio desenvolvedor — código deve ser legível, justificável e auditável.

**Racional**: O projeto é simultaneamente produto e portfólio de engenharia. Toda decisão técnica deve ser defensável como exemplo de boas práticas — não apenas funcionar, mas demonstrar raciocínio de engenharia.

---

## II. Tipagem e Qualidade de Código

- Linguagem: TypeScript com `strict: true`
- `any`, `@ts-ignore` e type assertions desnecessárias são **proibidos** — qualquer uso exige comentário documentando o motivo
- Sem `var` — usar `const` e `let`
- Sem `==` / `!=` — usar `===` / `!==`
- Preferir arrow functions
- Sem funções inline em JSX que causam re-render desnecessário
- Sem manipulação direta do DOM quando Next.js/React gerencia o ciclo de vida
- Imports organizados: externos → internos (`@/`) → relativos (`./`)

**Nomenclatura**:
- Componentes: `PascalCase` (`UserCard.tsx`)
- Arquivos: `kebab-case` (`user-card.tsx`)
- Hooks: `camelCase` com prefixo `use` (`usePostList.ts`)
- Tipos/Interfaces: `PascalCase` (`PostSummary`, `IPostRepository`)
- Funções e variáveis: `camelCase`
- Constantes: `UPPER_SNAKE_CASE`

**Racional**: TypeScript strict garante que o código sirva como documentação executável. Nomenclatura consistente reduz fricção cognitiva para qualquer leitor — humano ou AI.

---

## III. Arquitetura e Separação de Responsabilidades

**Estrutura**: Feature-based

```
src/
├── app/               Next.js App Router (rotas e layouts)
│   ├── [locale]/
│   │   ├── blog/
│   │   ├── projects/
│   │   ├── about/
│   │   └── api/
├── components/        Componentes reutilizáveis entre features
├── features/          Features organizadas por domínio
│   ├── blog/
│   │   ├── components/
│   │   ├── hooks/
│   │   ├── repositories/
│   │   ├── renderers/
│   │   ├── storage/
│   │   └── types/
│   ├── projects/
│   └── contact/
├── lib/               Utilitários agnósticos de domínio
├── services/          Serviços compartilhados
├── styles/            globals.css e tokens
└── types/             Tipos globais e contratos cross-feature
```

**Separação**:
- Componentes de UI focam em renderização e orquestração simples
- Lógica de negócio, transformações e estado não trivial ficam em hooks (`use*`) ou services
- Toda integração, repositório ou abstração segue o **padrão interface/adapter** (ver seção VI)

**Racional**: Feature-based mantém artefatos relacionados juntos, reduz acoplamento entre domínios e facilita rastreamento de impacto de mudanças.

---

## IV. Stack Oficial

| Camada | Tecnologia |
|--------|-----------|
| Framework | Next.js 15+ (App Router) |
| Linguagem | TypeScript (strict) |
| UI | Tailwind CSS + shadcn/ui + Radix UI |
| Temas | next-themes (system preference) |
| i18n | next-intl (pt-BR default, en) |
| Data fetching | TanStack Query + Server Components |
| Forms | React Hook Form + Zod |
| Blog | MDX + @tailwindcss/typography |
| Media storage | Cloudflare R2 (via @aws-sdk/client-s3) |
| Fontes | Geist Sans + Geist Mono (next/font) |
| Testes unitários | Vitest + Testing Library |
| Testes E2E | Playwright |
| Qualidade | ESLint + Prettier + Husky + lint-staged |
| Deploy | Vercel |

Antes de introduzir qualquer dependência nova: verificar se a stack existente já resolve o problema. Novas dependências exigem justificativa técnica documentada.

---

## V. Regras de Domínio

- Nenhuma credencial, chave de API ou segredo é commitado — tudo via variáveis de ambiente
- Dados pessoais (PII) nunca aparecem em logs
- Ações destrutivas ou irreversíveis exigem confirmação explícita do usuário
- Validação de inputs feita no servidor com Zod, independente de validação no cliente

**Contratos estáveis**:
- `PostRepository` interface é o contrato de acesso a conteúdo do blog — UI nunca importa implementação concreta (`MdxPostRepository`) diretamente
- `MediaStorage` interface é o contrato de acesso a mídia — UI nunca importa `R2MediaStorage` diretamente
- Alterações de interface são breaking changes — tratar como tal

---

## VI. Padrão Interface/Adapter

Toda integração, repositório ou abstração nova segue:

1. **Contrato primeiro** — interface define o comportamento antes de qualquer implementação
2. **Implementação como adapter** — toda classe concreta é um adapter que satisfaz o contrato
3. **Consumo pelo contrato** — código consumidor referencia a interface, nunca o adapter direto

Aplicações obrigatórias neste projeto:
- `PostRepository` → `MdxPostRepository` (futuro: `DatabasePostRepository`)
- `MediaStorage` → `R2MediaStorage`
- `PostRendererAdapter` → implementações por `post.type`

---

## VII. Qualidade, Testes e Fluxo

**Commits**: Conventional Commits em inglês
```
feat(blog): add MDX post renderer with type variants
fix(contact): validate email format before submission
docs(readme): update architecture diagram
```

**Fluxo de desenvolvimento**: Spec-driven
```
specification → contracts → planning → tasks → implementation
```
Nenhuma implementação começa sem spec e plano aprovados.

**Testes obrigatórios**:
- Regras de negócio → teste unitário (Vitest)
- Hooks e utilitários → teste unitário
- UI crítica (formulários, navegação, tema) → teste de componente
- Fluxos críticos → E2E (Playwright): navegação, formulário de contato, dark mode, responsividade

**Não testar**: Conteúdo estático de artigos MDX, CSS trivial, seções sem comportamento.

**Pre-commit** (Husky): Prettier + ESLint + lint-staged (apenas staged files)
**Pre-push**: Suite de testes completa + typecheck + build

---

## VIII. UX e Interface

**Estados obrigatórios** — toda operação assíncrona > 200ms e toda listagem:
- Loading — skeleton screen ou spinner contextual
- Error — mensagem acionável (não "algo deu errado")
- Empty — estado de vazio descritivo
- Success — confirmação visual após ação completada

**Acessibilidade** (tratada como qualidade de produto):
- Navegação por teclado funcional
- Focus states visíveis (`focus-visible:ring-2 ring-primary`)
- Contraste correto em ambos os modos (dark/light)
- `aria-label` apenas quando necessário
- HTML semântico: `header`, `nav`, `main`, `article`, `aside`, `footer`
- `eslint-plugin-jsx-a11y` obrigatório

**Design system**: Typographic Minimalism — dark-mode primary
- Accent: `cyan-500` / `cyan-400` (dark)
- Fontes: Geist Sans (corpo) + Geist Mono (código)
- Tokens: CSS custom properties shadcn/ui convention

**Performance** (requisito de produto):
- Server Components por padrão — Client Components apenas quando necessário
- Imagens otimizadas com `next/image` e `width`/`height` explícitos
- Lazy loading estratégico
- Core Web Vitals monitorados (Lighthouse + Vercel Analytics)

**Racional**: Portfolio público é o primeiro contato com o trabalho do desenvolvedor. Acessibilidade ruim e estados de loading ausentes contradizem a proposta do projeto.

---

## IX. Governança

Este documento é alterado apenas por decisão explícita do desenvolvedor. Conflito entre este documento e qualquer outro contexto é resolvido em favor deste.

Para propor emenda: documentar motivação e impacto antes de aplicar.
