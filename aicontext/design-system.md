# Design system e registro de componentes

## Identidade aprovada

A marca, a paleta, a direção de arte e as peças externas estão na [identidade visual](identidade-visual.md). Este guia trata de componentes, estados e código.

**Hybrid:** Product Engineering na Home e projetos, Technical Editorial em biografia e artigos. Uma identidade de marca com superfícies pública e administrativa independentes. Tipografia, hierarquia e conteúdo têm prioridade. Evitar múltiplos accents, cores locais hardcoded, sombras pesadas, glassmorphism, neumorphism e animação de rolagem intrusiva.

| Elemento | Em código |
| --- | --- |
| Ritmo | Escala de 8px; cards com borda e sem sombra. Bento inicialmente restrito a projetos. |
| Movimento | Transições breves de cor e opacidade; respeitar `prefers-reduced-motion`. |
| Tema | Preferência do sistema por padrão, seleção pessoal claro/escuro. Diferenciar da configuração da marca. |

A web usa [tokens CSS em OKLCH](../apps/web/src/styles/global.css), a Geist auto-hospedada ([faces e pré-carga](../apps/web/src/styles/fonts.ts), arquivos do Fontsource) e a [configuração shadcn](../apps/web/components.json). São a fonte dos valores implementados. Migrar para [Morpheus](integracoes/morpheus.md) sem duplicar esses valores em componentes. As faces usam `font-display: optional` com pré-carga da Latin: a fonte que não chega antes da primeira pintura não é trocada depois, o que mantém o CLS em 0. A vitrine segue a mesma regra com os mesmos arquivos ([cópia no build](modulos/portfolio.md#páginas-provisórias-na-vercel)).

No padrão inicial, usar `border border-border bg-card rounded-lg p-4 md:p-6` nos cards e `bg-foreground text-background` na ação principal: o ciano com texto branco tem cerca de 2,4:1. O foco visível usa `focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground`: o anel `--ring` (ciano) tem cerca de 2,4:1 sobre branco no tema claro, abaixo dos 3:1 exigidos para indicador de foco (WCAG 2.2, 1.4.11); `--foreground` tem mais de 15:1 nos dois temas. O contorno não participa das transições do botão. Reservar `prose` do `@tailwindcss/typography` para o corpo do artigo. O [layout base](../apps/web/src/layouts/BaseLayout.astro) aplica o tema por classe em `<html>`; os componentes consomem tokens sem condicionais por modo.

**Texto de link:** o `primary` (cyan-500 no claro) tem cerca de 2,4:1 sobre o fundo branco e não serve como cor de texto. Links de texto usam `text-foreground` com sublinhado `decoration-primary`, como na [página 404](../apps/web/src/pages/404.astro), sem alterar os tokens aprovados. A marca não tem segundo acento nem ciano escuro para texto.

**Tema:** um `switch` nativo na [ilha](../apps/web/src/theme/ThemeToggle.tsx), único controle de tema. Tem nome estável ("Dark mode" ou "Modo escuro") e fica ligado no escuro, seja o tema escolhido ou do sistema. Sem escolha salva, a página segue o sistema. Um acionamento inverte o tema da página: se o novo difere do sistema, salva; se coincide, remove a escolha (`choosePreference`, em [`theme.ts`](../apps/web/src/theme/theme.ts)). Uma escolha salva só muda por outro acionamento. Os valores antigos valem, e `system` equivale a não ter escolha. Se o armazenamento recusar gravar ou remover, a troca fica na página, inclusive ao voltar do cache de navegação. Trilho `muted-foreground` no claro e `primary` no escuro, com cursor `background` e ícone `foreground` nos dois: pelos tokens, cursor/trilho e trilho/página têm 4,73:1 no claro e 10,94:1 no escuro.

**Primeira pintura do tema:** o script do `head` grava em `<html>` a classe, o `color-scheme` e `data-theme-preference` (`light`, `dark` ou `system`, sem escolha). Cursor e ícone seguem o CSS (`dark:`), não o estado do React. O HTML do servidor é igual para todos, com o `switch` desligado. O mesmo script o corrige assim que o parser cria o botão, antes do primeiro foco, e para de procurá-lo ali ou no fim do documento. A primeira renderização no navegador parte do que ele deixou em `<html>`, então não há diferença na hidratação. Antes dela o `switch` anuncia o estado certo, mas ainda não responde. Enquanto a ilha não chega, o script também acompanha o sistema, se não houver escolha, e relê a escolha ao voltar do cache de navegação (`pageshow` com `persisted`), sem transições. A entrega acontece no primeiro efeito da ilha montada, e não quando o Astro retira `ssr`, o que ocorre antes do commit do React: a ilha instala os próprios listeners, mostra o tema e envia `theme:hydrated` ao documento. Nesse instante o script acerta o `switch` pela última vez, retira os listeners dele e não toca mais na ilha; há sempre um só de cada. Numa página sem a ilha, como a 404, continua ativo. Sem JavaScript o atributo não existe: os [estilos globais](../apps/web/src/styles/global.css) seguem o sistema e escondem `[data-theme-controls]`. Esse contêiner tem o tamanho do `switch`: o Astro escreve os scripts da ilha antes dela, e o navegador pode pintar o cabeçalho nesse ponto; sem o espaço reservado, o chip se desloca quando o `switch` chega. Mudar o tema por outro caminho exige gravar os três valores com `applyTheme`.

**Primeira tecla na hidratação:** a tecla que faz a ilha hidratar executa a ação logo depois do commit. Por isso o [hook](../apps/web/src/theme/use-theme.ts) lê a escolha e instala os listeners em `useLayoutEffect`, e inverte o tema da página, não o do estado. Um efeito comum leria o valor salvo por cima da escolha ou perderia uma mudança do sistema logo depois de removê-la.

**Idioma:** chip `EN | PT-BR` em ordem fixa, com trilho de 28 px como o do `switch`. O atual é texto com `aria-current`, em cápsula `foreground` com peso maior; só o outro é link, sublinhado. O link tem 44 px de altura e de largura mínima, sem fundo, e a margem do chip reserva essa altura, também sem JavaScript, para o alvo não tocar o menu.

**Cabeçalho do Astro:** os controles vêm antes do menu no HTML, e uma linha flexível invertida os coloca à direita, como na vitrine. O menu começa por Home e desce para a linha de baixo quando não cabe, sem ponto de quebra fixo. Um texto longo quebra dentro do próprio link, até no meio de uma palavra, sem rolagem horizontal; o trilho do chip cresce junto. O código do idioma atual nunca quebra.

**Movimento:** com `prefers-reduced-motion: reduce`, uma regra global reduz animações e transições, inclusive as dos primitivos do shadcn/ui. A troca de tema suspende transições até o próximo frame.

## Direção alpina da P4

Direção escolhida para o site público, com [spec e plano aprovados](../specs/005-site-publico.md#7-acessibilidade-e-desempenho). Na abertura da Home, uma composição original de montanhas e neve mostra o vale, o lago e os cumes. Usar Geist Sans e Mono, planos Zinc e um único acento ciano pelos tokens atuais, nos dois temas. Reservar o ciano de baixo contraste para detalhes decorativos. Morpheus fica para a P5.

Em Sobre, Experiência e Projetos, retomar discretamente a paisagem sem competir com texto, datas, filtros e links. Contato encerra o percurso sem sugerir que uma mensagem foi enviada. Em Sobre e nos artigos, preservar a coluna de leitura; os artigos não têm cena. A metáfora não cria etapas de navegação nem muda rotas, telas ou ordem das seções.

As cenas são estáticas e não têm marcos nem trilha desenhada ([decisão de 2027-01-01](../specs/005-site-publico.md#ajustes-de-2027-01-01)). Sem JS decorativo obrigatório, captura da rolagem ou sobreposição ao texto. Conferir o [roteiro de acessibilidade e movimento](../specs/005-site-publico.md#roteiro-de-acessibilidade-e-movimento).

### O que já existe

A [identidade visual e os controles](../specs/005-site-publico.md#identidade-visual-e-controles) da Spec 005 detalham esta direção: fase da luz por página e tema, ordem do cabeçalho, composição de Contato e controle de tema.

- **Na vitrine e no Astro:** chip de idioma e `switch` de tema, à direita em todas as larguras, sem o nome do site no cabeçalho. São implementações separadas, com o mesmo comportamento, os mesmos nomes acessíveis e a mesma chave `theme`. As regras de primeira pintura e hidratação acima são as do Astro.
- **Só na vitrine (V1):** uma cena em cada uma das cinco páginas e a composição de Contato, nas [páginas provisórias da Vercel](modulos/portfolio.md#páginas-provisórias-na-vercel).
- **No Astro:** a cena de Início, na Home. O componente `Landscape` já tem as cinco; cada página nova usa a sua, e a composição de Contato vem com a página.

**Duas cópias até a P4d:** as imagens não recebem `showcase/`, então o Astro tem os próprios [SVG](../apps/web/src/components/landscape/scenes/) e [CSS](../apps/web/src/components/landscape/landscape.css). Mudar um desenho, recorte ou cor exige mudar os dois lados: [`showcase-parity.test.ts`](../apps/web/src/components/landscape/showcase-parity.test.ts) reprova qualquer diferença, menos o seletor do tema. No Astro, a arte segue `.dark` e, sem `data-theme-preference`, o sistema, como os tokens. O contêiner em volta de `main`, no layout base, dá à cena a largura da página sem a barra de rolagem.

Nos dois, a cena é o último elemento da abertura, em fluxo, com proporção fixa no CSS e fora da árvore de acessibilidade. Cada cor da ilustração é um par claro e escuro em variáveis `--alpine-*`, de uso exclusivo da arte; texto e controles usam os tokens. Os IDs do SVG começam por `alpine-<página>-`, para não colidir com âncoras e controles. Abaixo de 30rem, as laterais são cortadas sem perder os cumes principais nem os reflexos; em Projetos, o corte deixa de fora os pinheiros e um cume menor. A impressão omite a cena.

**Larguras:** a cena da Home ocupa a tela até 1440 px; as de Sobre, Experiência e Projetos têm no máximo 40rem, à direita; a de Contato vai de borda a borda em qualquer largura. Em Contato, as 76 unidades mais baixas do desenho são só terreno: o CSS as corta e as tira do fluxo para a paisagem assentar no rodapé. Se o desenho mudar, rever esse número em `style.css`. Em telas altas, o que cresce é o céu.

**Cabeçalho:** o HTML traz os controles antes do menu, e uma linha flexível invertida os coloca à direita. Sem espaço, o menu desce para a linha de baixo, sem ponto de quebra fixo. Motivo da ordem na [Spec 005](../specs/005-site-publico.md#identidade-visual-e-controles).

## Estados e acessibilidade

Usar HTML semântico (`header`, `nav`, `main`, `article`, `aside`, `footer`), teclado, foco visível com contorno `foreground` de 2px e contraste mínimo de 3:1 contra os fundos adjacentes nos dois temas, nomes acessíveis e `aria-label` só quando necessário. O link de idioma, os links do menu e os itens de menu recebem o mesmo contorno, desenhado para dentro (`outline-offset: -2px`) para não ser recortado nem cobrir o vizinho; a seleção tem indicação própria, separada do foco. O teste de navegador mede, nos dois temas, o contraste renderizado de cada controle e confere que o contorno cabe no cabeçalho. Verificar WCAG 2.2 AA, contraste nos dois temas, leitura em telas pequenas, leitor de tela e zoom. Mínimo 4,5:1 para texto normal e 3:1 para texto grande e indicadores essenciais. Usar `eslint-plugin-jsx-a11y` nas superfícies JSX.

Toda listagem e operação assíncrona acima de 200 ms exige carregamento contextual, erro acionável, vazio descritivo e sucesso perceptível conforme aplicável. Reservar dimensões de imagens e skeletons; limitar hidratação, usar lazy loading fora da área crítica e medir Web Vitals.

## Registro implementado

| Componente | Local e tipo | Responsabilidade e entradas |
| --- | --- | --- |
| BaseLayout | [layout](../apps/web/src/layouts/BaseLayout.astro), Astro | Página localizada: `locale`, `routeId`; lê as páginas publicadas do conteúdo; `html[lang]`, cabeçalho, `main#main` e rodapé |
| BaseHead | [componente](../apps/web/src/components/BaseHead.astro), Astro | Charset, script inline de tema (primeiro script, bloqueante), viewport, favicon, fontes e `<meta name="version">` (R20) em toda página, inclusive a 404 |
| SeoHead | [componente](../apps/web/src/components/SeoHead.astro), Astro | `locale`, `routeId`, `equivalents`, `image?`; título, descrição, canonical, `hreflang` só das versões publicadas, Open Graph, Twitter Card, imagem social com descrição, JSON-LD `WebSite` na Home e `noindex` fora de produção |
| SkipLink | [componente](../apps/web/src/components/SkipLink.astro), Astro | `locale`; primeiro foco da página, leva a `main#main` |
| SiteHeader | [componente](../apps/web/src/components/SiteHeader.astro), Astro | `locale`, `routeId`, `pages`, slot `actions`; alternador, ações e, depois deles, um só menu com Home e as páginas publicadas no idioma, com `aria-current`. Avisa quando a página não tem tradução |
| LanguageSwitcher | [componente](../apps/web/src/components/LanguageSwitcher.astro), Astro, sem JS | `locale`, `target`, `describedBy?`; chip `EN \| PT-BR`; link só no outro idioma, para o equivalente ou, sem ele, para a saída que o texto nomeia, com `hreflang` e `lang` |
| HomeContent | [componente](../apps/web/src/components/HomeContent.astro), Astro | `locale`; conteúdo da Home, com a cena depois do título |
| Landscape | [componente](../apps/web/src/components/landscape/Landscape.astro), Astro, sem JS | `scene` (`home`, `about`, `experience`, `projects`, `contact`); SVG decorativo no HTML, uma vez por página, direto em `main` ou em bloco centralizado. O CSS vem com os estilos globais |
| ThemeToggle | [ilha](../apps/web/src/theme/ThemeToggle.tsx), React `client:load` | `label`; `switch` com esse nome, trilho de 52 × 28 px em alvo de 52 × 44 px, com o [hook](../apps/web/src/theme/use-theme.ts) `useTheme` |
| Button, DropdownMenu | [ui](../apps/web/src/components/ui/), shadcn/ui (Radix) | Primitivos gerados pelo CLI do shadcn; variantes `default`, `ghost` e tamanhos, entre outras. O foco usa `outline-foreground`; os itens do menu usam contorno interno e não animam o contorno. Sem uso nas páginas atuais |
| Chip de idioma (vitrine) | [`languageChip`](../showcase/render.mjs), HTML, sem JS | `EN` e `PT-BR` em ordem fixa; o atual é texto com `aria-current`, o outro é o único link, segundo foco da página. Trilho de 28 px; link com 44 px de altura e largura mínima, sem fundo, para a área de toque não aparecer |
| Tema (vitrine) | [`themeSwitch`](../showcase/render.mjs), HTML e script do `head` | `switch` `#theme` com nome fixo e estado do tema efetivo, trilho de 52 × 28 px em alvo de 52 × 44 px. Oculto sem JS |
| Canais de Contato (vitrine) | [`renderContact`](../showcase/render.mjs), HTML, sem JS | 1 a 3 canais `linkedin`, `github` ou `email`, com ícone próprio, nome e endereço visíveis; seta só nos que abrem outro site. LinkedIn vem primeiro; o primeiro é preenchido e maior, os outros são contornados |
| Cenas alpinas (vitrine) | [`renderScene`](../showcase/scenes.mjs), [SVG](../showcase/scenes/) inline | Página; devolve a cena decorativa. Página desconhecida é erro |

Registrar cada novo componente na mesma alteração, com tipo, caminho, função, entradas e variantes. Colocar componentes usados por mais de um módulo em `src/components/` da aplicação; específicos em `src/features/<domínio>/components/`. Layouts de rota permanecem na camada de apresentação.
