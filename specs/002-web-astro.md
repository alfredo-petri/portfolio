# 002 — Web em Astro no workspace

**Proposta, aguardando aprovação.** Nada aqui está implementado. Migrar a web do protótipo Next.js para `apps/web` com Astro e ilhas React, aplicar o contrato de URLs aprovado e instalar a CI de produto e o Changesets. É a primeira implementação depois da [fundação](001-foundation.md). Base: `main` em `483c007`. A política de deploy definida aqui vale até a migração para a VPS.

## Contexto

- O [protótipo](../src/app/) usa Next 16, `next-intl` com `pt-BR` padrão e prefixo obrigatório (`/en`, `/pt-BR`), detecção de idioma por `Accept-Language` e cookie `NEXT_LOCALE`, `next-themes` com `disableTransitionOnChange` e Geist via `next/font`. Tem uma Home com o texto fixo “Alfredo - Portfolio” e [mensagens](../src/messages/en.json) de metadados e navegação. O `<html>` não declara `lang`.
- A [arquitetura](../aicontext/arquitetura.md) e a [internacionalização](../aicontext/internacionalizacao.md) já aprovaram Astro + React, Tailwind v4, shadcn/ui, Radix, `en` em `/` e `pt-BR` em `/pt-br`.
- A Vercel publica a `main` em produção automaticamente a partir da raiz, sem `vercel.json`. O plano da conta não está registrado nas fontes. A migração para VPS pertence às etapas P3 e P7.
- O [workflow documental](../.github/workflows/docs.yml) obtém o Morphic pela tag `v0.1.0`. O `docs:mcp` e o `docs:check` executam `../morphic`, um checkout irmão que pode estar em outra branch. A tag `v0.1.0` aponta para `7194e76e11d771e7c57df5d3727bdee0f207452c`.
- Não há CI de produto. `pnpm test` usa `--passWithNoTests` e JSDOM. O [guia de desenvolvimento](../aicontext/desenvolvimento.md) recomenda `pnpm add`, que falha na raiz de um workspace sem `-w` ou `--filter`.

## Escopo

**Inclui:** `apps/web` (Astro, ilhas React, Tailwind v4, shadcn/ui, Radix), rotas `/` e `/pt-br`, redirecionamentos das URLs antigas, tema pessoal, metadata/SEO por idioma, navegação acessível, remoção de Next/MDX depois de demonstrada a paridade, remoção de dependências sem uso, CI de produto, Changesets, pin reprodutível do leitor MCP, correção do guia de pnpm e configuração de deploy na Vercel.

**Exclui:** `apps/api`, `apps/worker` e pacotes de domínio (P2, spec 003 reservada), containers, GHCR, VPS, Nginx e SigNoz (P3/P7), conteúdo das páginas Sobre, Projetos, Blog e Contato, CMS, `/admin` e Morphic executável.

## Invariantes

