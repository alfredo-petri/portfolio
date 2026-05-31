# Projects

## Propósito

Showcase de projetos técnicos com filtro por stack/tecnologia.

## Layout

Bento grid na listagem:
```
grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4
```

Cards com `border border-border bg-card` — padrão flat sem shadow.

## Estrutura de dados planejada

```ts
interface Project {
  slug: string
  title: string
  description: string
  stack: string[]
  links: { github?: string; live?: string }
  featured: boolean
  type: "web" | "mobile" | "api" | "library" | "other"
}
```

## Features

*(Nenhuma documentada ainda — atualizar via `document-aicontext`)*
