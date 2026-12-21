# 002 — Web em Astro no workspace

**Proposta, aguardando aprovação.** Nada aqui está implementado. Migrar a web do protótipo Next.js para `apps/web` com Astro e ilhas React, aplicar o contrato de URLs aprovado e instalar a CI de produto e o Changesets. É a primeira implementação depois da [fundação](001-foundation.md). Base: `main` em `483c007`. Decisões D-001 e D-004 (merge da P0 e redeploy na Vercel) foram consideradas e não definem a política de deploy futura.

## Contexto

- O [protótipo](../src/app/) usa Next 16, `next-intl` com `pt-BR` padrão e prefixo obrigatório (`/en`, `/pt-BR`), `next-themes` e Geist via `next/font`. Tem uma Home com o texto fixo “Alfredo - Portfolio” e [mensagens](../src/messages/en.json) de metadados e navegação. O `<html>` não declara `lang`.
- A [arquitetura](../aicontext/arquitetura.md) e a [internacionalização](../aicontext/internacionalizacao.md) já aprovaram Astro + React, Tailwind v4, shadcn/ui, Radix, `en` em `/` e `pt-BR` em `/pt-br`.
- A Vercel publica a `main` em produção automaticamente a partir da raiz, sem `vercel.json`. A migração para VPS pertence às etapas P3 e P7.
- O [workflow documental](../.github/workflows/docs.yml) obtém o Morphic pela tag `v0.1.0`. O `docs:mcp` e o `docs:check` executam `../morphic`, um checkout irmão que pode estar em outra branch. A tag `v0.1.0` aponta para `7194e76e11d771e7c57df5d3727bdee0f207452c`.
- Não há CI de produto. `pnpm test` usa `--passWithNoTests` e JSDOM. O [guia de desenvolvimento](../aicontext/desenvolvimento.md) recomenda `pnpm add`, que falha na raiz de um workspace sem `-w` ou `--filter`.

## Escopo

**Inclui:** `apps/web` (Astro, ilhas React, Tailwind v4, shadcn/ui, Radix), rotas `/` e `/pt-br`, redirecionamentos das URLs antigas, tema pessoal, metadata/SEO por idioma, navegação acessível, remoção de Next/MDX depois de demonstrada a paridade, CI de produto, Changesets, pin reprodutível do leitor MCP, correção do guia de pnpm e configuração de deploy na Vercel.

**Exclui:** `apps/api`, `apps/worker` e pacotes de domínio (P2, spec 003 reservada), containers, GHCR, VPS, Nginx e SigNoz (P3/P7), conteúdo das páginas Sobre, Projetos, Blog e Contato, CMS, `/admin` e Morphic executável.

## Invariantes

1. Inglês é o padrão sem prefixo, e `pt-BR` usa o prefixo `/pt-br`. O identificador de idioma (`en`, `pt-BR`) não é o segmento de URL.
2. Toda URL pública antiga leva ao destino em **um único** redirecionamento. Nenhum destino é origem de outra regra, inclusive sem diferenciar maiúsculas.
3. A troca de idioma usa o ID da rota, nunca substituição textual do caminho.
4. Nenhuma string de interface fica fora dos catálogos. Os dois catálogos têm as mesmas chaves e nenhum valor vazio.
5. Os valores dos tokens CSS (OKLCH), as fontes Geist e o seletor `.dark` permanecem iguais aos do protótipo. Mudança visual não faz parte desta spec.
6. A preferência de tema já salva continua válida: chave `theme` em `localStorage`, valores `light`, `dark` ou `system`. Ausente ou inválida equivale a `system`.
7. O Portfolio tem um único `pnpm-lock.yaml`, na raiz. O `package.json` da raiz mantém `name` e a `version` do produto, que é o que o `docs_version` do leitor MCP informa.
8. A `main` continua publicável a cada merge. A produção nunca fica sem build válido entre commits da `main`.
9. Prévias e builds fora de produção não são indexáveis.

## Requisitos

