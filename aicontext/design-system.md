# Design system e registro de componentes

## Identidade aprovada

**Hybrid:** Product Engineering na Home e projetos, Technical Editorial em biografia e artigos. Uma identidade de marca com superfícies pública e administrativa independentes. Tipografia, hierarquia e conteúdo têm prioridade. Evitar múltiplos accents, cores locais hardcoded, sombras pesadas, glassmorphism, neumorphism e animação de rolagem intrusiva.

| Elemento | Orientação inicial |
| --- | --- |
| Tipografia | Geist Sans para corpo e títulos; Geist Mono em código e metadados. Corpo base 16px. |
| Cor | Zinc neutro, accent cyan-500 no claro e cyan-400 no escuro. Ajustar o token para texto conforme contraste, por exemplo cyan-700 no claro. |
| Ritmo | Escala de 8px; cards com borda sutil e sem sombra pesada. Bento inicialmente restrito a projetos. |
| Movimento | Transições de cor e opacidade breves, respeitar `prefers-reduced-motion`. |
| Tema | Preferência do sistema por padrão, seleção pessoal claro/escuro. Diferenciar da configuração da marca. |

A web usa [tokens CSS em OKLCH](../apps/web/src/styles/global.css), a Geist auto-hospedada ([faces e pré-carga](../apps/web/src/styles/fonts.ts), arquivos do Fontsource) e a [configuração shadcn](../apps/web/components.json). São a fonte dos valores implementados. Migrar para [Morpheus](integracoes/morpheus.md) sem duplicar esses valores em componentes. As faces usam `font-display: optional` com pré-carga da Latin: a fonte que não chega antes da primeira pintura não é trocada depois, o que mantém o CLS em 0.

No padrão inicial, usar `border border-border bg-card rounded-lg p-4 md:p-6` nos cards e `bg-primary text-primary-foreground hover:bg-primary/90` nos botões. O foco visível usa `focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground`: o anel `--ring` (ciano) tem cerca de 2,4:1 sobre branco no tema claro, abaixo dos 3:1 exigidos para indicador de foco (WCAG 2.2, 1.4.11); `--foreground` tem mais de 15:1 nos dois temas. O contorno não participa das transições do botão. Reservar `prose` do `@tailwindcss/typography` para o corpo do artigo. O [layout base](../apps/web/src/layouts/BaseLayout.astro) aplica o tema por classe em `<html>`; os componentes consomem tokens sem condicionais por modo.

**Texto de link:** o `primary` (cyan-500 no claro) tem cerca de 2,4:1 sobre o fundo branco e não serve como cor de texto. Links de texto usam `text-foreground` com sublinhado `decoration-primary`, como na [página 404](../apps/web/src/pages/404.astro), sem alterar os tokens aprovados. Um token específico para texto (por exemplo cyan-700) depende de decisão de marca.

**Tema:** dois botões nativos na mesma [ilha](../apps/web/src/theme/ThemeToggle.tsx). O `switch` tem nome estável ("Dark mode" ou "Modo escuro"), fica ligado no escuro, inclusive em Auto, e um acionamento fixa o oposto do tema que está na página. **Auto** volta a seguir o sistema e indica que está ativo com ✓ e `aria-pressed`; o ✓ não entra no nome. Trilho `muted-foreground` no claro e `primary` no escuro, com cursor `background` e ícone `foreground` nos dois: pelos tokens, cursor/trilho e trilho/página têm 4,73:1 no claro e 10,94:1 no escuro.

**Primeira pintura do tema:** o script do `head` grava em `<html>` a classe, o `color-scheme` e `data-theme-preference` (`light`, `dark` ou `system`). Cursor, ícone e ✓ seguem o CSS (`dark:` e `theme-auto:`), não o estado do React. O HTML do servidor é igual para todos, com os estados ARIA de "claro" e "Auto". O mesmo script os corrige assim que o parser cria os botões, antes do primeiro foco, e para de procurá-los ali ou no fim do documento. A primeira renderização no navegador parte do que ele deixou em `<html>`, então não há diferença na hidratação. Antes dela os controles anunciam o estado certo, mas ainda não respondem. Em Auto, o script também acompanha o sistema enquanto a ilha não chega: atualiza tema, `color-scheme` e ARIA, sem transições. A entrega acontece no primeiro efeito da ilha montada, e não quando o Astro retira `ssr`, o que ocorre antes do commit do React: a ilha instala o próprio listener, mostra o tema e envia `theme:hydrated` ao documento. Nesse instante o script acerta os controles pela última vez, retira o listener dele e não toca mais na ilha; há sempre um só. Com tema fixo ele não escuta o sistema. Numa página sem a ilha, como a 404, continua acompanhando. Sem JavaScript o atributo não existe: os [estilos globais](../apps/web/src/styles/global.css) seguem o sistema e escondem `[data-theme-controls]`. Mudar o tema por outro caminho exige gravar os três valores com `applyTheme`.

