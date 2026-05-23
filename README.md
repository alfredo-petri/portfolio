<<<<<<< Updated upstream
# Alfredo-Portfolio-Blog-Platform
Production-ready Portfolio and Blog application built with Next.js, focused on clean architecture, content-driven design, SEO optimization, caching strategy, and incremental evolution from Markdown to Headless CMS.
=======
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

- Open Design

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

- MDX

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
>>>>>>> Stashed changes