| ID | Requisito |
| --- | --- |
| R1 | Workspace com `apps/web` (nome proposto `@portfolio/web`, privado). A raiz contém apenas orquestração, ferramentas compartilhadas, governança e documentação. |
| R2 | Astro com saída estática na P1 (ver Q2), ilhas React só onde houver interação, Tailwind v4 via plugin Vite, shadcn/ui com Radix e `components.json` em `apps/web`. |
| R3 | Roteamento i18n do Astro com `en` sem prefixo e `pt-BR` em `pt-br`. Registro tipado de rotas por ID. Política sem barra final, exceto `/`. |
| R4 | Catálogos `en` e `pt-BR` tipados. O inglês define o tipo e o português precisa satisfazê-lo na checagem de tipos. Acessor `t(locale, chave)` sem dependência nova (ver Q11). |
| R5 | Mapa único de redirecionamentos antigos, do qual se gera o `vercel.json`, com teste de divergência. |
| R6 | Tema claro, escuro e sistema: script inline no `<head>` antes da pintura para evitar flash e ilha `ThemeToggle` com Radix `DropdownMenu`. Respeitar `prefers-reduced-motion` e `color-scheme`. |
| R7 | Layout com `header`, `nav`, `main` e `footer`, link “pular para o conteúdo”, alternador de idioma como link HTML (`hreflang`, `lang`) sem hidratação, foco visível com o token de anel e WCAG 2.2 AA nos dois temas. |
| R8 | SEO por idioma: `html[lang]`, `title`, `description`, canonical absoluto em `https://alfredopetri.dev.br`, `hreflang` recíproco com `x-default` para `/`, Open Graph (`og:locale` `en_US`/`pt_BR` e alternativo), Twitter Card, JSON-LD `WebSite`, `robots.txt` e sitemap com as duas línguas. |
| R9 | Fora de produção (`VERCEL_ENV` diferente de `production` ou ausente), gerar `robots.txt` com `Disallow: /` e `<meta name="robots" content="noindex">`. |
| R10 | Página 404 em HTML semântico com retorno às Homes dos dois idiomas (ver Q15). |
| R11 | Remover Next, `next-intl`, `next-themes`, MDX, `middleware.ts`, `next.config.ts`, a configuração PostCSS e os SVGs de boilerplate depois da paridade. O `favicon.ico` passa para `apps/web/public`. |
| R12 | CI de produto em PR e push na `main`: `pnpm install --frozen-lockfile`, lint, formato, tipos (`tsc` e `astro check`), Vitest, build e Playwright. Sem `--passWithNoTests`. |
| R13 | Vitest com Happy DOM, Testing Library, `user-event` e `jest-dom` para React. Ambiente Node para módulos puros. Container API do Astro para cabeçalho e SEO renderizados. |
| R14 | Playwright nos fluxos críticos em celular, tablet e desktop, com verificação automática de acessibilidade (axe). |
| R15 | Changesets configurado. A CI exige um changeset em PR com mudança de código, e alterações apenas documentais ficam dispensadas, conforme [releases](../aicontext/releases.md). |
| R16 | Leitor MCP fixado pelo SHA `7194e76e11d771e7c57df5d3727bdee0f207452c` (v0.1.0) no workflow e localmente, sem depender de `../morphic` (ver Q10). |
| R17 | O guia de desenvolvimento passa a documentar `pnpm --filter <pacote> add`, `pnpm add -Dw` para ferramentas da raiz e as regras de lockfile desta spec. |
| R18 | Deploy na Vercel configurado por arquivo versionado, com publicação automática da `main` preservada (ver Q1). |
| R19 | Atualizar na mesma entrega os guias e documentos afetados: README, `docs/usage.md`, `docs/mcp.md`, `docs/releases.md`, arquitetura, design system (registro), internacionalização, testes, releases, infraestrutura, desenvolvimento e decisões. Validar o manual pelo MCP. |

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