**Primeira tecla na hidratação:** a tecla que faz a ilha hidratar executa a ação logo depois do commit. Por isso o [hook](../apps/web/src/theme/use-theme.ts) lê a preferência e instala o listener do sistema em `useLayoutEffect`, e inverte o tema da página, não o do estado. Um efeito comum leria o valor salvo por cima da escolha ou perderia uma mudança do sistema logo após Auto.

**Idioma:** chip `EN | PT-BR` em ordem fixa. O atual é texto em cápsula `foreground` com peso maior; só o outro é link, com nome formado pelo código e pelo nome do idioma. Alvos do cabeçalho com ao menos 44 px. A 320 px a linha quebra quando falta largura, e um texto longo quebra dentro do próprio link, até no meio de uma palavra, sem rolagem horizontal. O código do idioma atual nunca quebra.

**Movimento:** com `prefers-reduced-motion: reduce`, uma regra global reduz animações e transições, inclusive as dos primitivos do shadcn/ui. A troca de tema suspende transições até o próximo frame.

## Direção alpina da P4

Direção escolhida para o site público, com [spec e plano aprovados](../specs/005-site-publico.md#7-acessibilidade-e-desempenho). Na abertura da Home, uma composição original de montanhas e neve mostra uma trilha com marcos até o cume. Usar Geist Sans e Mono, planos Zinc e um único acento ciano pelos tokens atuais, nos dois temas. Reservar o ciano de baixo contraste para detalhes decorativos. Morpheus fica para a P5.

Em Experiência e Projetos, retomar discretamente a trilha sem competir com datas, filtros e links. Contato encerra o percurso sem sugerir que uma mensagem foi enviada. Em Sobre e nos artigos, preservar a coluna de leitura. A metáfora não cria etapas de navegação nem muda rotas, telas ou ordem das seções.

Uma animação breve e finita destaca o percurso na abertura. A cena estática já mostra a chegada ao cume. Com movimento reduzido, exibi-la diretamente, sem depender da redução global de duração. Sem JS decorativo obrigatório, captura da rolagem ou sobreposição ao texto. Conferir o [roteiro de acessibilidade e movimento](../specs/005-site-publico.md#roteiro-de-acessibilidade-e-movimento).

### O que já existe

A [identidade visual e os controles](../specs/005-site-publico.md#identidade-visual-e-controles) da Spec 005 detalham esta direção: fase da luz por página e tema, marcos sem traço entre eles e os dois controles de tema.

- **Na vitrine e no Astro:** chip de idioma, `switch` de tema e botão Auto. São implementações separadas, com a mesma chave `theme`; as regras de tema, hidratação e idioma acima são as do Astro, que não usa mais o menu Radix.
- **Só na vitrine (V1):** as cenas de Home, Experiência, Projetos e Contato, nas [páginas provisórias da Vercel](modulos/portfolio.md#páginas-provisórias-na-vercel). Sobre não tem cena. As páginas em Astro continuam sem cena.

Na vitrine, a cena é o último elemento da abertura, em fluxo, com proporção fixa no CSS e fora da árvore de acessibilidade. Cada cor da ilustração é um par claro e escuro em variáveis `--alpine-*`, de uso exclusivo da arte; texto e controles usam os tokens. Os IDs do SVG começam por `alpine-<página>-`, para não colidir com âncoras e controles. Abaixo de 30rem, as laterais são cortadas sem perder marcos. Só os marcos da Home se destacam, uma vez, em 1,4 s, e apenas sem `prefers-reduced-motion: reduce`. A impressão omite a cena.

## Estados e acessibilidade

Usar HTML semântico (`header`, `nav`, `main`, `article`, `aside`, `footer`), teclado, foco visível com contorno `foreground` de 2px e contraste mínimo de 3:1 contra os fundos adjacentes nos dois temas, nomes acessíveis e `aria-label` só quando necessário. Os controles de tema, o link de idioma e os itens de menu recebem o mesmo contorno, desenhado para dentro (`outline-offset: -2px`) para não ser recortado nem cobrir o vizinho; a seleção tem indicação própria, separada do foco. O teste de navegador mede, nos dois temas, o contraste renderizado de cada controle e confere que o contorno cabe no cabeçalho. Verificar WCAG 2.2 AA, contraste nos dois temas, leitura em telas pequenas, leitor de tela e zoom. Mínimo 4,5:1 para texto normal e 3:1 para texto grande e indicadores essenciais. Usar `eslint-plugin-jsx-a11y` nas superfícies JSX.

Toda listagem e operação assíncrona acima de 200 ms exige carregamento contextual, erro acionável, vazio descritivo e sucesso perceptível conforme aplicável. Reservar dimensões de imagens e skeletons; limitar hidratação, usar lazy loading fora da área crítica e medir Web Vitals.

## Registro implementado

| Componente | Local e tipo | Responsabilidade e entradas |
| --- | --- | --- |
| BaseLayout | [layout](../apps/web/src/layouts/BaseLayout.astro), Astro | Página localizada: `locale`, `routeId`; lê as páginas publicadas do conteúdo; `html[lang]`, cabeçalho, `main#main` e rodapé |
| BaseHead | [componente](../apps/web/src/components/BaseHead.astro), Astro | Charset, script inline de tema (primeiro script, bloqueante), viewport, favicon, fontes e `<meta name="version">` (R20) em toda página, inclusive a 404 |
| SeoHead | [componente](../apps/web/src/components/SeoHead.astro), Astro | `locale`, `routeId`, `equivalents`, `image?`; título, descrição, canonical, `hreflang` só das versões publicadas, Open Graph, Twitter Card, imagem social com descrição, JSON-LD `WebSite` na Home e `noindex` fora de produção |
| SkipLink | [componente](../apps/web/src/components/SkipLink.astro), Astro | `locale`; primeiro foco da página, leva a `main#main` |
| SiteHeader | [componente](../apps/web/src/components/SiteHeader.astro), Astro | `locale`, `routeId`, `pages`, slot `actions`; Home, alternador, ações e, depois deles, os links das páginas publicadas no idioma, com `aria-current`. Avisa quando a página não tem tradução |
| LanguageSwitcher | [componente](../apps/web/src/components/LanguageSwitcher.astro), Astro, sem JS | `locale`, `target`, `describedBy?`; chip `EN \| PT-BR`; link só no outro idioma, para o equivalente ou, sem ele, para a saída que o texto nomeia, com `hreflang` e `lang` |
| HomeContent | [componente](../apps/web/src/components/HomeContent.astro), Astro | `locale`; conteúdo da Home |
| ThemeToggle | [ilha](../apps/web/src/theme/ThemeToggle.tsx), React `client:load` | `labels` (`label`, `light`, `dark`, `system`); `switch` nomeado por `label` e botão Auto nomeado por `system`, com o [hook](../apps/web/src/theme/use-theme.ts) `useTheme`; `light` e `dark` seguem no contrato, sem exibição |
| Button, DropdownMenu | [ui](../apps/web/src/components/ui/), shadcn/ui (Radix) | Primitivos gerados pelo CLI do shadcn; variantes `default`, `ghost` e tamanhos, entre outras. O foco usa `outline-foreground`; os itens do menu usam contorno interno e não animam o contorno. Sem uso nas páginas atuais |
| Chip de idioma (vitrine) | [`languageChip`](../showcase/render.mjs), HTML, sem JS | `EN` e `PT-BR` em ordem fixa; o atual é texto com `aria-current`, o outro é o único link, terceiro foco da página |
| Controles de tema (vitrine) | [`themeControls`](../showcase/render.mjs), HTML e script do `head` | `switch` `#theme` com nome fixo e estado do tema efetivo; botão `#theme-auto` com `aria-pressed` e ✓. Ocultos sem JS |
| Cenas alpinas (vitrine) | [`renderScene`](../showcase/scenes.mjs), [SVG](../showcase/scenes/) inline | Página; devolve a cena decorativa ou, em Sobre, texto vazio. Página desconhecida é erro |

Registrar cada novo componente na mesma alteração, com tipo, caminho, função, entradas e variantes. Colocar componentes usados por mais de um módulo em `src/components/` da aplicação; específicos em `src/features/<domínio>/components/`. Layouts de rota permanecem na camada de apresentação.
