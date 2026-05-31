# Personal Technical Portfolio

> A personal portfolio and technical blog built as a real product: a place to demonstrate architecture, organization, quality, accessibility, performance, tests, DX, and technical decision-making.

## Purpose

This project is not only a public portfolio. It is a technical product designed to show how I make engineering decisions in a realistic frontend application.

The portfolio should demonstrate:

- Architecture
- Code organization
- Product quality
- Accessibility
- Performance
- Testing strategy
- Developer experience
- Technical decisions and trade-offs

## Development Approach

The project is developed with AI-assisted workflows and explicit engineering gates.

### AI Development Tools

- Codex
- Claude
- Gemini
- GitHub Copilot

### AI Development Framework

This project uses [`ai-dev-framework`](https://github.com/alfredo-petri/ai-dev-framework) as a development workflow reference.

The framework provides a portable structure for AI-assisted development with:

- Agents for high-level orchestration
- Sub-agents for focused engineering tasks
- Skills for reusable workflows
- Tools for atomic operations
- Quality gates before delivery

The goal is to keep AI-assisted work disciplined, reviewable, and aligned with the project architecture instead of treating AI output as unstructured code generation.

### Design

- UI UX Pro Max

### Design System

- Pattern: Typographic Minimalism — dark-mode primary
- Accent: cyan-500 (`#06b6d4`) / cyan-400 no dark
- Background dark: zinc-950 (`#09090b`)
- Foreground dark: zinc-50 (`#fafafa`)
- Border dark: zinc-800 (`#27272a`)
- Font: Geist Sans (corpo) + Geist Mono (código inline e blocos)
- Dark mode: system preference via `next-themes`
- Base palette: zinc (neutro), cyan (accent único)
- Tokens: CSS custom properties seguindo convenção shadcn/ui (`--background`, `--foreground`, `--primary`, `--border`, `--muted`, `--card`)

## Stack

### Core

- Next.js 15+
- TypeScript
- App Router

### UI

- Next.js
- TypeScript
- Tailwind CSS
- shadcn/ui
- TanStack Query
- React Hook Form
- Zod

### Blog Content

- MDX for editorial text
- Interfaces and adapters for content access and post rendering variations
- S3-compatible object storage for images and media
- Cloudflare R2 as the initial object storage adapter

### Quality

- ESLint
- Prettier
- Husky
- lint-staged

### Tests

- Vitest
- Testing Library
- Playwright

### Deploy

- Vercel

## Architecture

The chosen architecture is **feature-based**.

### Why Feature-Based?

- Scalable for a growing portfolio
- Organized around product areas
- Easy to maintain
- Good fit for a portfolio with projects, blog, contact, and technical content
- Keeps UI, logic, schemas, services, and tests close to the feature they support

### Planned Folder Structure

```txt
src/
├── app/
│   ├── blog/
│   ├── projects/
│   ├── about/
│   └── api/
│
├── components/
│
├── features/
│   ├── blog/
│   │   ├── content/
│   │   ├── repositories/
│   │   ├── renderers/
│   │   ├── storage/
│   │   └── components/
│   ├── projects/
│   └── contact/
│
├── lib/
│
├── services/
│
├── styles/
│
└── types/
```

### Interfaces and Adapters

The project should use interfaces and adapters as a recurring architecture pattern across features, services, content, storage, and rendering.

For the blog, this means the public UI should not depend directly on MDX files, database records, or a specific storage provider. The application should depend on stable contracts, while the implementation details live behind adapters.

## Blog Architecture

The blog uses a hybrid content architecture:

- **MDX for editorial text**
- **S3-compatible object storage for images and media**
- **Interfaces/adapters for content access, rendering, and storage**

The MVP uses MDX because it is simple, versioned in Git, fast, SEO-friendly, and easy to review through pull requests. Content access is isolated behind interfaces so the project can later migrate to a database plus object storage without changing the public blog UI.

### Content Source

MDX is the initial source for articles, but it must be hidden behind a repository interface.

```ts
interface PostRepository {
  listPosts(): Promise<PostSummary[]>
  getPostBySlug(slug: string): Promise<Post>
}
```

Initial implementation:

```txt
MdxPostRepository
```

Possible future implementation:

```txt
DatabasePostRepository
```

This keeps the rendering layer stable even if the content source changes later.

### Media Storage

Post text is stored as MDX. Images and other media should be stored in S3-compatible object storage from the beginning.

The first planned adapter is **Cloudflare R2**.

```ts
interface MediaStorage {
  getPublicUrl(key: string): string
  upload(file: File): Promise<{ key: string; url: string }>
}
```

Initial implementation:

```txt
R2MediaStorage
```

The goal is to keep media out of the Git repository while preserving a clean content authoring workflow.

### Post Images

MDX posts can use controlled React components for images instead of raw Markdown image syntax.

Example:

```mdx
<BlogImage
  src="blog/react-architecture/diagram.webp"
  alt="React architecture diagram"
  caption="Separation between UI, state, and data"
/>
```

The `src` value can be treated as a storage key resolved by `MediaStorage`, or as a public URL when the image is already hosted by the configured storage provider.

`BlogImage` should be responsible for:

- Image optimization
- Accessible `alt` text
- Optional captions
- Consistent spacing
- Semantic `figure` and `figcaption`

### Post Renderers

Posts should have a base renderer plus specific variations selected by `post.type`.

Supported initial variations:

- Article
- Case study
- Technical project
- Short note

Example:

```ts
type PostType = "article" | "case-study" | "technical-project" | "short-note"

interface PostRendererAdapter {
  type: PostType
  render(post: Post): React.ReactNode
}
```

The rendering flow should be:

```txt
PostBase
└── PostRendererAdapter selected by post.type
```

This allows each post type to share the same content pipeline while using different layouts, metadata emphasis, and supporting components.

## Engineering Priorities

When applicable, implementation should prioritize:

- Smart SSR
- Server Components
- Correct caching
- Optimized images
- Semantic HTML
- Real accessibility
- Strong performance
- Small and intentional client-side hydration

### Semantics

Use the correct HTML structure for the page and content model:

- `header`
- `nav`
- `main`
- `article`
- `aside`
- `footer`

### Accessibility

Accessibility should be treated as product quality, not as a checklist added at the end.

Priorities:

- Keyboard navigation
- Real focus states
- Correct contrast
- `aria-label` only when necessary
- Screen reader validation
- `eslint-plugin-jsx-a11y`

## Phase 1: MVP

The first phase focuses on a polished, technically solid portfolio and blog foundation.

### Features

#### 1. Excellent SEO

Use the Next.js Metadata API and related platform features for:

- Sitemap
- Robots
- Canonical tags
- Open Graph images
- Open Graph metadata for articles and projects
- Twitter Cards
- Structured Data with JSON-LD

#### 2. Performance

Performance should be measured and improved with Lighthouse and Core Web Vitals.

LCP priorities:

- Image optimization
- Server Components
- Lazy loading
- Correct cache strategy

CLS priorities:

- Font optimization
- Images with explicit `width` and `height`
- Consistent skeleton states

INP priorities:

- Strategic memoization
- Virtualization when needed
- Less hydration
- Correct state boundaries

#### 3. Real Accessibility

The MVP must be usable with keyboard navigation and screen readers, with visible focus states and correct semantic structure.

#### 4. Real Responsiveness

Layouts should be intentionally designed and verified for mobile, tablet, and desktop instead of relying only on default responsive classes.

#### 5. Dark Mode

Dark mode should be supported as a first-class UI mode with correct contrast and consistent component states.

#### 6. Internationalization

Internationalization should be planned with:

- `next-intl`
- Locale-aware routes and content
- Accessible language metadata

## Quality Workflow

### Husky Scripts

#### Pre-commit

Run fast checks only on staged files:

- Prettier
- ESLint
- lint-staged

Avoid in pre-commit:

- E2E tests
- Full builds
- Large test suites

#### Pre-push

Run broader checks before pushing:

- Complete test suite
- Typecheck in CI
- Build in CI

## Testing Strategy

### Setup

- Vitest
- JSDOM
- Testing Library
- Playwright

### Testing Principles

- Many unit tests for rules, utilities, hooks, and isolated logic
- Few strategic E2E tests for critical flows
- Do not try to test everything
- Avoid tests that only assert static content or trivial styling

### Playwright Scope

Keep the Playwright suite small and focused.

Critical flows:

- Navigation between home, blog, and projects
- Basic responsiveness
- Contact form
- Dark mode
- Essential SEO behavior

### What Not to Test

Avoid spending test effort on:

- Static article text
- MDX content itself
- Trivial CSS classes
- Purely static sections without behavior

### Test Examples

Unit tests:

- Hooks
- Utilities
- Validation rules
- Data formatting

E2E tests:

- Main navigation
- Critical user flows
- Contact flow
- Theme switching

## Blog Content Ideas

The blog should support technical articles that connect directly to the project's engineering themes.

### Frontend

- React architecture
- MDX vs CMS vs database-driven blog
- Re-render behavior
- Zustand vs Context
- TanStack Query
- Performance

### Mobile

- FlatList
- Expo vs React Native CLI
- Deep linking
- Accessibility

### Backend

- NestJS vs Fastify
- REST architecture
- Layer separation

### DevOps

- Docker
- CI/CD
- Next.js deploy
- Observability

## Deployment

The project is deployed on Vercel.

The deployment strategy should support:

- Preview deployments
- Production deployment
- SEO validation
- Performance checks
- CI quality gates

## Success Criteria

The project is successful when it clearly communicates both the final product and the engineering process behind it.

Key indicators:

- The architecture is easy to explain
- Features are organized by domain
- SEO and accessibility are intentional
- Performance decisions are documented
- Critical behavior is tested
- The project can be used as a technical case study
- The development workflow shows disciplined AI-assisted engineering
