# Architecture

## Estrutura de pastas

Feature-based — artefatos co-localizados por domínio.

```
src/
├── app/
│   ├── [locale]/              next-intl routing
│   │   ├── layout.tsx         locale layout + ThemeProvider
│   │   ├── page.tsx           home
│   │   ├── blog/
│   │   │   ├── page.tsx
│   │   │   └── [slug]/page.tsx
│   │   ├── projects/
│   │   │   └── page.tsx
│   │   ├── about/
│   │   │   └── page.tsx
│   │   └── api/
│   └── layout.tsx             root layout (html/body + Geist font)
│
├── components/                Reutilizáveis entre features
│
├── features/
│   ├── blog/
│   │   ├── components/
│   │   ├── hooks/
│   │   ├── repositories/      PostRepository interface + MdxPostRepository
│   │   ├── renderers/         PostRendererAdapter por post.type
│   │   ├── storage/           MediaStorage interface + R2MediaStorage
│   │   └── types/
│   ├── projects/
│   │   ├── components/
│   │   ├── hooks/
│   │   └── types/
│   └── contact/
│       ├── components/
│       ├── hooks/
│       └── types/
│
├── lib/                       Utilitários agnósticos de domínio
├── services/                  Serviços compartilhados cross-feature
├── styles/                    globals.css
└── types/                     Tipos globais e contratos cross-feature
```

## Padrão interface/adapter

**Regra**: Consumidores referenciam interfaces — nunca implementações concretas.

### Blog: PostRepository

```ts
interface PostRepository {
  listPosts(): Promise<PostSummary[]>
  getPostBySlug(slug: string): Promise<Post>
}

// Implementação inicial
class MdxPostRepository implements PostRepository { ... }

// Futura
class DatabasePostRepository implements PostRepository { ... }
```

### Blog: MediaStorage

```ts
interface MediaStorage {
  getPublicUrl(key: string): string
  upload(file: File): Promise<{ key: string; url: string }>
}

// Implementação inicial
class R2MediaStorage implements MediaStorage { ... }
```

### Blog: PostRendererAdapter

```ts
type PostType = "article" | "case-study" | "technical-project" | "short-note"

interface PostRendererAdapter {
  type: PostType
  render(post: Post): React.ReactNode
}

// Seleção por post.type
// PostBase → PostRendererAdapter selecionado por post.type
```

## Decisões arquiteturais

| Decisão | Escolha | Motivo |
|---------|---------|--------|
| Roteamento | App Router (Next.js 15) | Server Components, layouts aninhados, melhor SSR |
| i18n | next-intl com `[locale]` dinâmico | Locale-aware URLs desde o início, pt-BR default |
| Conteúdo blog | MDX em Git | Simples, versionado, SEO-friendly, revisável por PR |
| Imagens blog | Cloudflare R2 | Fora do Git, S3-compatible, interface estável |
| Dark mode | next-themes (system preference) | Respeita preferência do OS, zero flash |
| Fontes | Geist via next/font | Zero layout shift, auto-otimizado, nativo Vercel |
| Estado servidor | TanStack Query | Cache inteligente, sync com Server Components |
| Formulários | React Hook Form + Zod | Performance, validação tipada, DX excelente |
| Hidratação | Mínima | Server Components por padrão, 'use client' apenas quando necessário |

## Locales

- Default: `pt-BR`
- Suportado: `en`
- Rota: `/` → pt-BR, `/en` → inglês
- Middleware: `next-intl` em `middleware.ts`
- Mensagens: `src/messages/pt-BR.json`, `src/messages/en.json`

## Rendering strategy

- Pages: Server Components (SSR/SSG)
- Blog posts: SSG com `generateStaticParams` por slug
- Formulário de contato: Client Component isolado
- Data fetching: Server Components para listagens, TanStack Query para client-side interativo

## Contratos sensíveis

Alterar qualquer interface abaixo é breaking change — verificar todos os consumers antes:

- `PostRepository` → consumido por `src/features/blog/` e `src/app/[locale]/blog/`
- `MediaStorage` → consumido por `BlogImage` e renderers
- `PostRendererAdapter` → consumido por `PostBase`
- Locales (`pt-BR`, `en`) → consumido por `middleware.ts` e todos os layouts

## Features

*(Nenhuma documentada ainda — atualizar após cada feature entregue via skill `document-aicontext`)*