1. Inglês é o padrão sem prefixo, e `pt-BR` usa o prefixo `/pt-br`. O identificador de idioma (`en`, `pt-BR`) não é o segmento de URL.
2. Toda URL antiga que já foi pública (`/en`, `/pt-BR` e seus subcaminhos, com ou sem barra final) chega ao destino canônico pela cadeia declarada no [contrato](#redirecionamentos-antigos), que é de um salto na opção recomendada de Q1. Toda cadeia termina, sem loop. Composições que nunca existiram, como `/en/pt-BR`, têm a cadeia declarada no contrato. Na Vercel, o `source` de `redirects` diferencia maiúsculas, e o modelo de teste usa a mesma semântica.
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
alternates(id: RouteId): ReadonlyArray<{ locale: Locale; href: string }> // absolutos, inclui x-default
```

### Redirecionamentos antigos

**Semântica da Vercel**, verificada na [documentação do `vercel.json`](https://vercel.com/docs/project-configuration/vercel-json) e no `@vercel/routing-utils` 6.6.4:

- O objeto de `redirects` aceita apenas `source`, `destination`, `permanent`, `statusCode`, `has` e `missing`, com `additionalProperties: false` no [schema](https://openapi.vercel.sh/vercel.json). `caseSensitive` existe só nos bulk redirects (`bulkRedirectsPath`), que não aceitam curingas. A spec não usa esse campo.
- O `source` de `redirects` diferencia maiúsculas, conforme a seção *Case sensitivity* da documentação. O `routing-utils` compila as regras com `sensitive: true`. Assim, `/pt-br` não casa com `/pt-BR`.
- O `getTransformedRoutes` coloca as rotas de `trailingSlash` antes de `redirects`. Com `trailingSlash: false`, há uma regra 308 `^/(.*)/$ → /$1`, que é aplicada primeiro.
- Um destino com parâmetro vazio mantém a barra: `/pt-BR/:path*` leva `/pt-BR` para `/pt-br/`. Por isso, as regras exatas vêm antes das regras com curinga.

**Regras propostas (opção recomendada de Q1),** em ordem, sem `trailingSlash` no `vercel.json`. `S` é o status de Q3, e `permanent` é `false` para 307 e `true` para 308:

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

**Alternativa de Q1 que mantém `trailingSlash: false`.** As regras 1, 4 e 6 continuam, e a regra 7 sai. Variantes com barra final passam a ter dois saltos com o primeiro permanente: `/pt-BR/` → 308 `/pt-BR` → S `/pt-br`, `/en/` → 308 `/en` → S `/`, `/en/x/` → 308 `/en/x` → S `/x`, `/pt-BR/x/` → 308 `/pt-BR/x` → S `/pt-br/x`. Nesse caso, o invariante 2 precisa ser restrito às URLs sem barra final.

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

### Leitor MCP (proposta, ver Q8)

`pnpm docs:setup` prepara `.cache/morphic` (ignorado pelo Git) no SHA fixado, confere `git rev-parse HEAD` e instala com `--frozen-lockfile`. `docs:mcp` e `docs:check` usam esse diretório e aceitam `MORPHIC_DIR` como substituto explícito, que também tem o SHA conferido. O workflow usa `ref: 7194e76e11d771e7c57df5d3727bdee0f207452c # v0.1.0`. O SHA é definido em um único lugar lido pelo script, e um teste compara o workflow com ele.

## Critérios de aceite

| ID | Verificação | Resultado esperado |
| --- | --- | --- |
| CA-01 | `pnpm install --frozen-lockfile` em clone limpo | Sucesso, com um só lockfile na raiz e sem `apps/api` ou `apps/worker` criados pela P1 |
| CA-02 | Vitest: `followVercelChain` sobre o `vercel.json` gerado, para cada linha da tabela de cadeias | Número de saltos, status e `Location` iguais aos da tabela. Para uma amostra de caminhos com `/en`, `/pt-BR` e `/pt-br` combinados, com e sem barra final, a cadeia termina em até 2 saltos. Nenhum destino de regra `legacy` é reescrito por outra regra `legacy` |
| CA-03 | Vitest: validade do `vercel.json` | É igual ao gerado. Valida contra uma cópia versionada do schema oficial (`https://openapi.vercel.sh/vercel.json`, com a data da cópia registrada), sem propriedades extras. `getTransformedRoutes` não retorna erro |
| CA-04 | Smoke HTTP (`pnpm smoke:redirects <url>`, sem seguir redirecionamentos) | Cada linha da tabela de cadeias responde com os mesmos saltos, status e `Location`. `/`, `/pt-br` e `/sitemap-index.xml` respondem 200. Roda na prévia (ver Q7) e na produção logo após o merge |
| CA-05 | Vitest: catálogos | Mesmas chaves, sem valores vazios. Remover uma chave do `pt-BR` quebra `type-check` |
| CA-06 | Container API: Home `en` e `pt-br` | `lang` (`en`/`pt-BR`), `title` e `description` do catálogo, canonical próprio, `hreflang` recíproco e `x-default`, `og:locale` e JSON-LD válido |
| CA-07 | Build com e sem `VERCEL_ENV=production` | Produção: `robots.txt` permite e o sitemap lista `/` e `/pt-br` com alternates. Fora de produção: `Disallow: /` e `noindex` |
| CA-08 | Testing Library: `ThemeToggle` | Nome acessível, operável por teclado, persiste em `localStorage.theme` e aplica `.dark`. Valor inválido equivale a `system`. Nenhuma transição CSS é executada durante a troca |
| CA-09 | Tema sem flash, verificado de forma determinística | (a) No HTML servido, o script de tema é o primeiro `<script>` do `<head>`, inline, sem `async`/`defer`/`type=module`, e vem antes de qualquer `<link rel="stylesheet">`. (b) No Playwright, com `localStorage.theme="dark"` definido antes da navegação e os scripts das ilhas bloqueados via `page.route`, o `<html>` tem `.dark` e `color-scheme: dark` no `DOMContentLoaded`. (c) Com `PerformanceObserver` (`layout-shift`, `buffered`), o CLS do carregamento é 0 |
| CA-10 | Playwright: idioma | Em `/`, o alternador é um link com `hreflang="pt-BR"` para `/pt-br`, e o retorno funciona. Depois da navegação, o `lang` está atualizado, o foco começa no início do documento (comportamento padrão sem JS), o primeiro Tab alcança “pular para o conteúdo” e o alternador fica na mesma posição da ordem de foco nos dois idiomas |
| CA-11 | Playwright: teclado | O primeiro Tab foca “pular para o conteúdo”, que leva o foco a `main`. Todos os controles são alcançáveis, com foco visível |
| CA-12 | Playwright + axe, nos dois temas e dois idiomas, em celular, tablet e desktop | Nenhuma violação WCAG 2.1/2.2 A/AA detectável. A revisão manual com leitor de tela e zoom de 200% fica registrada no PR |
| CA-13 | Playwright: rota inexistente | Status 404 com links para as duas Homes |
| CA-14 | Hidratação | Só `ThemeToggle` é ilha. O alternador de idioma funciona com JavaScript desligado. JS da Home dentro do orçamento de Q11 |
| CA-15 | Paridade antes da remoção | Checklist no PR com evidências: textos da Home, título e descrição por idioma, tokens (diff zero dos valores), fontes, favicon, tema sistema/claro/escuro e troca de tema sem transição (`disableTransitionOnChange`) |
| CA-16 | Remoção do Next e do MDX | `pnpm -r ls next next-intl next-themes @next/mdx @mdx-js/loader @mdx-js/react eslint-config-next --depth Infinity` vazio. `middleware.ts`, `next.config.ts`, `next-env.d.ts` e `postcss.config.mjs` ausentes. `rg -n "from ['\"](next|next-intl|next-themes|@next/|@mdx-js/)" apps packages` sem resultados |
| CA-17 | CI | Os jobs de instalação congelada, lint, formato, tipos, testes, build e E2E rodam em todo PR e push na `main`. Um teste falho deixa o check vermelho. `--passWithNoTests` está ausente. O bloqueio do merge segue a convenção registrada em [Deploy na Vercel](#deploy-na-vercel), e o PR registra o link da execução verde no SHA do topo |
| CA-18 | Changesets | PR com código e sem changeset falha. PR só com documentação passa. `changeset status` mostra `minor`. A `version` da raiz é igual à do produto (ver Q10) |
| CA-19 | Leitor MCP | Com `../morphic` ausente ou em outra branch, `pnpm docs:setup && pnpm docs:check` passa. Um SHA divergente aborta com mensagem clara. O workflow usa o SHA |
| CA-20 | Deploy e reversão | A produção após o merge serve o Astro, e o `<meta name="version">` traz o SHA da `main`. Ensaio documentado da sequência de [reversão](#migração-e-reversão): depois de desfazer o rollback, o painel não indica estado de rollback e o deploy de produção tem o SHA do topo da `main` (o revert). Um commit seguinte na `main` entra em produção sem ação manual |
| CA-21 | Documentação | `pnpm docs:check` passa e os links relativos dos guias alterados são válidos |

## Plano

1. **Esqueleto do workspace:** `apps/web` com Astro, React, Tailwind v4 e shadcn, ao lado do Next da raiz. Scripts recursivos, ferramentas compartilhadas e revisão de `allowBuilds`. A Vercel continua publicando o Next.
2. **Domínio de i18n e rotas (TDD):** regras de redirecionamento, gerador e modelo de cadeia, registro de rotas, catálogos e `t()`.
3. **Layout e SEO:** `BaseLayout`, `SeoHead`, `SiteHeader`, `SkipLink`, `LanguageSwitcher`, Home e 404, sitemap e robots.
4. **Tema:** script inline, hook `useTheme` e ilha `ThemeToggle` (TDD).
5. **CI, Changesets e leitor MCP:** `ci.yml`, `.changeset`, `docs:setup` e pin por SHA.
6. **E2E e paridade:** suíte Playwright e checklist CA-15.
7. **Corte:** remover Next, MDX e dependências sem uso, adicionar o `vercel.json` e atualizar a documentação e o changeset, no mesmo PR. Validar na prévia e fazer o merge.

## Tarefas

- [ ] T1 Criar `apps/web` e mover a configuração de ESLint (flat, typescript-eslint, astro, jsx-a11y, react-hooks), Prettier (plugin astro) e TypeScript base. Scripts `pnpm -r`. Vitest em Happy DOM. Rodar a instalação e decidir cada pacote com build script (`esbuild`, `sharp` e o que mais o Astro exigir) em `allowBuilds`, com justificativa no guia de infraestrutura. Validar Q10 antes de configurar o Changesets.
- [ ] T2 Escrever o primeiro teste (TDD abaixo) e implementar `redirect-rules.ts`, o gerador e `followVercelChain` (CA-02). Depois, `routes.ts`, catálogos e `t()` (CA-05).
- [ ] T3 Snapshot do schema, validação e teste de divergência do `vercel.json` (CA-03). Script `smoke:redirects`.
- [ ] T4 Layout, componentes, Home e 404 com os testes de Container API (CA-06, CA-07, CA-13). `<meta name="version">`.
- [ ] T5 `useTheme`, `ThemeToggle` e script inline (CA-08).
- [ ] T6 `ci.yml`, Changesets e `docs:setup`/pin (CA-17 a CA-19). Corrigir o guia de pnpm (R18).
- [ ] T7 Playwright em três viewports com axe (CA-09 a CA-12, CA-14). Orçamento de JS.
- [ ] T8 Paridade (CA-15), remoção do Next, do MDX e das dependências sem uso, e `vercel.json` (CA-16, R12).
- [ ] T9 Atualizar documentação, registro de componentes e decisões, criar o changeset `minor` e validar pelo MCP (CA-21). Rodar o smoke CA-04 na prévia e, depois do merge, em produção (CA-20).

## TDD: primeiro teste a falhar

`apps/web/src/i18n/redirect-rules.test.ts`, ambiente Node:

```ts
it("sends /pt-BR/ to /pt-br in one hop on Vercel", () => {
  const chain = followVercelChain(buildVercelConfig(REDIRECT_RULES), "/pt-BR/")
  expect(chain).toEqual([{ status: 307, location: "/pt-br" }])
})
```

O teste começa com `REDIRECT_RULES` vazio e falha pela asserção (cadeia vazia), não por import ausente. Ele cobre os riscos confirmados na simulação: `trailingSlash` aplicado antes de `redirects` e o destino `/pt-br/` gerado por parâmetro vazio. O status vem de Q3, e o teste usa a constante que o define.

## Migração e reversão

- **Ordem:** o Astro convive com o Next em `apps/web` até a paridade. A remoção do Next e o `vercel.json` entram juntos no último commit do PR. A `main` nunca recebe um estado intermediário sem build válido.
- **Consumidores:** links `/en` e `/pt-BR` em perfis externos continuam funcionando pelo redirecionamento. Notas de 0.3.0 e `docs/releases.md` explicam a troca de URL. O `next-intl` redirecionava `/` conforme `Accept-Language` e o cookie `NEXT_LOCALE`. No site estático, `/` sempre serve inglês. O cookie que ficou nos navegadores é ignorado e expira sozinho, e quem prefere português usa `/pt-br` ou o alternador (ver Q5).
- **Reversão na Vercel:**
  1. **Instant Rollback** no painel para recuperar a produção na hora. No plano Hobby, só é possível voltar ao deploy de produção imediatamente anterior. Em Pro/Enterprise, a qualquer deploy elegível ([documentação](https://vercel.com/docs/instant-rollback)). A Vercel então desliga a atribuição automática dos domínios de produção, e novos commits na `main` deixam de ir ao ar.
  2. `git revert` do merge em PR, que restaura o build do Next. A CI verde segue a convenção de bloqueio. A Vercel constrói o deploy do revert, mas não o publica enquanto o projeto estiver em rollback.
  3. **Desfazer o rollback** promovendo o deploy do revert: **Manage** no bloco de produção ou `vercel promote <url-do-deploy>`. Isso reativa a atribuição automática.
  4. **Verificar:** o painel não indica mais estado de rollback, e o deploy de produção tem o SHA do topo da `main`. O próximo commit na `main` entra em produção sem ação manual, conferido pelo SHA do deploy de produção (e pelo `<meta name="version">` quando o Astro voltar). Só então o incidente é encerrado.
- **Cache:** um redirecionamento permanente fica em cache nos navegadores, e por isso Q3 propõe começar com status temporário. A regra 7 (barra final) é sempre 308 e equivale ao comportamento atual do Next. Não há dados nem migrações de banco.
- **Leitor MCP:** quem usa `../morphic` passa a rodar `pnpm docs:setup`. `MORPHIC_DIR` preserva um fluxo local explícito.

## SemVer

`minor`: **0.2.0 → 0.3.0**. Abaixo de 1.0.0, a mudança de URL entra como `minor` com migração documentada, conforme [releases](../aicontext/releases.md). Se a P2 for liberada no mesmo ciclo do Changesets, as duas mudanças compõem uma única versão. O número final é calculado pelo Changesets. O 0.2.0 ainda está como “Unreleased” no [CHANGELOG](../CHANGELOG.md) e sem tag (ver Q10).

## Dependências novas propostas (Q9)

Em `apps/web`: `astro`, `@astrojs/react`, `@astrojs/sitemap`, `@astrojs/check`, `react`, `react-dom`, `tailwindcss`, `@tailwindcss/vite`, `@tailwindcss/typography`, `tw-animate-css`, `shadcn`, `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react` e Geist auto-hospedada (API de fontes do Astro, se estável na versão fixada, ou Fontsource). Para testes: `vitest`, `happy-dom`, Testing Library, `@playwright/test`, `@axe-core/playwright`, `@vercel/routing-utils` (modelo de cadeia) e `ajv` (validação do schema). Na raiz: `@changesets/cli`, ESLint e plugins (`typescript-eslint`, `eslint-plugin-astro`, `eslint-plugin-jsx-a11y`, `eslint-plugin-react-hooks`), `prettier`, `prettier-plugin-astro`, `prettier-plugin-tailwindcss`, `typescript`, `husky` e `lint-staged`. As versões são definidas pelo lockfile no momento da implementação.

## Dúvidas para aprovação

As dúvidas marcadas **Desvio** exigem exceção explícita a uma regra aprovada.

| ID | Questão | Opções e impacto | Recomendação |
| --- | --- | --- | --- |
| Q1 | Barra final nas URLs antigas | (a) Sem `trailingSlash` e com as 7 regras ordenadas: um salto para todas as URLs antigas, com o status de Q3. A barra final das demais rotas vira a regra 7, com 308. (b) `trailingSlash: false`: a plataforma aplica primeiro um 308 para o caminho antigo sem barra, e as variantes com barra ficam com dois saltos, o primeiro permanente e com `Location` não canônico. O invariante 2 teria de ser restrito. (c) `routes` ou middleware: controle total, mas perde a validação de `redirects` e acrescenta execução. | (a) |
| Q2 | Modo de saída do Astro na P1 | (a) Estático sem adapter: mais simples, sem servidor. Redirecionamentos e 404 dependem da Vercel. (b) `@astrojs/vercel`: SSR disponível, acoplado à Vercel e trocado na P3. (c) `@astrojs/node`: alinhado à VPS, mas a Vercel não o executa. | (a). O adapter Node entra na P3 com o container |
| Q3 | Status das regras legadas | 308 desde o início sinaliza a mudança definitiva aos buscadores, mas fica em cache e prejudica o rollback. 307 permite reverter, com consolidação de SEO mais lenta. | 307 no 0.3.0 e mudança para 308 em um `patch` após um período de estabilidade definido pelo proprietário |
| Q4 | Composições que nunca existiram (`/en/pt-BR`, `/en/en`) | (a) Aceitar dois saltos, sem loop, verificado pelo CA-02. (b) Acrescentar 4 regras `/en/pt-BR…` antes das demais para um salto (validado na simulação). `/en/en` continua com dois saltos nas duas opções. | (a). Essas URLs nunca foram servidas pelo `next-intl` |
| Q5 | Detecção de idioma em `/` | (a) Nenhuma: o cookie `NEXT_LOCALE` e o `Accept-Language` são ignorados. (b) Sugestão não intrusiva por script. (c) Redirecionamento por `Accept-Language`: exige servidor e prejudica cache e SEO. | (a). Quem prefere português chega por `/pt-br` ou pelo alternador |
| Q6 | **Desvio** (Constituição VIII e [releases](../aicontext/releases.md) item 2): exceções transitórias de entrega até a P3 | (i) E2E sobre `astro preview`, sem imagem de release. (ii) A Vercel reconstrói na `main` em vez de promover o artefato validado. (iii) Sem proteção de branch, o bloqueio por CI é convenção mais revisão, e a Vercel publica a `main` mesmo com CI vermelha. Alternativa para (ii) e (iii): desligar o deploy Git e publicar `vercel deploy --prebuilt` do artefato da CI, com token em segredo, o que muda a política de deploy e exige credencial. | Aceitar (i) a (iii) como exceção registrada em decisões até a P3, mantendo o deploy Git |
| Q7 | Smoke HTTP na prévia | A Vercel Deployment Protection pode exigir autenticação nas prévias e fazer o `curl` receber 401 ou redirecionamento de login. (a) Usar o *Protection Bypass for Automation* (cabeçalho `x-vercel-protection-bypass` com segredo local), se disponível no plano. (b) Desligar a proteção das prévias: expõe prévias. (c) Sem smoke na prévia: CA-04 só em produção logo após o merge, com reversão se falhar. Falta confirmar se as prévias de PR estão ativas. | (a) se disponível, senão (c). O proprietário informa o plano e o estado das prévias |
| Q8 | Pin do leitor MCP | (a) `docs:setup` em `.cache/morphic` no SHA, reproduzível local e na CI. (b) Dependência Git via pnpm: inviável para o servidor, porque o Node não remove tipos de `.ts` em `node_modules`, e os testes do Morphic exigem as devDependencies dele. (c) Nova release do Morphic com JS e `bin`: depende de outro repositório. | (a) agora e (c) em uma release futura do Morphic |
| Q9 | Lista de dependências novas | Lista na seção anterior. A remoção das dependências sem uso é o requisito R12 e não depende de escolha. | Aprovar a lista |
| Q10 | Versão do produto com Changesets | O MCP lê a `version` da raiz. Em workspace, o Changesets normalmente versiona só os pacotes do workspace, não a raiz. (a) Grupo `fixed` dos apps mais um script que copia a versão para a raiz depois de `changeset version`, com teste de igualdade. (b) Confirmar na T1 se há suporte para a raiz e usá-lo. (c) Versão manual. Também é preciso decidir onde ficam as notas e se o 0.2.0 recebe data e a tag `v0.2.0` em `483c007`. | (a), mantendo o `CHANGELOG.md` da raiz como nota do produto. O proprietário decide sobre a tag `v0.2.0` |
| Q11 | Orçamento de desempenho | As fontes não trazem números. Proposta: Lighthouse mobile de laboratório ≥ 95 em desempenho e acessibilidade, CLS 0 e teto de JS da Home medido na T7 com tolerância de 10% como regressão. | Aprovar os critérios. O número do teto é fixado na implementação e registrado no guia |
| Q12 | **Desvio** (Constituição VII e [observabilidade](../aicontext/observabilidade.md)): observabilidade da web | A constituição pede instrumentação na primeira entrega executável, mas não há coletor até a P3. (a) Expor versão e SHA (R20) e medir no laboratório na CI, adiando Web Vitals reais e erros JS. (b) Coletar Web Vitals e erros para um endpoint temporário. | (a), como exceção registrada até a P3 |
| Q13 | Automação de release na P1 | (a) Apenas checagem de changeset no PR e `changeset version` manual. (b) `changesets/action` abrindo o PR “Version Packages”, sem tag nem GitHub Release. (c) Fluxo completo com tag e Release (GHCR continua na P3). | (b), com tags e Releases na P3 |
| Q14 | 404 e SEO mínimo | (a) 404 único bilíngue. (b) 404 por idioma: exige roteamento por prefixo na hospedagem. Sem imagem OG nem dados de `Person`/`sameAs` nas fontes. | (a), Twitter Card `summary` sem `og:image` e JSON-LD `WebSite`. `Person` fica para a etapa das páginas públicas |
| Q15 | Navegação na P1 | (a) Home, idioma e tema, sem links para páginas ausentes. (b) Placeholders de Sobre, Projetos e Blog: páginas vazias indexáveis. | (a). As rotas ficam reservadas no contrato |

## Notas

- O guia de [infraestrutura](../aicontext/infraestrutura.md) continua dizendo que não há stack Docker implantada. A Vercel permanece transitória até a P3/P7.
- As cadeias da tabela vêm de uma simulação local: as regras foram compiladas pelo `@vercel/routing-utils` 6.6.4, e as rotas com status foram percorridas em ordem, com regex que diferencia maiúsculas. O comportamento da borda da Vercel é confirmado pelo CA-04.
- A Container API do Astro ainda pode ser experimental na versão fixada. Se mudar, ajustar apenas o utilitário de teste.
- Desativar a telemetria do Astro na CI (`ASTRO_TELEMETRY_DISABLED=1`).
- A P2 cadastra a spec 003 no índice. Um conflito na tabela do índice se resolve mantendo as duas linhas.