Regras com `caseSensitive: true`. Na Vercel, a comparação de `source` ignora maiúsculas por padrão ([documentação](https://vercel.com/docs/project-configuration/vercel-json)). Sem essa opção, `/pt-br` casaria com `/pt-BR` e entraria em loop. A query string é preservada.

| Origem | Destino |
| --- | --- |
| `/en` | `/` |
| `/en/:path*` | `/:path*` |
| `/pt-BR` | `/pt-br` |
| `/pt-BR/:path*` | `/pt-br/:path*` |
| `/pt-br/` (barra final) | `/pt-br`, via `trailingSlash: false` |

O status (307 ou 308) depende de Q3. `/` deixa de redirecionar para `/pt-BR` e passa a servir o inglês. O cookie `NEXT_LOCALE` é ignorado. As regras não geram páginas de redirecionamento do Astro. Isso evita `dist/pt-BR` e `dist/pt-br` no mesmo build, que colidem em sistemas de arquivos sem distinção de maiúsculas.

```ts
const LEGACY_REDIRECTS: ReadonlyArray<{ source: string; destination: string }>
resolveLegacyRedirect(pathname: string): string | null // null para caminhos canônicos
```

### Catálogos de mensagens

Arquivos `apps/web/src/i18n/messages/en.json` e `pt-BR.json`. As chaves existentes são preservadas e as novas estão indicadas:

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

`localStorage.theme ∈ {"light","dark","system"}`. O tema resolvido aplica `class="dark"` e `style="color-scheme"` em `<html>` antes da primeira pintura. Mudanças do sistema são acompanhadas quando o modo é `system`. Sem acesso a `localStorage` (bloqueado), o tema segue o sistema sem erro.

### Workspace e fronteira com a P2

```text
/                      workspace: orquestração, ferramentas comuns, governança, docs
├─ package.json        name "portfolio", version do produto, scripts `pnpm -r`
├─ pnpm-workspace.yaml apps/*, packages/* (já existente)
├─ pnpm-lock.yaml      único
├─ .changeset/         config e changesets
├─ .github/workflows/  docs.yml (pin por SHA) e ci.yml (P1)
├─ vercel.json         gerado do mapa de redirecionamentos (P1)
├─ apps/web            P1
├─ apps/api            P2
├─ apps/worker         P2
└─ packages/           nenhum criado pela P1
```

- A P1 não cria `apps/api`, `apps/worker` nem `packages/*`. Locales e catálogos ficam em `apps/web` até haver um segundo consumidor. A extração para `packages/i18n` cabe à spec desse consumidor, coordenada com a web.
- Os scripts da raiz executam `pnpm -r --if-present <script>`. Assim, pacotes da P2 entram na CI sem editar `ci.yml`, desde que exponham `lint`, `type-check`, `test` e `build`.
- Arquivos compartilhados que as duas etapas podem tocar: `package.json` da raiz, `pnpm-workspace.yaml` (`allowBuilds`), `pnpm-lock.yaml`, `.changeset/config.json`, configs de ESLint, Prettier e TypeScript base, `.github/workflows/ci.yml` e `aicontext/INDEX.md`. Cada etapa faz nesses arquivos a menor alteração possível.

### Regras de lockfile

1. Um lockfile, sem edição manual e sem lockfile de outro gerenciador. A versão do pnpm vem de `packageManager`.
2. Dependência de app: `pnpm --filter @portfolio/<app> add <pkg>` (ou `add -D`). Ferramenta da raiz: `pnpm add -Dw <pkg>`. Nunca instalar dependência de app na raiz.
3. Mudanças de dependências ficam em commits próprios (`chore(deps)` ou junto da feature que as usa), com manifesto e lockfile juntos.
4. Em conflito no rebase, adotar o `pnpm-lock.yaml` da `main`, rodar `pnpm install` para reaplicar os manifestos da branch, conferir com `pnpm install --frozen-lockfile` e revisar o diff. Nunca resolver o lockfile linha a linha.
5. Mudanças em `allowBuilds` exigem justificativa no guia de infraestrutura e revisão das duas etapas.
6. A etapa que fizer merge depois rebaseia sobre a `main` e reexecuta a CI completa. A ordem proposta está em Q14.

### Deploy na Vercel (proposta, ver Q1 e Q2)

`vercel.json` na raiz. O Root Directory do projeto continua `.`:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": "astro",
  "installCommand": "pnpm install --frozen-lockfile",
  "buildCommand": "pnpm --filter @portfolio/web build",
  "outputDirectory": "apps/web/dist",
  "trailingSlash": false,
  "redirects": [{ "source": "/pt-BR", "destination": "/pt-br", "caseSensitive": true }]
}
```

Node 26 (já é o padrão da Vercel e o declarado em `engines`). Com o `vercel.json` no mesmo commit que remove o Next, o merge troca o build de forma atômica, e um revert restaura o anterior.

### Leitor MCP (proposta, ver Q10)

`pnpm docs:setup` prepara `.cache/morphic` (ignorado pelo Git) no SHA fixado, confere `git rev-parse HEAD` e instala com `--frozen-lockfile`. `docs:mcp` e `docs:check` usam esse diretório e aceitam `MORPHIC_DIR` como substituto explícito, que também tem o SHA conferido. O workflow usa `ref: 7194e76e11d771e7c57df5d3727bdee0f207452c # v0.1.0`. O SHA é definido em um único lugar lido pelo script, e um teste compara o workflow com ele.

## Critérios de aceite

| ID | Verificação | Resultado esperado |
| --- | --- | --- |
| CA-01 | `pnpm install --frozen-lockfile` em clone limpo | Sucesso, com um só lockfile na raiz e sem `apps/api` ou `apps/worker` criados pela P1 |
| CA-02 | Vitest: `resolveLegacyRedirect` | `/pt-BR/x?a=1` → `/pt-br/x?a=1`, `/en` → `/`, `/en/x` → `/x`, `/pt-br` e `/` → `null`. Para todo destino, `resolveLegacyRedirect(destino)` é `null` |
| CA-03 | Vitest: o `vercel.json` gerado é igual ao arquivo versionado | Falha se houver divergência. Toda regra que só muda maiúsculas tem `caseSensitive: true` |
| CA-04 | Smoke HTTP na prévia e na produção da Vercel (`curl -sI`) | `/pt-BR`, `/pt-BR/`, `/en`, `/en/` respondem com o status de Q3 e `Location` canônico. O destino responde 200 sem novo redirecionamento |
| CA-05 | Vitest: catálogos | Mesmas chaves, sem valores vazios. Remover uma chave do `pt-BR` quebra `type-check` |
| CA-06 | Container API: Home `en` e `pt-br` | `lang` (`en`/`pt-BR`), `title` e `description` do catálogo, canonical próprio, `hreflang` recíproco e `x-default`, `og:locale` e JSON-LD válido |
| CA-07 | Build com e sem `VERCEL_ENV=production` | Produção: `robots.txt` permite e o sitemap lista `/` e `/pt-br` com alternates. Fora de produção: `Disallow: /` e `noindex` |
| CA-08 | Testing Library: `ThemeToggle` | Nome acessível, operável por teclado, persiste em `localStorage.theme` e aplica `.dark`. Valor inválido equivale a `system` |
| CA-09 | Playwright: tema | Escolher escuro e recarregar: `.dark` presente antes do primeiro frame, sem flash (nenhum frame claro capturado) e CLS 0 |
| CA-10 | Playwright: idioma | Em `/`, o alternador leva a `/pt-br` e de volta, com o foco preservado no alternador e o `lang` atualizado |
| CA-11 | Playwright: teclado | O primeiro Tab foca “pular para o conteúdo”, que leva o foco a `main`. Todos os controles são alcançáveis, com foco visível |
| CA-12 | Playwright + axe, nos dois temas e dois idiomas, em celular, tablet e desktop | Nenhuma violação WCAG 2.1/2.2 A/AA detectável. A revisão manual com leitor de tela e zoom de 200% fica registrada no PR |
| CA-13 | Playwright: rota inexistente | Status 404 com links para as duas Homes |
| CA-14 | Hidratação | Só `ThemeToggle` é ilha. O alternador de idioma funciona com JavaScript desligado. JS da Home dentro do orçamento de Q13 |
| CA-15 | Paridade antes da remoção | Checklist no PR com evidências: textos da Home, título e descrição por idioma, tokens (diff zero dos valores), fontes, favicon e tema sistema/claro/escuro |
| CA-16 | `rg -i "next|mdx" --files-with-matches` em código e manifestos | Nenhuma ocorrência fora do histórico, das notas e da documentação da migração |
| CA-17 | CI em PR | Jobs de instalação congelada, lint, formato, tipos, testes, build e E2E obrigatórios. Um teste falho bloqueia o merge. `--passWithNoTests` está ausente |
| CA-18 | Changesets | PR com código e sem changeset falha. PR só com documentação passa. `changeset status` mostra `minor` |
| CA-19 | Leitor MCP | Com `../morphic` ausente ou em outra branch, `pnpm docs:setup && pnpm docs:check` passa. Um SHA divergente aborta com mensagem clara. O workflow usa o SHA |
| CA-20 | Deploy | A prévia da Vercel do PR (se habilitada, ver Q9) e a produção após o merge servem o Astro. Reverter o merge volta a publicar o Next |
| CA-21 | Documentação | `pnpm docs:check` passa e os links relativos dos guias alterados são válidos |

## Plano

1. **Esqueleto do workspace:** `apps/web` com Astro, React, Tailwind v4 e shadcn, ao lado do Next da raiz. Scripts recursivos e ferramentas compartilhadas. A Vercel continua publicando o Next.
2. **Domínio de i18n e rotas (TDD):** redirecionamentos, registro de rotas, catálogos e `t()`.
3. **Layout e SEO:** `BaseLayout`, `SeoHead`, `SiteHeader`, `SkipLink`, `LanguageSwitcher`, Home e 404, sitemap e robots.
4. **Tema:** script inline, hook `useTheme` e ilha `ThemeToggle` (TDD).
5. **CI, Changesets e leitor MCP:** `ci.yml`, `.changeset`, `docs:setup` e pin por SHA.
6. **E2E e paridade:** suíte Playwright e checklist CA-15.
7. **Corte:** remover Next e MDX, adicionar o `vercel.json` e atualizar a documentação e o changeset, no mesmo PR. Validar na prévia e fazer o merge.

## Tarefas

- [ ] T1 Criar `apps/web` e mover a configuração de ESLint (flat, typescript-eslint, astro, jsx-a11y, react-hooks), Prettier (plugin astro) e TypeScript base. Scripts `pnpm -r`. Vitest em Happy DOM. Validar Q6 (versionamento da raiz) antes de configurar o Changesets.
- [ ] T2 Escrever o primeiro teste (TDD abaixo), depois implementar `legacy-redirects.ts`, `routes.ts`, os catálogos e `t()`, cobrindo CA-02 e CA-05.
- [ ] T3 Gerador e teste de divergência do `vercel.json` (CA-03).
- [ ] T4 Layout, componentes, Home e 404 com os testes de Container API (CA-06, CA-07, CA-13).
- [ ] T5 `useTheme`, `ThemeToggle` e script inline (CA-08).
- [ ] T6 `ci.yml`, Changesets e `docs:setup`/pin (CA-17 a CA-19). Corrigir o guia de pnpm (R17).
- [ ] T7 Playwright em três viewports com axe (CA-09 a CA-12, CA-14). Orçamento de JS.
- [ ] T8 Paridade (CA-15), remoção do Next e do MDX, `vercel.json` (CA-16, CA-20).
- [ ] T9 Atualizar documentação e registro de componentes, decisões, changeset `minor` e validação MCP (CA-21). Smoke CA-04 na prévia e, após o merge, em produção.

## TDD: primeiro teste a falhar

`apps/web/src/i18n/legacy-redirects.test.ts`, ambiente Node:

```ts
it("sends /pt-BR paths to /pt-br in one hop", () => {
  expect(resolveLegacyRedirect("/pt-BR/about?ref=x")).toBe("/pt-br/about?ref=x")
  for (const { destination } of LEGACY_REDIRECTS) {
    expect(resolveLegacyRedirect(destination)).toBeNull()
  }
})
```

Começa com um stub que retorna `null`, e a falha deve vir da asserção, não de import ausente. Esse teste cobre o maior risco da migração (loop por maiúsculas) antes de qualquer página.

## Migração e reversão

- **Ordem:** o Astro convive com o Next em `apps/web` até a paridade. A remoção do Next e o `vercel.json` entram juntos no último commit do PR. A `main` nunca recebe um estado intermediário sem build válido.
- **Consumidores:** links `/en` e `/pt-BR` em perfis externos continuam funcionando pelo redirecionamento. Notas de 0.3.0 e `docs/releases.md` explicam a troca de URL e o fim do redirecionamento de `/` para português.
- **Reversão:** promover o deploy anterior na Vercel (Instant Rollback) para recuperar a produção na hora. Depois, `git revert` do merge para alinhar a `main`, o que restaura o build do Next. Ressalva: um redirecionamento permanente fica em cache nos navegadores, e por isso Q3 propõe começar com status temporário. Não há dados nem migrações de banco.
- **Leitor MCP:** quem usa `../morphic` passa a rodar `pnpm docs:setup`. `MORPHIC_DIR` preserva um fluxo local explícito.

## SemVer

`minor`: **0.2.0 → 0.3.0**. Abaixo de 1.0.0, a mudança de URL entra como `minor` com migração documentada, conforme [releases](../aicontext/releases.md). Se a P2 for liberada no mesmo ciclo do Changesets, as duas mudanças compõem uma única versão. O número final é calculado pelo Changesets. O 0.2.0 ainda está como “Unreleased” no [CHANGELOG](../CHANGELOG.md) e sem tag (ver Q7).

## Dependências propostas

Em `apps/web`: `astro`, `@astrojs/react`, `@astrojs/sitemap`, `@astrojs/check`, `react`, `react-dom`, `tailwindcss`, `@tailwindcss/vite`, `@tailwindcss/typography`, `tw-animate-css`, `shadcn`, `radix-ui`, `class-variance-authority`, `clsx`, `tailwind-merge`, `lucide-react` e Geist auto-hospedada (API de fontes do Astro, se estável na versão fixada, ou Fontsource). Para testes: `vitest`, `happy-dom`, Testing Library, `@playwright/test` e `@axe-core/playwright`. Na raiz: `@changesets/cli`, ESLint e plugins (`typescript-eslint`, `eslint-plugin-astro`, `eslint-plugin-jsx-a11y`, `eslint-plugin-react-hooks`), `prettier`, `prettier-plugin-astro`, `prettier-plugin-tailwindcss`, `typescript`, `husky` e `lint-staged`. As versões são definidas pelo lockfile no momento da implementação.

## Dúvidas para aprovação

| ID | Questão | Opções e impacto | Recomendação |
| --- | --- | --- | --- |
| Q1 | Como manter o deploy automático na Vercel | (a) `vercel.json` versionado na raiz: atômico e reversível por revert. (b) Alterar o Root Directory no painel para `apps/web`: exige ação manual sincronizada com o merge e quebra o Next se for antecipada. (c) Pausar o deploy automático até a P3: deixa a produção desatualizada. | (a). O proprietário confirma no painel que não há overrides conflitantes (Root Directory `.`, Node 26) |
| Q2 | Modo de saída do Astro na P1 | (a) Estático sem adapter: mais simples, sem servidor. Redirecionamentos e 404 dependem da Vercel. (b) `@astrojs/vercel`: SSR disponível, acoplado à Vercel e trocado na P3. (c) `@astrojs/node`: alinhado à VPS, mas a Vercel não o executa. | (a). O adapter Node entra na P3 com o container |
| Q3 | Status dos redirecionamentos | 308 desde o início sinaliza a mudança definitiva aos buscadores, mas fica em cache e prejudica o rollback. 307 permite reverter, com consolidação de SEO mais lenta. | 307 no 0.3.0 e mudança para 308 em um `patch` após um período de estabilidade definido pelo proprietário |
| Q4 | Detecção de idioma em `/` | (a) Nenhuma. (b) Sugestão não intrusiva. (c) Redirecionamento por `Accept-Language`: exige servidor e prejudica cache e SEO. | (a). Visitantes em português chegam por `/pt-br` ou pelo alternador |
| Q5 | Navegação na P1 | (a) Home, idioma e tema, sem links para páginas ausentes. (b) Placeholders de Sobre, Projetos e Blog: páginas vazias indexáveis. | (a). As rotas ficam reservadas no contrato |
| Q6 | Versão do produto com Changesets | O MCP lê a `version` da raiz. (a) Versionar a raiz pelo Changesets, se suportado em workspace pnpm (validar na T1). (b) Grupo `fixed` dos apps mais um script que sincroniza a raiz, com teste de igualdade. (c) Versão manual. Também define onde ficam as notas: o `CHANGELOG.md` da raiz ou o do pacote. | (a) se a validação passar, senão (b). Manter o `CHANGELOG.md` da raiz como nota do produto |
| Q7 | Automação de release na P1 | (a) Apenas checagem de changeset no PR e `changeset version` manual. (b) `changesets/action` abrindo o PR “Version Packages”, sem tag nem GitHub Release. (c) Fluxo completo com tag e Release (GHCR continua na P3). Pendente: datar o 0.2.0 e criar a tag `v0.2.0` em `483c007`. | (b), com tags e Releases na P3. O proprietário decide sobre a tag `v0.2.0` |
| Q8 | E2E sem imagem de release | O [contrato](../aicontext/releases.md) prevê build da imagem e E2E sobre ela, mas imagem só existe na P3. Na P1, o E2E roda sobre `astro preview` do artefato estático. | Aceitar como desvio transitório registrado, a encerrar na P3 |
| Q9 | Verificação HTTP dos redirecionamentos | O `astro preview` não aplica o `vercel.json`. (a) Smoke manual (`pnpm smoke:redirects <url>`) na prévia e na produção, registrado no PR. (b) Job da CI contra a prévia da Vercel, que exige prévias habilitadas e um segredo de bypass de proteção. | (a) na P1. O proprietário confirma se as prévias de PR estão ativas |
| Q10 | Pin do leitor MCP | (a) `docs:setup` em `.cache/morphic` no SHA, reproduzível local e na CI. (b) Dependência Git via pnpm: inviável para o servidor, porque o Node não remove tipos de `.ts` em `node_modules`, e os testes do Morphic exigem as devDependencies dele. (c) Nova release do Morphic com JS e `bin`: depende de outro repositório. | (a) agora e (c) em uma release futura do Morphic |
| Q11 | Dependências sem uso | `@aws-sdk/client-s3`, TanStack Query, React Hook Form, `@hookform/resolvers`, `gray-matter`, `reading-time`, MDX e `zod` não têm uso na web da P1. Mantê-las contraria a Constituição I. Sem biblioteca de i18n, o `t()` fica próprio e tipado. | Remover e deixar que cada etapa as reintroduza com uso. Aprovar a lista de dependências acima |
| Q12 | Observabilidade da web na P1 | A Constituição VII pede instrumentação na primeira entrega executável, mas não há coletor até a P3. (a) Expor a versão (`<meta name="version">`) e medir no laboratório na CI. (b) Coletar Web Vitals e erros para um endpoint temporário. | (a). RUM e exportação OTLP na P3, registrado como pendência |
| Q13 | Orçamento de desempenho | As fontes não trazem números. Proposta: Lighthouse mobile de laboratório ≥ 95 em desempenho e acessibilidade, CLS 0 e teto de JS da Home medido na T7 com tolerância de 10% como regressão. | Aprovar os critérios. O número do teto é fixado na implementação e registrado no guia |
| Q14 | Coordenação com a P2 | Nomes `@portfolio/web`, `@portfolio/api` e `@portfolio/worker`. Ordem de merge: a P1 traz a CI e o Changesets dos quais a P2 depende. | P1 primeiro e P2 rebaseia. Confirmar os nomes com a P2 |
| Q15 | 404 e SEO mínimo | (a) 404 único bilíngue. (b) 404 por idioma: exige roteamento por prefixo na hospedagem. Sem imagem OG nem dados de `Person`/`sameAs` nas fontes. | (a), Twitter Card `summary` sem `og:image` e JSON-LD `WebSite`. `Person` fica para a etapa das páginas públicas |

## Notas

- O guia de [infraestrutura](../aicontext/infraestrutura.md) continua dizendo que não há stack Docker implantada. A Vercel permanece transitória até a P3/P7.
- A Container API do Astro ainda pode ser experimental na versão fixada. Se mudar, ajustar apenas o utilitário de teste.
- Desativar a telemetria do Astro na CI (`ASTRO_TELEMETRY_DISABLED=1`).
- A P2 cadastra a spec 003 no índice. Um conflito na tabela do índice se resolve mantendo as duas linhas.
