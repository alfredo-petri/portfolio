# 002 — Web em Astro no workspace

**Aprovada em 2026-12-20** pelo proprietário, com as recomendações de Q1 a Q15 ([decisões](#decisões-aprovadas)). Implementada na branch `feat/web-astro` (PR #2), em revisão. Pendentes antes do merge: revisão humana de CA-12 (leitor de tela e zoom de 200%, com roteiro no PR). Pendentes por desenho até depois do merge: CA-04 (smoke em produção) e CA-20 (deploy e reversão). Migrar a web do protótipo Next.js para `apps/web` com Astro e ilhas React, aplicar o contrato de URLs aprovado e instalar a CI de produto e o Changesets. É a primeira implementação depois da [fundação](001-foundation.md). Base: `main` em `483c007`. A política de deploy definida aqui vale até a migração para a VPS.

## Contexto

- O protótipo (removido na T8; histórico Git até `483c007`) usava Next 16, `next-intl` com `pt-BR` padrão e prefixo obrigatório (`/en`, `/pt-BR`), detecção de idioma por `Accept-Language` e cookie `NEXT_LOCALE`, `next-themes` com `disableTransitionOnChange` e Geist via `next/font`. Tinha uma Home com o texto fixo “Alfredo - Portfolio” e mensagens de metadados e navegação. O `<html>` não declarava `lang`.
- A [arquitetura](../aicontext/arquitetura.md) e a [internacionalização](../aicontext/internacionalizacao.md) já aprovaram Astro + React, Tailwind v4, shadcn/ui, Radix, `en` em `/` e `pt-BR` em `/pt-br`.
- A Vercel publica a `main` em produção automaticamente a partir da raiz, sem `vercel.json`. O projeto está no plano Hobby, e as prévias exigem login (Deployment Protection). Até a P3, a URL de verificação da produção é o alias público `https://portfolio-gules-omega-42.vercel.app`, identificado pelo SHA exposto no HTML (R20). O domínio canônico `https://alfredopetri.dev.br` (usado em `site`, canonical, `og:url`, `hreflang` e sitemap) aponta para a VPS, cujo Nginx faz proxy para esse alias até a P3 ([infraestrutura](../aicontext/infraestrutura.md)). A migração para VPS pertence às etapas P3 e P7.
- O [workflow documental](../.github/workflows/docs.yml) obtém o Morphic pela tag `v0.1.0`. O `docs:mcp` e o `docs:check` executam `../morphic`, um checkout irmão que pode estar em outra branch. A tag `v0.1.0` aponta para `7194e76e11d771e7c57df5d3727bdee0f207452c`.
- Não há CI de produto. `pnpm test` usa `--passWithNoTests` e JSDOM. O [guia de desenvolvimento](../aicontext/desenvolvimento.md) recomenda `pnpm add`, que falha na raiz de um workspace sem `-w` ou `--filter`.

## Escopo

**Inclui:** `apps/web` (Astro, ilhas React, Tailwind v4, shadcn/ui, Radix), rotas `/` e `/pt-br`, redirecionamentos das URLs antigas, tema pessoal, metadata/SEO por idioma, navegação acessível, remoção de Next/MDX depois de demonstrada a paridade, remoção de dependências sem uso, CI de produto, Changesets, pin reprodutível do leitor MCP, correção do guia de pnpm e configuração de deploy na Vercel.

**Exclui:** `apps/api`, `apps/worker` e pacotes de domínio (P2, spec 003 reservada), containers, GHCR, VPS, Nginx e SigNoz (P3/P7), conteúdo das páginas Sobre, Projetos, Blog e Contato, CMS, `/admin` e Morphic executável.

## Invariantes

1. Inglês é o padrão sem prefixo, e `pt-BR` usa o prefixo `/pt-br`. O identificador de idioma (`en`, `pt-BR`) não é o segmento de URL.
2. Toda URL antiga que já foi pública (`/en`, `/pt-BR` e seus subcaminhos, com ou sem barra final) chega ao destino canônico pela cadeia declarada no [contrato](#redirecionamentos-antigos), que é de um salto pela decisão Q1. Toda cadeia termina, sem loop. Composições que nunca existiram, como `/en/pt-BR`, têm a cadeia declarada no contrato. Na Vercel, o `source` de `redirects` diferencia maiúsculas, e o modelo de teste usa a mesma semântica.
3. A troca de idioma usa o ID da rota, nunca substituição textual do caminho.
4. Nenhuma string de interface fica fora dos catálogos. Os dois catálogos têm as mesmas chaves e nenhum valor vazio.
5. Os valores dos tokens CSS (OKLCH), as fontes Geist e o seletor `.dark` permanecem iguais aos do protótipo. Mudança visual não faz parte desta spec.
6. A preferência de tema já salva continua válida: chave `theme` em `localStorage`, valores `light`, `dark` ou `system`. Ausente ou inválida equivale a `system`.
7. O Portfolio tem um único `pnpm-lock.yaml`, na raiz. O `package.json` da raiz mantém `name` e a `version` do produto, que é o que o `docs_version` do leitor MCP informa.
8. A `main` continua publicável a cada merge. A produção nunca fica sem build válido entre commits da `main`. Depois de qualquer reversão, a publicação automática da `main` precisa voltar a funcionar.
9. Prévias e builds fora de produção não são indexáveis.
10. O `vercel.json` contém apenas campos aceitos pelo schema oficial.

## Requisitos

| ID | Requisito |
| --- | --- |
| R1 | Workspace com `apps/web` (`@portfolio/web`, privado). A raiz contém apenas orquestração, ferramentas compartilhadas, governança e documentação. |
| R2 | Astro com saída estática na P1 (ver Q2), ilhas React só onde houver interação, Tailwind v4 via plugin Vite, shadcn/ui com Radix e `components.json` em `apps/web`. |
| R3 | Roteamento i18n do Astro com `en` sem prefixo e `pt-BR` em `pt-br`. Registro tipado de rotas por ID. URL canônica sem barra final, exceto `/`. |
| R4 | Catálogos `en` e `pt-BR` tipados. O inglês define o tipo e o português precisa satisfazê-lo na checagem de tipos. Acessor `t(locale, chave)` próprio, sem biblioteca de i18n. |
| R5 | Lista única e ordenada de regras de redirecionamento, independente de plataforma. O `vercel.json` é gerado dela, e o mesmo gerador poderá emitir a configuração do Nginx na P3. Um modelo de teste compila o `vercel.json` com `@vercel/routing-utils` na mesma ordem da plataforma e percorre as cadeias. |
| R6 | Tema claro, escuro e sistema: script inline síncrono no início do `<head>`, antes de qualquer folha de estilo, e ilha `ThemeToggle` com Radix `DropdownMenu`. Durante a troca, as transições CSS ficam suspensas, como no `disableTransitionOnChange` atual. Respeitar `prefers-reduced-motion` e `color-scheme`. |
| R7 | Layout com `header`, `nav`, `main` e `footer`, link “pular para o conteúdo”, alternador de idioma como link HTML (`hreflang`, `lang`) sem hidratação, foco visível com o token de anel e WCAG 2.2 AA nos dois temas. |
| R8 | SEO por idioma: `html[lang]`, `title`, `description`, canonical absoluto em `https://alfredopetri.dev.br`, `hreflang` recíproco com `x-default` para `/`, Open Graph (`og:locale` `en_US`/`pt_BR` e alternativo), Twitter Card, JSON-LD `WebSite`, `robots.txt` e sitemap com as duas línguas. |
| R9 | Fora de produção (`VERCEL_ENV` diferente de `production` ou ausente), gerar `robots.txt` com `Disallow: /` e `<meta name="robots" content="noindex">`. |
| R10 | Página 404 em HTML semântico com retorno às Homes dos dois idiomas (ver Q14). |
| R11 | Remover Next, `next-intl`, `next-themes`, MDX, `eslint-config-next`, `middleware.ts`, `next.config.ts`, a configuração PostCSS e os SVGs de boilerplate depois da paridade. O `favicon.ico` passa para `apps/web/public`. |
| R12 | Remover as dependências sem uso na web, como exige a Constituição I: `@aws-sdk/client-s3`, TanStack Query e devtools, React Hook Form, `@hookform/resolvers`, `gray-matter`, `reading-time`, MDX e `zod`. Cada etapa futura as reintroduz quando houver uso. |
| R13 | CI de produto em PR e push na `main`: `pnpm install --frozen-lockfile`, lint, formato, tipos (`tsc` e `astro check`), Vitest, build e Playwright. Sem `--passWithNoTests`. |
| R14 | Vitest com Happy DOM, Testing Library, `user-event` e `jest-dom` para React. Ambiente Node para módulos puros. Container API do Astro para cabeçalho e SEO renderizados. |
| R15 | Playwright nos fluxos críticos em celular, tablet e desktop, com verificação automática de acessibilidade (axe). |
| R16 | Changesets configurado. A CI exige um changeset em PR com mudança de código, e alterações apenas documentais ficam dispensadas, conforme [releases](../aicontext/releases.md). |
| R17 | Leitor MCP fixado pelo SHA `7194e76e11d771e7c57df5d3727bdee0f207452c` (v0.1.0) no workflow e localmente, sem depender de `../morphic` (ver Q8). |
| R18 | O guia de desenvolvimento passa a documentar `pnpm --filter <pacote> add`, `pnpm add -Dw` para ferramentas da raiz e as regras de lockfile desta spec. |
| R19 | Deploy na Vercel configurado por arquivo versionado, com publicação automática da `main` preservada e procedimento de reversão que a restaura. |
| R20 | Expor o SHA do commit e a versão do produto no HTML (`<meta name="version">`) para verificar qual build está em produção. |
| R21 | Atualizar na mesma entrega os guias e documentos afetados: README, `docs/usage.md`, `docs/mcp.md`, `docs/releases.md`, arquitetura, design system (registro), internacionalização, testes, releases, infraestrutura, desenvolvimento e decisões. Validar o manual pelo MCP. |

## Contratos

### Rotas

| ID | `en` | `pt-BR` | Estado na P1 |
| --- | --- | --- | --- |
| `home` | `/` | `/pt-br` | Implementar |
| `about` | `/about` | `/pt-br/sobre` | Reservado, sem página nem link |
| `projects` | `/projects` | `/pt-br/projetos` | Reservado, sem página nem link |
| `blog` | `/blog` | `/pt-br/blog` | Reservado, sem página nem link |

```ts
type Locale = "en" | "pt-BR"
const DEFAULT_LOCALE: Locale = "en"
const LOCALE_PREFIX: Record<Locale, string> = { en: "", "pt-BR": "/pt-br" }
type RouteId = "home" // novas páginas ampliam a união nas specs próprias
localizePath(id: RouteId, locale: Locale): string // "/" | "/pt-br"
alternates(id: RouteId, site: URL): ReadonlyArray<{ hreflang: Locale | "x-default"; href: string }> // absolutos
```

### Redirecionamentos antigos

**Semântica da Vercel**, verificada na [documentação do `vercel.json`](https://vercel.com/docs/project-configuration/vercel-json) e no `@vercel/routing-utils` 6.6.4:

- O objeto de `redirects` aceita apenas `source`, `destination`, `permanent`, `statusCode`, `has` e `missing`, com `additionalProperties: false` no [schema](https://openapi.vercel.sh/vercel.json). `caseSensitive` existe só nos bulk redirects (`bulkRedirectsPath`), que não aceitam curingas. A spec não usa esse campo.
- O `source` de `redirects` diferencia maiúsculas, conforme a seção *Case sensitivity* da documentação. O `routing-utils` compila as regras com `sensitive: true`. Assim, `/pt-br` não casa com `/pt-BR`.
- O `getTransformedRoutes` coloca as rotas de `trailingSlash` antes de `redirects`. Com `trailingSlash: false`, há uma regra 308 `^/(.*)/$ → /$1`, que é aplicada primeiro.
- Um destino com parâmetro vazio mantém a barra: `/pt-BR/:path*` leva `/pt-BR` para `/pt-br/`. Por isso, as regras exatas vêm antes das regras com curinga.

**Regras (Q1),** em ordem, sem `trailingSlash` no `vercel.json`. `S` é o status de Q3 (307 no 0.3.0), e `permanent` é `false` para 307 e `true` para 308:

| # | `source` | `destination` | Status |
| --- | --- | --- | --- |
| 1 | `/pt-BR` | `/pt-br` | S |
| 2 | `/pt-BR/` | `/pt-br` | S |
| 3 | `/pt-BR/:path+/` | `/pt-br/:path+` | S |
| 4 | `/pt-BR/:path+` | `/pt-br/:path+` | S |
| 5 | `/en/:path*/` | `/:path*` | S |
| 6 | `/en/:path*` | `/:path*` | S |
| 7 | `/:path+/` | `/:path+` | 308 (canonicalização, não é legado) |

**Cadeias esperadas.** Resultado da simulação local das regras acima, compiladas pelo `routing-utils`:

| Requisição | Saltos | Cadeia |
| --- | --- | --- |
| `/en`, `/en/` | 1 | S → `/` |
| `/en/x`, `/en/x/` | 1 | S → `/x` |
| `/pt-BR`, `/pt-BR/` | 1 | S → `/pt-br` |
| `/pt-BR/x`, `/pt-BR/x/` | 1 | S → `/pt-br/x` |
| `/pt-br/`, `/x/` | 1 | 308 → `/pt-br`, `/x` |
| `/`, `/pt-br`, `/PT-BR` | 0 | Sem redirecionamento (`/PT-BR` é 404) |
| `/en/pt-BR`, `/en/pt-BR/` | 2 | S → `/pt-BR` → S → `/pt-br` (ver Q4) |
| `/en/en`, `/en/en/` | 2 | S → `/en` → S → `/` |

**Alternativa rejeitada em Q1 (`trailingSlash: false`).** As regras 1, 4 e 6 continuam, e a regra 7 sai. Variantes com barra final passam a ter dois saltos com o primeiro permanente: `/pt-BR/` → 308 `/pt-BR` → S `/pt-br`, `/en/` → 308 `/en` → S `/`, `/en/x/` → 308 `/en/x` → S `/x`, `/pt-BR/x/` → 308 `/pt-BR/x` → S `/pt-br/x`. Essa alternativa exigiria restringir o invariante 2 às URLs sem barra final.

A query string é preservada. `/` deixa de redirecionar para `/pt-BR` e passa a servir o inglês (ver Q5). As regras não geram páginas de redirecionamento do Astro. Isso evita `dist/pt-BR` e `dist/pt-br` no mesmo build, que colidem em sistemas de arquivos sem distinção de maiúsculas.

```ts
type RedirectRule = { source: string; destination: string; kind: "legacy" | "canonical" }
const REDIRECT_RULES: ReadonlyArray<RedirectRule> // ordem significativa
toVercelRedirects(rules, legacyPermanent: boolean): VercelRedirect[]
// somente em teste: compila com routing-utils e segue a cadeia, com limite de 5 saltos
followVercelChain(config: VercelConfig, path: string): ReadonlyArray<{ status: number; location: string }>
```

### Catálogos de mensagens

Arquivos `apps/web/src/i18n/messages/en.json` e `pt-BR.json`. As chaves existentes são preservadas e as novas estão marcadas com `+`:

```json
{
  "metadata": { "title": "…", "description": "…" },
  "nav": { "label": "+", "home": "+", "blog": "…", "projects": "…", "about": "…", "contact": "…" },
  "a11y": { "skipToContent": "+" },
  "language": { "label": "+", "switchTo": "+" },
  "theme": { "label": "+", "light": "+", "dark": "+", "system": "+" },
  "home": { "heading": "+ “Alfredo - Portfolio” nas duas línguas (paridade)" },
  "notFound": { "title": "+", "description": "+", "backHome": "+" }
}
```

### Tema

`localStorage.theme ∈ {"light","dark","system"}`. O tema resolvido aplica `class="dark"` e `style="color-scheme"` em `<html>` antes da primeira pintura. Mudanças do sistema são acompanhadas quando o modo é `system`. Sem acesso a `localStorage` (bloqueado), o tema segue o sistema sem erro. Durante a troca, as transições ficam suspensas até o próximo frame.

### Workspace e fronteira com a P2

```text
/                      workspace: orquestração, ferramentas comuns, governança, docs
├─ package.json        name "portfolio", version do produto, scripts `pnpm -r`
├─ pnpm-workspace.yaml apps/*, packages/* (já existente)
├─ pnpm-lock.yaml      único
├─ .changeset/         config e changesets
├─ .github/workflows/  docs.yml (pin por SHA) e ci.yml (P1)
├─ vercel.json         gerado das regras de redirecionamento (P1)
├─ apps/web            P1, @portfolio/web
├─ apps/api            P2, @portfolio/api
├─ apps/worker         P2, @portfolio/worker
└─ packages/           nenhum criado pela P1
```

- **Coordenação confirmada entre as etapas:** os nomes são `@portfolio/web`, `@portfolio/api` e `@portfolio/worker`. A P1 integra primeiro, e a P2 depende do Changesets e do job de CI entregues aqui.
- A P1 não cria `apps/api`, `apps/worker` nem `packages/*`. Locales e catálogos ficam em `apps/web` até haver um segundo consumidor. A extração para `packages/i18n` cabe à spec desse consumidor, coordenada com a web.
- Os scripts da raiz executam `pnpm -r --if-present <script>`. Assim, pacotes da P2 entram na CI sem editar `ci.yml`, desde que exponham `lint`, `type-check`, `test` e `build`.
- Arquivos compartilhados que as duas etapas podem tocar: `package.json` da raiz, `pnpm-workspace.yaml` (`allowBuilds`), `pnpm-lock.yaml`, `.changeset/config.json`, configs de ESLint, Prettier e TypeScript base, `.github/workflows/ci.yml` e `aicontext/INDEX.md`. Cada etapa faz nesses arquivos a menor alteração possível.

### Regras de lockfile

1. Um lockfile, sem edição manual e sem lockfile de outro gerenciador. A versão do pnpm vem de `packageManager`.
2. Dependência de app: `pnpm --filter @portfolio/<app> add <pkg>` (ou `add -D`). Ferramenta da raiz: `pnpm add -Dw <pkg>`. Nunca instalar dependência de app na raiz.
3. Manifesto e lockfile mudam no mesmo commit, em `chore(deps)` ou junto da feature que usa a dependência.
4. Em conflito no rebase, adotar o `pnpm-lock.yaml` da `main`, rodar `pnpm install` para reaplicar os manifestos da branch, conferir com `pnpm install --frozen-lockfile` e revisar o diff. Nunca resolver o lockfile linha a linha.
5. Cada entrada de `allowBuilds` traz justificativa no guia de infraestrutura e passa pela revisão das duas etapas.
6. A etapa que integra depois rebaseia sobre a `main` e reexecuta a CI completa.

### Deploy na Vercel

> **Precedência:** enquanto durar a [exceção temporária da Spec 005](005-site-publico.md#exceção-temporária-na-vercel), ela prevalece sobre o `buildCommand` do exemplo abaixo.

`vercel.json` na raiz, gerado. O Root Directory do projeto continua `.`:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": "astro",
  "installCommand": "pnpm install --frozen-lockfile",
  "buildCommand": "pnpm --filter @portfolio/web build",
  "outputDirectory": "apps/web/dist",
  "redirects": [
    { "source": "/pt-BR", "destination": "/pt-br", "permanent": false },
    { "source": "/:path+/", "destination": "/:path+", "permanent": true }
  ]
}
```

O exemplo mostra só a primeira e a última das 7 regras e usa 307 para `S`. Node 26 (o padrão da Vercel e o declarado em `engines`). Com o `vercel.json` no mesmo commit que remove o Next, o merge troca o build de forma atômica.

**Bloqueio por CI.** Em repositório privado sem plano pago, o GitHub não oferece proteção de branch nem rulesets, e a Vercel constrói a `main` independentemente da CI. Na P1, o bloqueio é por convenção: só integrar PR com CI verde no SHA do topo do PR, e o revisor registra o link da execução na aprovação. Se a CI falhar na `main`, aplica-se a reversão abaixo. É uma exceção à Constituição VIII, listada em Q6.

### Leitor MCP (Q8)

`pnpm docs:setup` prepara `.cache/morphic` (ignorado pelo Git) no SHA `7194e76e11d771e7c57df5d3727bdee0f207452c` (v0.1.0), confere `git rev-parse HEAD` e instala com `--frozen-lockfile`. `docs:mcp` e `docs:check` usam esse diretório e aceitam `MORPHIC_DIR` como substituto explícito, que também tem o SHA conferido. O SHA fica só em `morphicReader` do `package.json`: o workflow documental executa `pnpm docs:setup` e não repete o SHA. Um teste (`scripts/docs-reader.test.mts`) confere o formato do SHA, a ausência de outro pin no workflow, a correspondência com esta spec e a recusa de um checkout em outro commit.

## Critérios de aceite

| ID | Verificação | Resultado esperado |
| --- | --- | --- |
| CA-01 | `pnpm install --frozen-lockfile` em clone limpo | Sucesso, com um só lockfile na raiz e sem `apps/api` ou `apps/worker` criados pela P1 |
| CA-02 | Vitest: `followVercelChain` sobre o `vercel.json` gerado, para cada linha da tabela de cadeias | Número de saltos, status e `Location` iguais aos da tabela. Para uma amostra de caminhos com `/en`, `/pt-BR` e `/pt-br` combinados, com e sem barra final, a cadeia termina em até 2 saltos. Nenhum destino de regra `legacy` é reescrito por outra regra `legacy` |
| CA-03 | Vitest: validade do `vercel.json` | É igual ao gerado. Valida contra uma cópia versionada do schema oficial (`https://openapi.vercel.sh/vercel.json`, com a data da cópia registrada), sem propriedades extras. `getTransformedRoutes` não retorna erro |
| CA-04 | Smoke HTTP (`pnpm smoke:redirects <url>`, sem seguir redirecionamentos) | Cada linha da tabela de cadeias responde com os mesmos saltos, status e `Location`. `/`, `/pt-br` e `/sitemap-index.xml` respondem 200. Roda logo após o merge contra o alias público de produção `https://portfolio-gules-omega-42.vercel.app`, sem SSO, porque as prévias e as demais URLs da Vercel exigem login (Q7). Antes do smoke, o `<meta name="version">` do alias precisa trazer o SHA do merge (`pnpm smoke:redirects <url> --expect-sha <sha>`, que lê o HTML por GET). Os argumentos são validados estritamente: `--expect-sha` sem valor, com forma `=` vazia, SHA fora de 40 hexadecimais, opção repetida ou desconhecida encerra com status 2. Um `Location` com outra origem, como o alias vazando pelo proxy do domínio, conta como falha. Em seguida, o mesmo smoke roda no domínio canônico `https://alfredopetri.dev.br`, servido pelo proxy interino da VPS ([infraestrutura](../aicontext/infraestrutura.md)). Falha aciona a reversão |
| CA-05 | Vitest: catálogos | Mesmas chaves, sem valores vazios. Remover uma chave do `pt-BR` quebra `type-check` |
| CA-06 | Container API: Home `en` e `pt-br` | `lang` (`en`/`pt-BR`), `title` e `description` do catálogo, canonical próprio, `hreflang` recíproco e `x-default`, `og:locale` e JSON-LD válido |
| CA-07 | Dois builds reais, com `VERCEL_ENV=production` e com `VERCEL_ENV=preview` (`indexing.build.test.ts`) | Produção: `robots.txt` permite e o sitemap lista `/` e `/pt-br` com alternates. Fora de produção: `Disallow: /` e `noindex` |
| CA-08 | Testing Library: `ThemeToggle` | Nome acessível, operável por teclado, persiste em `localStorage.theme` e aplica `.dark`. Valor inválido equivale a `system`. Nenhuma transição CSS é executada durante a troca |
| CA-09 | Tema sem flash, verificado de forma determinística | (a) No HTML servido, o script de tema é o primeiro `<script>` do `<head>`, inline, sem `async`/`defer`/`type=module`, e vem antes de qualquer `<link rel="stylesheet">`. (b) No Playwright, com `localStorage.theme="dark"` definido antes da navegação e os scripts das ilhas bloqueados via `page.route`, o `<html>` tem `.dark` e `color-scheme: dark` no `DOMContentLoaded`. (c) Com `PerformanceObserver` (`layout-shift`, `buffered`), o CLS do carregamento é 0 |
| CA-10 | Playwright: idioma | Em `/`, o alternador é um link com `hreflang="pt-BR"` para `/pt-br`, e o retorno funciona. Depois da navegação, o `lang` está atualizado, o foco começa no início do documento (comportamento padrão sem JS), o primeiro Tab alcança “pular para o conteúdo” e o alternador fica na mesma posição da ordem de foco nos dois idiomas |
| CA-11 | Playwright: teclado | O primeiro Tab foca “pular para o conteúdo”, que leva o foco a `main`. Todos os controles são alcançáveis, com foco visível |
| CA-12 | Playwright + axe, nos dois temas e dois idiomas, em celular, tablet e desktop; contrastes de texto e de foco medidos no navegador | Nenhuma violação WCAG 2.1/2.2 A/AA detectável; foco de todos os controles e itens do menu com indicador ≥ 3:1 nos dois temas. A revisão manual com leitor de tela e zoom de 200% é pendente de revisão humana: o roteiro e o resultado ficam registrados no PR, sem substituir a revisão por teste automatizado |
| CA-13 | Playwright: rota inexistente | Status 404 com links para as duas Homes |
| CA-14 | Hidratação | Só `ThemeToggle` é ilha. O alternador de idioma funciona com JavaScript desligado. JS da Home dentro do orçamento de Q11 |
| CA-15 | Paridade antes da remoção | Checklist no PR com evidências: textos da Home, título e descrição por idioma, tokens (diff zero dos valores), fontes, favicon, tema sistema/claro/escuro e troca de tema sem transição (`disableTransitionOnChange`) |
| CA-16 | Remoção do Next e do MDX | `pnpm -r ls next next-intl next-themes @next/mdx @mdx-js/loader @mdx-js/react eslint-config-next --depth Infinity` vazio. `middleware.ts`, `next.config.ts`, `next-env.d.ts` e `postcss.config.mjs` ausentes. `rg -n "from ['\"](next|next-intl|next-themes|@next/|@mdx-js/)" apps packages` sem resultados |
| CA-17 | CI | Os jobs de instalação congelada, lint, formato, tipos, testes, build e E2E rodam em todo PR e push na `main`. Um teste falho deixa o check vermelho. `--passWithNoTests` está ausente. O bloqueio do merge segue a convenção registrada em [Deploy na Vercel](#deploy-na-vercel), e o corpo do PR registra o link da execução verde no SHA do topo a cada HEAD novo |
| CA-18 | Changesets (`scripts/changeset-check.mts`, sobre o diff com a base, sem depender do nome da branch) | Aceita: só documentação editorial na raiz ou em pacote (por exemplo `apps/web/README.md`); implementação na raiz ou na web com changeset em que **todas** as entradas nomeiam pacotes `@portfolio/*` reais do workspace, cada uma com bump efetivo (`patch`, `minor` ou `major`) e nota não vazia; PR de versão que só consome changesets (changesets removidos, `CHANGELOG.md` e manifestos com mudança apenas em `version`). Recusa: implementação na raiz ou na web sem changeset, changeset vazio, sem nota, com pacote inexistente (como `@portfolio/ghost`), com bump inválido ou linha malformada em qualquer entrada, duplicado, ou PR de versão misturado com código sem nota. `release:version` agrega as notas de todos os pacotes `fixed` em ordem de nome, sem duplicatas nem placeholders, preservando o histórico da raiz; testado com Changesets real em fixture isolada. A sintaxe é lida com `@changesets/parse` (paridade com o CLI real) e todo changeset adicionado/modificado, inclusive renomeado, é validado antes da dispensa de documentação; o workflow de CI executa a validação. `changeset status` mostra `minor`, e a `version` da raiz é igual à do produto (Q10). **Reversão exata (emenda de 2026-12-27):** só para desfazer o último squash B da `main`, com Product CI de push em falha persistente comprovada, o job `ci` aceita como base o inventário certificado do pai direto A, publicado pelo evento de push mais recente dele, com a última tentativa verde. No PR, a `main` remota ainda precisa estar em B no momento da verificação. A mudança restaura a árvore integral de A e acrescenta apenas um changeset novo, válido por este critério e com a linha `This reverts commit <SHA completo de B>.` O evento do GitHub confirma o commit testado, a base B e o head. A comparação com A é exata nos dois sentidos. B nunca é aprovado, nem pelo resultado de um PR para outra branch: toda base na `main` exige o próprio push verde e, se o commit teve mais de um evento de push, só o mais recente conta (emenda de 2026-12-28). Nenhum outro ancestral serve, e a CI completa vale no PR e no push. Provas e limites em [testes](../aicontext/testes.md#o-que-o-job-ci-garante) |
| CA-19 | Leitor MCP | Com `../morphic` ausente ou em outra branch, `pnpm docs:setup && pnpm docs:check` passa. Um SHA divergente aborta com mensagem clara. O workflow usa o SHA |
| CA-20 | Deploy e reversão | O alias público de produção serve o Astro após o merge, e o `<meta name="version">` traz o SHA da `main`. Ensaio documentado da sequência de [reversão](#migração-e-reversão): depois de desfazer o rollback, o painel não indica estado de rollback e o deploy de produção tem o SHA do topo da `main` (o revert). Um commit seguinte na `main` entra em produção sem ação manual |
| CA-21 | Documentação | `pnpm docs:check` passa e os links relativos dos guias alterados são válidos |

## Plano

1. **Esqueleto do workspace:** `apps/web` com Astro, React, Tailwind v4 e shadcn, ao lado do Next da raiz. Scripts recursivos, ferramentas compartilhadas e revisão de `allowBuilds`. A Vercel continua publicando o Next.
2. **Domínio de i18n e rotas (TDD):** regras de redirecionamento, gerador e modelo de cadeia, registro de rotas, catálogos e `t()`.
3. **Layout e SEO:** `BaseLayout`, `SeoHead`, `SiteHeader`, `SkipLink`, `LanguageSwitcher`, Home e 404, sitemap e robots.
4. **Tema:** script inline, hook `useTheme` e ilha `ThemeToggle` (TDD).
5. **CI, Changesets e leitor MCP:** `ci.yml`, `.changeset`, `docs:setup` e pin por SHA.
6. **E2E e paridade:** suíte Playwright e checklist CA-15.
7. **Corte:** remover Next, MDX e dependências sem uso, adicionar o `vercel.json` e atualizar a documentação e o changeset, no mesmo PR. Conferir a prévia autenticada no navegador e integrar.

## Tarefas

- [x] T1 Criar `apps/web` e mover a configuração de ESLint (flat, typescript-eslint, astro, jsx-a11y, react-hooks), Prettier (plugin astro) e TypeScript base. Scripts `pnpm -r`. Vitest em Happy DOM. Rodar a instalação e decidir cada pacote com build script (`esbuild`, `sharp` e o que mais o Astro exigir) em `allowBuilds`, com justificativa no guia de infraestrutura. Validar Q10 antes de configurar o Changesets.
- [x] T2 Escrever o primeiro teste (TDD abaixo) e implementar `legacy-redirects.ts`, o gerador e `followVercelChain` (CA-02). Depois, `routes.ts`, catálogos e `t()` (CA-05).
- [x] T3 Snapshot do schema, validação e teste de divergência do `vercel.json` (CA-03). Script `smoke:redirects`.
- [x] T4 Layout, componentes, Home e 404 com os testes de Container API (CA-06, CA-07, CA-13). `<meta name="version">`.
- [x] T5 `useTheme`, `ThemeToggle` e script inline (CA-08).
- [x] T6 `ci.yml`, Changesets e `docs:setup`/pin (CA-17 a CA-19). Corrigir o guia de pnpm (R18).
- [x] T7 Playwright em três viewports com axe (CA-09 a CA-12, CA-14). Orçamento de JS.
- [x] T8 Paridade (CA-15), remoção do Next, do MDX e das dependências sem uso, e `vercel.json` (CA-16, R12).
- [ ] T9 Atualizar documentação, registro de componentes e decisões, criar o changeset `minor` e validar pelo MCP (CA-21) — documentação concluída. Pendentes: revisão humana de CA-12 e, depois do merge, o smoke CA-04 em produção e a confirmação do CA-20, inclusive Root Directory `.` e o deploy de produção pela integração Git.

## TDD: primeiro teste a falhar

`apps/web/src/i18n/legacy-redirects.test.ts`, ambiente Node:

```ts
it("sends /pt-BR/ to /pt-br in one hop on Vercel", () => {
  const chain = followVercelChain(buildVercelConfig(REDIRECT_RULES), "/pt-BR/")
  expect(chain).toEqual([{ status: 307, location: "/pt-br" }])
})
```

O teste começa com `REDIRECT_RULES` vazio e falha pela asserção (cadeia vazia), não por import ausente. Ele cobre os riscos confirmados na simulação: `trailingSlash` aplicado antes de `redirects` e o destino `/pt-br/` gerado por parâmetro vazio. O valor esperado (307) é escrito à mão, sem copiar a implementação, e outro teste verifica que `LEGACY_REDIRECT_PERMANENT` corresponde a ele (Q3).

## Migração e reversão

- **Ordem:** o Astro convive com o Next em `apps/web` até a paridade. A remoção do Next e o `vercel.json` entram juntos no último commit do PR. A `main` nunca recebe um estado intermediário sem build válido.
- **Consumidores:** links `/en` e `/pt-BR` em perfis externos continuam funcionando pelo redirecionamento. Notas de 0.3.0 e `docs/releases.md` explicam a troca de URL. O `next-intl` redirecionava `/` conforme `Accept-Language` e o cookie `NEXT_LOCALE`. No site estático, `/` sempre serve inglês. O cookie que ficou nos navegadores é ignorado e expira sozinho, e quem prefere português usa `/pt-br` ou o alternador (ver Q5).
- **Reversão na Vercel:**
  1. **Instant Rollback** no painel para recuperar a produção na hora. No plano Hobby, só é possível voltar ao deploy de produção imediatamente anterior. Em Pro/Enterprise, a qualquer deploy elegível ([documentação](https://vercel.com/docs/instant-rollback)). A Vercel então desliga a atribuição automática dos domínios de produção, e novos commits na `main` deixam de ir ao ar.
  2. `git revert` do merge em PR, que restaura a árvore-base do Next (anterior ao 0.3.0). Essa árvore não tem o workflow de CI de produto nem os scripts de release desta spec, então o PR de revert não terá o job `verify`; a validação é manual antes do merge: em um checkout da branch do revert, rodar a instalação e os checks da própria árvore-base (`pnpm install --frozen-lockfile`, `pnpm lint`, `pnpm type-check`, `pnpm test`, `pnpm build`) e conferir o diff restaurado. O contrato de documentação do workflow da base pode rodar no PR; se não houver check verde aplicável, o revisor registra a validação local no PR. A Vercel constrói o deploy do revert, mas não o publica enquanto o projeto estiver em rollback.
  3. **Desfazer o rollback** promovendo o deploy do revert: **Manage** no bloco de produção ou `vercel promote <url-do-deploy>`. Isso reativa a atribuição automática.
  4. **Verificar:** o painel não indica mais estado de rollback, e o deploy de produção tem o SHA do topo da `main`. O próximo commit na `main` entra em produção sem ação manual, conferido pelo SHA do deploy de produção (e pelo `<meta name="version">` quando o Astro voltar). Só então o incidente é encerrado.
- **Cache:** um redirecionamento permanente fica em cache nos navegadores, e por isso Q3 propõe começar com status temporário. A regra 7 (barra final) é sempre 308 e equivale ao comportamento atual do Next. Não há dados nem migrações de banco.
- **Leitor MCP:** quem usa `../morphic` passa a rodar `pnpm docs:setup`. `MORPHIC_DIR` preserva um fluxo local explícito.

## SemVer

`minor`: **0.2.0 → 0.3.0**. Abaixo de 1.0.0, a mudança de URL entra como `minor` com migração documentada, conforme [releases](../aicontext/releases.md). Se a P2 for liberada no mesmo ciclo do Changesets, as duas mudanças compõem uma única versão. O número final é calculado pelo Changesets. O 0.2.0 está como “Unreleased” no [CHANGELOG](../CHANGELOG.md) e não recebe tag retroativa (Q10). O `changeset version` registra a data do 0.3.0.

## Dependências novas (Q9)

Em `apps/web`: `astro`, `@astrojs/react`, `@astrojs/sitemap`, `@astrojs/check`, `react`, `react-dom`, `tailwindcss`, `@tailwindcss/vite`, `@tailwindcss/typography`, `tw-animate-css`, `shadcn`, `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react` e Geist auto-hospedada (API de fontes do Astro, se estável na versão fixada, ou Fontsource). Para testes: `vitest`, `happy-dom`, Testing Library, `@playwright/test`, `@axe-core/playwright`, `@vercel/routing-utils` (modelo de cadeia) e `ajv` (validação do schema). Na raiz: `@changesets/cli`, `@changesets/parse`, ESLint e plugins (`typescript-eslint`, `eslint-plugin-astro`, `eslint-plugin-jsx-a11y`, `eslint-plugin-react-hooks`), `prettier`, `prettier-plugin-astro`, `prettier-plugin-tailwindcss`, `typescript`, `husky` e `lint-staged`. As versões são definidas pelo lockfile no momento da implementação.

## Decisões aprovadas

Todas as recomendações foram aprovadas pelo proprietário em 2026-12-20. As alternativas avaliadas ficam no histórico Git deste arquivo.

| ID | Decisão |
| --- | --- |
| Q1 | Sem `trailingSlash` no `vercel.json`. As 7 regras ordenadas dão um salto a toda URL antiga |
| Q2 | Saída estática sem adapter. O adapter Node entra na P3 com o container |
| Q3 | Regras legadas com 307 no 0.3.0. A mudança para 308 virá em um `patch` depois de um período de estabilidade definido pelo proprietário |
| Q4 | Composições que nunca existiram (`/en/pt-BR`, `/en/en`) ficam com dois saltos, sem loop, verificadas pelo CA-02 |
| Q5 | Sem detecção de idioma em `/`. `NEXT_LOCALE` e `Accept-Language` são ignorados |
| Q6 | **Exceção à Constituição VIII e ao item 2 de [releases](../aicontext/releases.md), válida só até a P3:** (i) E2E sobre `astro preview`, sem imagem de release; (ii) a Vercel reconstrói na `main` em vez de promover o artefato validado; (iii) o bloqueio por CI é convenção mais revisão, e a Vercel publica a `main` mesmo com CI vermelha. Registrada em [decisões](../aicontext/decisoes.md) |
| Q7 | Plano Hobby com prévias protegidas por login. O smoke do CA-04 roda em produção logo após o merge, no alias público `portfolio-gules-omega-42.vercel.app`, e uma falha aciona a reversão. A reversão usa Instant Rollback com os 4 passos de [Migração e reversão](#migração-e-reversão) |
| Q8 | `docs:setup` em `.cache/morphic` no SHA fixado. Uma release futura do Morphic com JS e `bin` poderá substituí-lo |
| Q9 | Lista de dependências novas aprovada |
| Q10 | Grupo `fixed` dos apps mais um script que copia a versão para a raiz, com teste de igualdade. O `CHANGELOG.md` da raiz continua como nota do produto. Sem tag `v0.2.0` retroativa |
| Q11 | Lighthouse mobile de laboratório ≥ 95 em desempenho e acessibilidade, CLS 0 e teto de JS da Home medido na T7, com 10% de tolerância |
| Q12 | **Exceção à Constituição VII, válida só até a P3:** a web expõe versão e SHA (R20) e é medida em laboratório na CI. Web Vitals reais e erros JS ficam para a P3. Registrada em [decisões](../aicontext/decisoes.md) |
| Q13 | `changesets/action` abre ou atualiza o PR “Version Packages”, sem tag, GitHub Release, publicação, aprovação ou merge automáticos até a P3. O repositório permite que o GitHub Actions crie PRs (`can_approve_pull_request_reviews=true`, a opção agrupada do GitHub) com `default_workflow_permissions=read`; o workflow pede só `contents: write` e `pull-requests: write`. O merge do PR de versão exige revisão humana. PRs abertos pelo `GITHUB_TOKEN` não disparam outros workflows: para a CI rodar, o revisor fecha e reabre o PR ou envia um commit |
| Q14 | 404 único bilíngue, Twitter Card `summary` sem `og:image` e JSON-LD `WebSite` |
| Q15 | Navegação só com Home, idioma e tema. As demais rotas ficam reservadas |

**Inferido e confirmado no primeiro deploy (CA-20):** o Root Directory é `.` e as prévias de PR estão ativas, conforme o deploy do PR #1.

## Notas

- O guia de [infraestrutura](../aicontext/infraestrutura.md) continua dizendo que não há stack Docker implantada. A Vercel permanece transitória até a P3/P7.
- As cadeias da tabela vêm de uma simulação local: as regras foram compiladas pelo `@vercel/routing-utils` 6.6.4, e as rotas com status foram percorridas em ordem, com regex que diferencia maiúsculas. O comportamento da borda da Vercel é confirmado pelo CA-04.
- A Container API do Astro ainda pode ser experimental na versão fixada. Se mudar, ajustar apenas o utilitário de teste.
- Desativar a telemetria do Astro na CI (`ASTRO_TELEMETRY_DISABLED=1`).
- A P2 cadastra a spec 003 no índice. Um conflito na tabela do índice se resolve mantendo as duas linhas.
- **Lighthouse (Q11):** Lighthouse 12.8.2 mobile, HeadlessChrome 161, sobre o build local de produção servido por `astro preview`; 100 de desempenho e 100 de acessibilidade em `/` e `/pt-br`. É evidência de laboratório registrada no PR, não a revisão humana de CA-12.
- **Lockfile:** `jsdom` não está nos manifestos e não é usado pelos testes; o lockfile ainda resolve o peer opcional do `vitest` a partir do estado anterior. Não editar o lockfile à mão; regenerá-lo com `pnpm` numa entrega que revise o diff completo.

## Nota datada — 2026-12-22

A [decisão D-040](../aicontext/decisoes.md#2026-12-22--d-040-biblioteca-morpheus) atualiza o leitor fixado desta entrega: o pin passa a ser o Morpheus v0.6.0 no commit `fa144648399f70d6c5de0fd4435c592c51547b8e`, lido de `morpheusReader`, com cache `.cache/morpheus` e substituição explícita em `MORPHEUS_DIR`. O restante desta spec permanece como o registro aprovado em 2026-12-20.
