# Identidade visual

Consulte antes de criar ou alterar qualquer peça visual do portfólio: páginas do site, ilustrações, imagem social, perfil e READMEs do GitHub, capa e publicações do LinkedIn. Este guia define **como a marca se parece**. Componentes, estados e regras de código ficam no [design system](design-system.md); requisitos aprovados, na [Spec 005](../specs/005-site-publico.md#identidade-visual-e-controles).

**Precedência:** valem a [constituição](../constitution.md), as instruções gerais e a ordem do [índice](INDEX.md). Entre os guias, este é a fonte da marca; o design system trata de componentes e código. Requisitos de página seguem a Spec 005. Uma decisão nova do proprietário atualiza a spec e este guia na mesma entrega.

## Essência

**Uma cordilheira calma, desenhada com precisão.** O conteúdo de engenharia vem primeiro: fundo liso, tipografia forte, muito espaço e um único acento ciano. A paisagem alpina dá caráter e atravessa todas as peças.

| É | Não é |
| --- | --- |
| Preciso, calmo, direto | Corporativo genérico ou "tech" neon |
| Muito espaço e poucas cores na interface | Gradientes, brilho, vidro ou sombras pesadas |
| Uma ilustração forte por página | Enfeites espalhados, ícones 3D, fotos de banco |
| Claro e escuro com a mesma qualidade | Uma versão principal e outra improvisada |

A metáfora é **percurso e perspectiva**: a mesma cordilheira vista de lugares e horas diferentes. Ela nunca vira texto, medalha, ranking, barra de progresso ou promessa sobre a carreira.

## Cores da interface

Neutros puros e um acento. Os valores em código são OKLCH e ficam nos [tokens do site](../apps/web/src/styles/global.css); os hexadecimais abaixo servem para peças fora do código. Os tons de apoio, card e borda vêm dos tokens `--muted-foreground`, `--card` e `--border` de `showcase/style.css`, nas páginas provisórias publicadas; os do Astro ainda diferem (pendência abaixo).

| Papel | Claro | Escuro | Uso |
| --- | --- | --- | --- |
| Fundo | `#ffffff` | `#0a0a0a` | Página. É também o céu das cenas do site |
| Texto | `#0a0a0a` | `#fafafa` | Títulos, corpo, ação principal, foco |
| Texto de apoio | `#5b5b5b` | `#ababab` | Descrições, metadados, menu |
| Contorno de controle | `#5b5b5b` | `#ababab` | Borda de chip e canais secundários (não é o foco) |
| Superfície discreta | `#f5f5f5` | `#262626` | Etiquetas, trilhos |
| Card | `#ffffff` | `#141414` | Blocos com borda |
| Borda | `#dedede` | `#2e2e2e` | Linhas de 1 px |
| **Acento ciano** | `#00b8db` | `#00d3f2` | Sublinhado de link, item atual, `switch` ligado |

O contorno de controle tem 6,79:1 sobre branco e 6,23:1 sobre `#f5f5f5`; no escuro, `#ababab` tem 8,62:1 sobre `#0a0a0a` e 6,59:1 sobre `#262626`, acima dos 3:1 de componente.

**Regras do ciano**

- Um acento por peça, em linhas e áreas pequenas. Nunca como fundo grande.
- No claro, o ciano tem só 2,4:1 sobre branco: **não serve para texto, ícone essencial ou contorno de foco**. Links são texto normal com sublinhado ciano de 2 px.
- A ação principal é preenchida com a cor do texto: preto no claro, branco no escuro. Não com ciano.
- Não criar segundo acento. Laranja e pêssego existem só como luz dentro das ilustrações.

**Fora do site:** GitHub, LinkedIn, READMEs e imagem social não herdam as variáveis CSS do site. Exportar essas peças com os hexadecimais fixos destas tabelas, trocando cada `var(--...)` pela cor correspondente; o par claro e escuro de ilustração e céu vale só nas peças que têm as duas versões.

## Cores das ilustrações

Azuis frios e dessaturados, com uma luz quente pequena. Cada cor é um par claro e escuro, guardado em `--alpine-*` no [CSS das cenas](../showcase/style.css), de uso exclusivo da arte; texto e controles usam os tokens da interface. Para uma peça nova, partir destes tons representativos e copiar os valores exatos da cena mais próxima.

| Papel | Dia | Noite |
| --- | --- | --- |
| Neve e gelo em luz | `#ffffff` `#e5f4fb` `#d5e7f1` | `#f6fdff` `#d9f3ff` `#bbeaff` |
| Neve em sombra | `#a0c6de` `#72a7c7` | `#77aed3` `#457dac` |
| Rocha | `#568db4` `#28618b` | `#2b5586` `#204677` |
| Sombra profunda e pinheiros | `#153e62` `#103754` | `#102948` `#0c1c38` |
| Água | `#cef6fa` `#98dce7` `#489dc0` | `#99d7ef` `#84bedc` `#4c94b3` |
| Luz do amanhecer | `#fff0cb` `#ffd39b` `#ffbc7a` | luar: `#f6fdff` `#c4e3f8` |
| Luz do entardecer | `#ffc688` `#ffac7c` `#ff9360` | luar: `#e0e8ff` `#b1d6ff` |

**Céu.** No site, o céu é o próprio fundo da página, sem cor. Só peças externas, que não controlam o fundo, levam céu em gradiente vertical:

| Peça | Dia, de cima para baixo | Noite, de cima para baixo |
| --- | --- | --- |
| Amanhecer (GitHub) | `#a5d9ef` → `#e6f5ff` → `#ffecd4` | `#071324` → `#123257` → `#42658c` |
| Entardecer (LinkedIn) | `#c2d8ee` → `#fbe3d7` → `#ffe0cb` | `#091326` → `#173158` → `#315578` |
| Imagem social | `#f3fbff` → `#e1f4fa` → `#b2d9ed` | `#091b2e` → `#102742` → `#25477a` |

Paradas em 0%, 60% e 100%.

## Tipografia

**Geist Sans** para tudo; **Geist Mono** para código, etiquetas técnicas e caminhos como `alfredo-petri / portfolio`. Ambas são livres (licença OFL) e servidas pelo próprio site, nas páginas provisórias e nas em Astro. Fora dele, distribuir a fonte sempre com a licença. Sem Geist disponível, usar a fonte do sistema, nunca outra família decorativa.

| Nível | Tamanho | Peso | Espaço entre letras |
| --- | --- | --- | --- |
| Destaque de página (pergunta de Contato) | 34 a 80 px | 600 | −0,045em |
| Título de página | 34 a 64 px | 600 | −0,045em |
| Seção | 24 a 32 px | 600 | −0,025em |
| Card | 19 a 20 px | 600 | −0,015 a −0,025em |
| Texto de abertura | 17 a 20 px | 400 | 0 |
| Corpo | 16 px, entrelinha 1,6 | 400 | 0 |
| Leitura longa (Sobre, artigos) | 17 px, entrelinha 1,75 | 400 | 0 |
| Etiqueta em Mono | 12 px | 400 | 0 |

Títulos curtos, alinhados à esquerda, em caixa normal. Sem caixa alta em frases, itálico decorativo, texto com contorno ou gradiente. Linhas de leitura com cerca de 75 a 85 caracteres, a medida da coluna de 648 px de Sobre. No código, a largura das colunas de texto é em `rem`, não em `ch`: `ch` é a largura do zero da fonte em uso, e o da Geist é mais largo. Em `ch`, a mesma coluna passaria de 648 para 792 px só por trocar a fonte.

## Forma e espaço

- Conteúdo com até 1120 px de largura e margens laterais de 16 a 40 px. Ritmo em múltiplos de 8 px.
- Cantos de 10 px em cards e botões, 6 px em etiquetas, cápsula completa em chip e `switch`.
- Borda de 1 px no lugar de sombra. Ao passar o mouse, a borda escurece.
- Ícones em linha, traço de peso único, ponta e junção arredondadas, sem preenchimento. Para marcas de terceiros, preferir um ícone neutro com o nome escrito.
- Texto e controles à esquerda do olhar, respiro generoso, uma ideia principal por tela.

## Direção de arte das cenas

**Linguagem:** ilustração vetorial em facetas, como papel dobrado. Planos de cor chapada ou em gradiente muito suave, arestas nítidas, cumes triangulares assimétricos com uma face iluminada e outra em sombra. Profundidade por camadas: cordilheira distante clara, maciço principal contrastado, encosta escura em primeiro plano.

**Luz:** vem do ângulo, não do astro. Sugerir sol ou lua só pelo reflexo na neve e na água. A luz quente ocupa uma parte pequena da cena.

**Composição**

- Formato base de 1440 × 480 (3:1), com a base em curva suave. Em largura total, a paisagem pode assentar reta sobre o rodapé.
- Um ou dois cumes dominantes, fora do centro, com céu livre acima deles.
- Mesma escala em todas as peças: a montanha nunca enche o quadro a ponto de parecer próxima demais.
- Pinheiros em grupos pequenos e desiguais, concentrados nos vales e raros no alto.
- Água em lago ou rio, com reflexos finos, em parte das cenas.

| Página | Cena | Claro | Escuro |
| --- | --- | --- | --- |
| Início | Lago congelado refletindo o primeiro cume | Amanhecer | Nascer da lua |
| Sobre | Vale aberto com rio sinuoso e maciço mais baixo, a mais calma | Manhã | Lua em ascensão |
| Experiência | Primeiro cume conquistado, sol a pino | Sol alto | Lua alta |
| Projetos | Passagem de altitude: dois picos e um colo de neve | Fim de tarde | Lua descendente |
| Contato | A outra margem do lago, de borda a borda no fim da página | Entardecer | Ocaso lunar |

Em Sobre, Experiência e Projetos, retomar discretamente a paisagem sem competir com texto, datas, filtros e links. Contato encerra o percurso sem sugerir que uma mensagem foi enviada. Em Sobre e nos artigos, preservar a coluna de leitura; os artigos não têm cena. A metáfora não cria etapas de navegação nem muda rotas, telas ou ordem das seções.

**Nunca incluir:** pontos ou marcos nas montanhas, trilha desenhada, bandeira, sol, lua, halo, estrelas, nuvens, pessoas, animais, construções, texto ou logotipo dentro da paisagem. Nada de textura fotográfica, contorno preto, brilho, 3D ou estilo aquarela.

**Técnica:** SVG com formas simples, sem script, filtro ou endereço externo; IDs com prefixo `alpine-<peça>-`, para não colidir com âncoras, controles e outras cenas; cerca de 18 a 25 KB por cena. No site, a cena é decorativa e fica fora da leitura de tela. Não há animação, JavaScript decorativo obrigatório, captura da rolagem nem sobreposição ao texto; a impressão omite a cena. Conferir o [roteiro de acessibilidade e movimento](../specs/005-site-publico.md#roteiro-de-acessibilidade-e-movimento).

### Instrução pronta para uma cena nova

> Ilustração vetorial panorâmica em facetas geométricas, estilo papel dobrado, cores chapadas e arestas nítidas. Cordilheira nevada calma, um ou dois cumes assimétricos fora do centro, com uma face iluminada e outra em sombra, cordilheira distante mais clara ao fundo e encosta azul-escura em primeiro plano. Poucos pinheiros em grupos pequenos no vale. Azuis frios dessaturados; pequena luz quente na neve de dia, ou luar azul-claro à noite. Céu liso, com muito espaço livre. Sem sol, lua, nuvens, estrelas, pessoas, trilha, bandeira, pontos, texto, brilho ou textura.

Usar só como ponto de partida. A peça final é vetor revisado, com as cores deste guia.

## Interface do site

Publicada nas páginas provisórias; as páginas em Astro a adotam por etapas. O estado de cada uma fica no [design system](design-system.md#páginas-e-cenas).

- **Cabeçalho:** menu à esquerda; chip `EN | PT-BR` e `switch` de tema à direita, ambos com 28 px de altura visual e 44 px de área de toque. Sem nome do site como link e sem botão Auto.
- **Tema:** segue o aparelho até a pessoa escolher. Claro e escuro têm o mesmo nível de acabamento.
- **Contato:** a pergunta é a maior voz da página, seguida dos canais em blocos clicáveis, com LinkedIn primeiro e preenchido. A paisagem fecha a página.
- **Linha do tempo:** os pontos ciano da experiência permanecem. Eles organizam datas e não fazem parte das montanhas.
- **Movimento:** só transições curtas de cor. Nada preso à rolagem; respeitar movimento reduzido.

## GitHub

| Peça | Medida | Orientação |
| --- | --- | --- |
| Capa do README de perfil | 1800 × 400 | Cena de Início: vale e lago, cumes à direita, lado esquerdo calmo |
| Imagem social de repositório | 1280 × 640 | Nome do repositório em Geist Mono, título em Geist Sans 600, uma linha de descrição; paisagem na metade de baixo |
| README de projeto | — | No máximo uma imagem de abertura; o resto é texto, código e diagrama |

- Publicar sempre o par claro e escuro com `<picture>` e `prefers-color-scheme`:

  ```html
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/cover-dark.svg">
    <img src="assets/cover-light.svg" width="100%" alt="Faceted snowy mountains above a frozen lake.">
  </picture>
  ```

- Texto alternativo curto, no idioma do README, que descreve só a paisagem.
- Repositórios diferentes usam a mesma cordilheira, com outro enquadramento ou outra hora do dia, e nunca outra paleta.
- Selos (badges) só quando informam algo, em poucos e neutros: fundo `#0a0a0a`, detalhe `#00b8db`. Sem paredes de logotipos, contadores animados ou cartões de estatística.
- Diagramas: fundo transparente, traço e texto neutros, ciano só no caminho principal.

## LinkedIn

| Peça | Medida | Orientação |
| --- | --- | --- |
| Capa do perfil | 1584 × 396 | Cena de Contato ao entardecer. A foto cobre o canto inferior esquerdo: deixar ali só terreno e manter os cumes do centro para a direita |
| Imagem de publicação | 1200 × 627 | Uma frase ou um resultado, fundo liso claro ou escuro, paisagem no terço inferior |
| Carrossel (PDF) | 1080 × 1350 | Capa com paisagem; páginas internas só com tipografia, etiquetas em Mono e um detalhe ciano |

- O LinkedIn não troca a imagem conforme o tema. Usar a versão de **dia** na capa e conferir nos dois temas do aplicativo.
- Sem frase de efeito, lista de tecnologias, e-mail ou chamada de contratação sobre a capa. O texto do perfil cumpre esse papel.
- Conferir no celular e no computador antes de publicar: o corte lateral muda.
- Foto do perfil: fundo liso e neutro, luz natural, sem filtro colorido. Não usar ilustração no lugar da foto.
- As medidas das plataformas mudam; confirmar a atual antes de exportar.

## Voz junto da imagem

Frases curtas, concretas e na primeira pessoa quando couber. Mostrar o problema, a decisão e o resultado. Sem superlativos, jargão de marketing ou emoji como marcador. Inglês é o idioma padrão e português, o segundo; cada um é escrito de forma natural, não traduzido palavra por palavra.

## Decisões tomadas

| Data | Decisão |
| --- | --- |
| dez. 2026 | Identidade Hybrid: neutros, um acento ciano, Geist Sans e Mono, claro e escuro |
| 28/12/2026 | Direção alpina para o site público |
| 01/01/2027 | Luz refletida na neve, sem sol, lua, halos, nuvens ou figuras |
| 01/01/2027 | Um ciclo de dia e de noite distribuído pelas páginas; lago em Início e Contato |
| 01/01/2027 | Chip de idioma e `switch` no lugar de link e menu |
| 01/01/2027 | Sem botão Auto; chip do tamanho do `switch`; ambos à direita; sem o nome como link no cabeçalho |
| 01/01/2027 | Cena própria em Sobre e câmera mais afastada em Projetos |
| 01/01/2027 | **Sem pontos ou marcos nas montanhas**, em nenhuma peça |
| 01/01/2027 | Contato no layout Horizonte, com LinkedIn em destaque |

## Pendências conhecidas

- **Tons neutros:** texto de apoio, card e borda têm valores um pouco diferentes entre as páginas provisórias e as em Astro. Os da tabela são os publicados e devem prevalecer na unificação.
- **Botão primário em código:** o componente `Button` das páginas em Astro ainda usa ciano com texto branco (2,4:1). Trocar pela cor do texto, como no site publicado, antes do primeiro uso.
- **Capas de GitHub e LinkedIn:** os enquadramentos foram aprovados antes da retirada dos pontos. Refazer sem eles, com prévia, antes de aplicar.
- **Perfil do GitHub:** ainda usa a arte antiga, com trilha e bandeira.
- **Monograma AP:** existe na imagem social (branco ou azul-marinho, ciano `#44cfe6` e um ponto laranja `#f19452`), mas não no site. Falta decidir se integra a marca; até lá, usar só na imagem social.

## Como verificar

Antes de aprovar uma peça:

1. Lado a lado com o site, parece da mesma família?
2. Funciona nos dois temas e em 320 px ou no corte do celular?
3. Há um só acento ciano, e nenhum texto depende dele?
4. Texto com contraste de ao menos 4,5:1; título grande e controle, 3:1?
5. A paisagem está sem pontos, trilha, bandeira, astros e pessoas?
6. A montanha está na mesma escala das outras cenas?
7. O texto é verdadeiro, autorizado e legível sem a imagem?

## Referências

- [Design system](design-system.md): componentes, estados e acessibilidade
- [Spec 005](../specs/005-site-publico.md#identidade-visual-e-controles): requisitos e decisões aprovadas
- [Cenas em SVG](../showcase/scenes/) e [estilos da vitrine](../showcase/style.css): fonte dos desenhos e das cores atuais, com [cópia no Astro](design-system.md#páginas-e-cenas) igual por teste
- [Tokens do site](../apps/web/src/styles/global.css): fonte dos valores em código
- [Internacionalização](internacionalizacao.md): idiomas e revisão de textos
