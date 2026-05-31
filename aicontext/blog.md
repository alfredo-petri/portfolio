# Blog

## Arquitetura de conteúdo

Híbrida: MDX (texto) + Cloudflare R2 (imagens e mídia).

## Tipos de post

```ts
type PostType = "article" | "case-study" | "technical-project" | "short-note"
```

Cada tipo usa um `PostRendererAdapter` específico com layout e ênfase de metadados próprios.

## Interfaces principais

Ver `aicontext/architecture.md` para contratos completos de `PostRepository`, `MediaStorage` e `PostRendererAdapter`.

## Componentes planejados

| Componente | Propósito |
|------------|-----------|
| `BlogImage` | Imagem otimizada com alt, caption, figure/figcaption semântico |
| `PostBase` | Base de renderização — seleciona renderer por `post.type` |
| `PostList` | Listagem com estados loading/empty/error |

## BlogImage

Componente para imagens em MDX:

```mdx
<BlogImage
  src="blog/post-slug/image.webp"
  alt="Descrição acessível"
  caption="Legenda opcional"
/>
```

Responsabilidades:
- `src` tratado como chave de storage (`MediaStorage.getPublicUrl`)
- `next/image` para otimização automática
- `alt` obrigatório
- `figure` + `figcaption` para semântica

## SEO do blog

- `generateMetadata` por post com `title`, `description`, Open Graph, Twitter Card
- `generateStaticParams` para SSG por slug
- JSON-LD `Article` schema
- Canonical tags

## Features

*(Nenhuma documentada ainda — atualizar via `document-aicontext`)*
