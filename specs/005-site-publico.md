# 005 — Site público

**Aprovação pendente.** Etapa P4: Home, Sobre, Experiência, Projetos, Blog, Contato, mídia no R2, SEO e navegação por ID entre idiomas. Base: `main` em `1a538b9`. Esta spec não autoriza implementação, merge, deploy, DNS, bucket nem credencial.

**Bibliotecas lidas nas tags:** [Scriptum v0.7.0](https://github.com/alfredo-petri/scriptum/tree/v0.7.0/docs) e [Morpheus v0.9.0](https://github.com/alfredo-petri/morpheus/tree/v0.9.0/docs). Onde um guia interno discorda da tag, vale a tag ([divergências](#divergências-encontradas)).

**Ao aprovar, o proprietário aceita também** as [emendas à spec 004](#emendas-propostas-à-spec-004). A principal é um canal local, só de leitura, entre a web e a API; as outras incluem um quinto login no banco. As escolhas que são dele estão em [Decisões para Alfredo](#decisões-para-alfredo).

## 1. Contexto, objetivos e limites

### Contexto DDD

| Contexto | Responsabilidade na P4 | Dono do dado |
| --- | --- | --- |
| **Apresentação** | Perfil, experiência e projetos; composição da Home; navegação por idioma | Portfolio, em arquivos versionados |
| **Editorial** | Artigos por idioma, revisão, publicação, categorias e tags | Scriptum, no schema `scriptum` |
| **Mídia** | Arquivo público por chave | Portfolio (`MediaStorage`), em bucket R2 próprio |
| **Contato** | Tela do envio que a P2 e a P3 já implementam | Portfolio, sem mudança de contrato |
| **Aparência** | Tokens e composição atuais; Morpheus entra na P5 (D5) | Portfolio |

### Objetivos

1. Permitir que engenheiros e gestores avaliem trajetória, projetos e decisões técnicas, em inglês e português.
2. Fazer uma publicação aparecer, mudar e sair do ar sem novo build.
3. Manter no ar o site atual da Vercel em cada merge, antes e depois do corte da P3.
4. Nunca mostrar rascunho, conteúdo de outro idioma como se fosse tradução, nem fato não fornecido por Alfredo.

### Exclusões

Telas administrativas, editor, agendamento e prévia (P5); MCP e OAuth (P6); comentários, contribuidores e créditos públicos; corte de produção (P3w); mudança nas bibliotecas; provedor externo de notificação; detecção automática de idioma; blocos de diagrama e de demonstração interativa; página de detalhe de projeto; e troca do endereço de artigo já publicado.

### Vocabulário

| Termo | Significado |
| --- | --- |
| Página sob demanda | HTML gerado pelo processo Node da web a cada requisição, só no contêiner |
| Equivalente | A mesma página, artigo ou item, localizado pelo ID no outro idioma |
| Canal de conteúdo | Socket Unix da API que só responde leituras de publicações |
| Canal aberto | Canal que o operador liberou para este banco |

### Invariantes

- **I1.** A web só recebe publicações. Rascunho, revisão, aprovação pendente e publicação retirada nunca chegam ao processo web.
- **I2.** Uma página existe em um idioma somente se o conteúdo dela existir nesse idioma. Não há substituição pelo outro.
- **I3.** O equivalente é achado pelo ID, nunca por troca de texto na URL.
- **I4.** Nenhum dado da requisição além de caminho, `page`, `q`, `category` e `tag` entra na renderização. Cookie, sessão, `Host` e IP não entram.
- **I5.** O build padrão, sem `WEB_ADAPTER`, não depende de banco, API, R2 nem segredo, e continua publicável na Vercel.
- **I6.** Falha de conteúdo dinâmico nunca derruba página estática, envio de contato nem prontidão da web.
- **I7.** O slug de uma publicação não muda na P4.
- **I8.** Nome, e-mail e mensagem do contato nunca aparecem em URL, armazenamento do navegador, log, telemetria ou cache.
- **I9.** Um banco restaurado pelo roteiro não publica artigo antes da conferência do operador. Cópia física do volume fica fora dessa garantia ([limite](#conferência-depois-de-restaurar)).

## 2. Requisitos

A coluna **Teste** traz a natureza da verificação, definida na [matriz](#8-matriz-de-testes).

### Gerais

| ID | Requisito | Teste |
| --- | --- | --- |
| RG1 | O registro de rotas passa a ter `home`, `about`, `experience`, `projects`, `blog` e `contact`, com os caminhos da [seção 5](#rotas-e-urls). Artigo é uma rota com ID de publicação e slug por idioma. | Node |
| RG2 | A navegação lista só páginas publicadas no idioma atual, marca a atual com `aria-current` e funciona sem JavaScript. | navegador |
| RG3 | O alternador de idioma é sempre um link, na mesma posição. Com equivalente, leva a ele. Sem equivalente, leva à lista do blog (artigo) ou à Home do outro idioma, e o texto diz o destino e que a página não está traduzida. | banco, navegador |
| RG4 | Perfil, experiência, projetos e canais ficam em `apps/web/content/`, fora de `src/`, validados com Zod no build. Arquivo inválido, ID ou slug repetido, URL fora de `https:`/`mailto:` ou chave desconhecida falham o build com o caminho do campo. | Node |
| RG5 | Conteúdo ausente não é erro. A página não é gerada, não aparece em navegação, sitemap ou `hreflang`, e responde `404`. O build lista o que falta. Nenhum texto provisório é publicado. | Node |
| RG6 | Toda string de interface nova entra nos dois catálogos tipados. | Node |
| RG7 | As páginas atuais continuam iguais até haver conteúdo: sem ele, a Home mantém o título de hoje. | Node |
| RG8 | A CI não depende do conteúdo de Alfredo. Uma segunda imagem da web, com conteúdo fictício e o mesmo código, serve aos testes e às medições, e não pode ser publicada ([imagens](#imagem-real-e-imagem-de-teste)). | Node, Docker |

### Home

| ID | Requisito | Teste |
| --- | --- | --- |
| RH1 | Mostrar, nesta ordem e só quando houver conteúdo: apresentação (`headline` e `introduction`), especialidades, até 3 projetos em destaque, 3 experiências mais recentes, 3 últimos artigos e contato. A Home não exige `biography`. | Node, navegador |
| RH2 | No contêiner, a Home é servida sob demanda para incluir os últimos artigos. Sem artigo no idioma, ou com o canal de conteúdo fora do ar, a seção some e a página responde `200`. | Node, navegador |
| RH3 | Na Vercel, a Home é estática e não tem a seção de artigos. | Node |

### Sobre e Experiência

| ID | Requisito | Teste |
| --- | --- | --- |
| RS1 | Sobre exige `biography` e mostra foto opcional, especialidades, credenciais e links profissionais fornecidos. Texto em `prose`, coluna de leitura de até 72 caracteres. | DOM, navegador |
| RE1 | Experiência lista os itens do mais recente ao mais antigo. Ordem: fim, com atual antes de qualquer data; depois início; desempate pelo ID crescente. Só ano vale como janeiro para comparar com ano e mês. Mostra organização, cargo, período, resumo, resultados e tecnologias. Âncora igual ao ID nos dois idiomas. | DOM, navegador |
| RE2 | O período usa `AAAA` ou `AAAA-MM`; sem fim (`null`), mostra "atual". O fim não pode ser anterior ao início, comparado na precisão comum aos dois, e nenhum pode estar depois do mês do build. `<time datetime>` leva o valor exato do arquivo; "atual" não usa `<time>`. | Node, DOM, navegador |

### Projetos

| ID | Requisito | Teste |
| --- | --- | --- |
| RP1 | Grade de 1, 2 ou 3 colunas com o modelo do [guia](../aicontext/modulos/portfolio.md), mais `id`. Links ausentes não deixam espaço nem botão vazio. | DOM, navegador |
| RP2 | Filtro por tecnologia com `?tech=`, aplicado no navegador. Sem JavaScript, todos aparecem e o filtro fica oculto. A contagem é anunciada em região `aria-live="polite"`; o endereço muda sem recarregar e pode ser compartilhado. | DOM, navegador |
| RP3 | Filtro sem resultado mostra o motivo e um botão para limpar. Tecnologia desconhecida em `?tech=` equivale a sem resultado. | DOM, navegador |
| RP4 | Item sem texto no idioma não entra na grade. Se a página existir neste idioma, uma linha informa quantos existem só no outro e leva à lista de lá. Sem nenhum item no idioma, vale a [tabela de estados](#estados). | DOM, navegador |

### Blog

| ID | Requisito | Teste |
| --- | --- | --- |
| RB1 | A lista mostra só publicações do idioma, da mais nova à mais antiga pela primeira publicação, 10 por página, com título, resumo e data. | Node, banco, navegador |
| RB2 | Busca `?q=` no título e no resumo das publicações do idioma, sem diferenciar acento ou caixa, com até 100 caracteres; o excedente é ignorado. Funciona sem JavaScript, por formulário `GET`. | Node, banco, navegador |
| RB3 | Filtros `?category=` e `?tag=` por slug, combináveis entre si e com a busca. A categoria filtra só por ela mesma, sem as filhas. Termo que nenhuma publicação do idioma usa mostra "sem resultado", sem consulta à API. | Node, navegador |
| RB4 | `page` fora de 1–100, não numérica ou além do fim responde `404`. | Node, navegador |
| RB5 | O artigo mostra título, resumo, datas de publicação e de atualização, tempo de leitura (200 palavras por minuto, mínimo 1), categorias, tags e sumário quando houver 3 títulos ou mais. | Node, navegador |
| RB6 | Blocos aceitos: parágrafo, títulos 2 a 4, listas, citação, linha, quebra, código e tabela; imagem entra na P4m (RM4). Marcas negrito, itálico, código e link. Nenhum conteúdo executa script. | Node, navegador |
| RB7 | Código tem idioma, rolagem própria alcançável por teclado e realce com contraste de 4,5:1 nos dois temas. Tabela larga rola dentro da própria região nomeada. | Node, navegador |
| RB8 | Publicar, atualizar ou retirar aparece em até **10 s** para uma requisição nova e em até **70 s** para quem já tinha a página em cache, sem build, deploy ou reinício. | Node, banco, navegador |
| RB9 | Artigo não publicado no idioma pedido responde `404`; se existe no outro, a página diz que não há tradução, com o título original marcado com `lang` e o link, senão é o `404` comum. O caminho está em RB9b. | Node, banco, navegador |
| RB9b | Listas por idioma ficam no cache (`lista:<idioma>`, 10 s); toda busca por slug, achada ou não, fica em `artigo:<idioma>:<slug>` por 10 s, então slug desconhecido repetido não consulta a API. | Node, banco, navegador |

| Lista pedida | Outro idioma | O que se consulta | Resposta | Cache |
| --- | --- | --- | --- | --- |
| Completa, sem o slug | Lista completa com o slug | Nada além das listas | `404` com RB9 | Negativa 10 s |
| Completa, sem o slug | Lista completa sem o slug | Nada além das listas | `404` comum | Negativa 10 s |
| Completa, sem o slug | Incompleta, indisponível ou fechada | Busca direta no outro idioma (até 2 simultâneas) | Achou: `404` com RB9; não achou: `404` comum; falhou: `404` comum sem link, e pausa de 2 s antes de repetir | Achado e não achado: negativa 10 s |
| Incompleta, indisponível ou fechada | Qualquer | Busca direta no idioma pedido (até 2 simultâneas) | Achou: `200`; não achou: segue as linhas acima com o outro idioma, e a resposta é `404`; falhou: `503` | Achado 10 s; negativa 10 s |
| Completa com o slug, que sumiu da API | Qualquer | Busca direta | `200`, ou `404` comum se retirado | Negativa 10 s |

| RB10 | Um documento que o renderer não reconhece responde `500` só naquele artigo e gera um evento sem slug nem conteúdo. | Node, navegador |
| RB11 | Há no máximo 300 publicações por idioma; o comando recusa a seguinte. Lista lenta, fora do ar ou incompleta não derruba os artigos: **só uma lista completa autoriza `404` sem consultar a API**; nos outros casos, o artigo é buscado pelo slug. | Node, banco |

### Contato

| ID | Requisito | Teste |
| --- | --- | --- |
| RC1 | A página mostra os canais diretos fornecidos e, quando o formulário puder aparecer (RC2), nome, e-mail e mensagem. Sem canal e sem formulário, a página não existe. | navegador |
| RC2 | O formulário aparece em um idioma quando `CONTACT_FORM_ENABLED=true` e o aviso de privacidade existe nesse idioma. Ligado sem o aviso, a web inicia, mostra só os canais e registra `contact.form-without-notice`. A chave não exige rebuild; o aviso, sim. A Vercel nunca mostra o formulário. | Node, navegador |
| RC3 | Validação com o schema da P2, em módulo que não leve código de servidor ao navegador, com React Hook Form. O servidor sempre valida de novo. | Node, DOM, banco, navegador |
| RC4 | Cada intenção de envio tem uma `Idempotency-Key` UUID v4, mantida em memória e reutilizada em toda nova tentativa, inclusive com o texto corrigido. Só o sucesso ou a escolha explícita "enviar como nova mensagem" cria outra. | DOM, banco, navegador |
| RC5 | Os estados seguem a [tabela de respostas](#respostas-do-envio). O texto digitado é preservado em todos, menos no sucesso. | DOM, banco, navegador |
| RC6 | Antes da hidratação, o botão fica desabilitado e o formulário usa `method="post"`. Sem JavaScript, `<noscript>` mostra os canais diretos. Assim, nenhum dado pessoal vai para a URL. | navegador |
| RC7 | O sucesso diz "mensagem recebida", nunca "entregue" ou "lida", e recebe o foco. | DOM, banco, navegador |
| RC8 | O aviso fica ao lado do botão e informa o que é guardado, para quê, por quanto tempo e como pedir a eliminação. São quatro campos obrigatórios de `Site.privacyNotice`, por idioma. | navegador |

### Mídia

| ID | Requisito | Teste |
| --- | --- | --- |
| RM1 | `MediaStorage` mantém `getPublicUrl(key)` e `upload(file)`. O bucket é público, próprio e distinto do bucket de backup. A credencial de escrita existe só no job `content`, nunca na web, na API ou nos jobs de backup. | banco, Docker, navegador |
| RM2 | O envio aceita PNG, JPEG e WebP pelos bytes, até 5 MiB e 8.192 px por lado, e recusa arquivo com EXIF ou XMP, que pode trazer localização. | banco, Docker, navegador |
| RM3 | A chave é `blog/<uuid>-<largura>x<altura>.<ext>`, gravada com `If-None-Match: *` e `Cache-Control: public, max-age=86400`. | banco, Docker, navegador |
| RM4 | A imagem tem largura e altura reservadas, `alt` ou `decorative`, legenda opcional, `loading="lazy"` fora da primeira imagem e `referrerpolicy="no-referrer"`. | banco, Docker, navegador |
| RM5 | Com o arquivo indisponível, ficam texto alternativo, legenda e o espaço reservado. Sem `R2_PUBLIC_URL`, a figura mostra só texto alternativo e legenda. | banco, Docker, navegador |
| RM6 | `content-media remove` apaga a imagem que nenhuma publicação usa. `content-post publish` confere no próprio bucket, sem passar pelo cache, cada imagem da revisão, inclusive a social, e recusa a que falta, mesmo que o Scriptum ainda a tenha registrada. `content-channel open` lista as que faltam no que ficará público. Cópias em cache duram até 24 h. | banco, Docker, navegador |

### SEO

| ID | Requisito | Teste |
| --- | --- | --- |
| RX1 | Cada página tem título e descrição próprios, canonical absoluto a partir da origem do build, `hreflang` só entre equivalentes publicados, Open Graph (imagem de compartilhamento com texto alternativo quando houver) e Twitter Card. | Node, Docker |
| RX2 | `x-default` aponta para a versão em inglês; sem ela, é omitido. | Node |
| RX3 | O sitemap tem as páginas estáticas e, no contêiner, `sitemap-posts.xml` com a lista do blog, quando houver artigo, e as publicações indexáveis com `lastmod`. O índice só cita esse arquivo com `blogInNavigation` ligado em algum idioma. O build grava a lista de páginas em `dist/server`, e o wrapper lê esse arquivo; `content/` não entra na imagem. Os alternates saem do registro de rotas, porque o plugin do Astro só pareia caminhos iguais. | Node, banco, Docker, navegador |
| RX4 | Feed RSS 2.0 por idioma com as 50 publicações mais recentes: título, resumo, link, data e identificador estável. | Node, banco, Docker, navegador |
| RX5 | JSON-LD: `WebSite` na Home, `Person` em Sobre só com campos fornecidos, `BlogPosting` no artigo. O JSON é escapado para não fechar a tag `<script>`. | Node, navegador |
| RX6 | Busca, filtros e lista vazia têm `noindex` e canonical da lista. Artigo com `seo.noindex` fica fora de sitemap e feed. | Node, Docker, navegador |

### Renderização, segurança e privacidade

| ID | Requisito | Teste |
| --- | --- | --- |
| RN1 | As rotas sob demanda só existem com `WEB_ADAPTER=node`. O build padrão continua sem adapter e sem elas. | Node |
| RN2 | Versão, SHA, origem e indexação são fixados no build também para páginas sob demanda. Hoje [`build-info.ts`](../apps/web/src/site/build-info.ts) lê o ambiente na execução e, sem isso, marcaria essas páginas como `noindex` e versão `local`. | Docker |
| RN3 | O wrapper retira `Cookie`, `Authorization` e cabeçalhos de encaminhamento antes de chamar o Astro e aceita só `GET` e `HEAD` em página; o resto responde `405`. | Docker |
| RN4 | Toda resposta HTML do contêiner leva a CSP e os cabeçalhos da [seção 5](#cabeçalhos-e-csp). | navegador |
| RN5 | O RUM funciona nas páginas sob demanda e no build sem `index.html`. Hoje a injeção só altera arquivos HTML e desiste quando não acha `client/index.html`. | Node, navegador |
| RN6 | O RUM usa rotas fechadas, sem slug, busca ou filtro. O gateway aceita as novas rotas antes de o navegador enviá-las. | Node, navegador |
| RN7 | O HTML não varia entre os quatro modos de execução para os mesmos dados. Não há cookie em página pública. | Docker |
| RN8 | Nenhum log ou métrica recebe slug, título, busca ou URL. | navegador |
| RN9 | A web guarda respostas do canal em até 8 MiB, medidos no JSON recebido, descartando a menos usada. O prazo de 10 s conta do início da busca. Depois de uma falha ou de 5 s sem resposta, a mesma busca espera 2 s antes de repetir. | Node |

### Dados e operação

| ID | Requisito | Teste |
| --- | --- | --- |
| RD1 | O Scriptum usa o schema PostgreSQL `scriptum`, aplicado só por `db:migrate`, sob a trava existente, antes dos privilégios. Repetir ou executar em paralelo não muda o resultado. Só a prontidão da API confere esse schema; a do worker não muda. | banco |
| RD2 | Os papéis recebem só os privilégios da [seção 4](#privilégios), por tabela, coluna e verbo. A matriz de papéis falha com qualquer diferença, para mais ou para menos. | banco |
| RD3 | Dump, baseline, detecção de banco vazio e restauração cobrem `scriptum`. Backups antigos continuam restauráveis, e a imagem nova faz o backup pré-migration de um banco que ainda não tem o schema. | banco, Docker |
| RD4 | As regras de eliminação, sanitização, concessões e bootstrap da P3 continuam iguais. A leitura pública não depende de concessão. | banco, Docker |
| RD5 | A API responde ao canal com pool, prazos e limites próprios. Esgotá-lo não afeta contato, autenticação nem prontidão. Conexões que caem durante o `BEGIN` são devolvidas, e o pool mantém a capacidade depois de qualquer número de quedas. | Node, banco |
| RD6 | A web alcança qualquer slot pronto da API e continua servindo durante promoção, drenagem e rollback. Socket ausente, conexão recusada ou cortada, `503` e 1 s sem resposta levam ao outro slot, uma vez. A web nova funciona com a API anterior, sem artigos. | Node, Docker |
| RD7 | O operador cria rascunho, publica, retira, envia imagem e controla o canal pelos [comandos](#comandos-do-operador), com login próprio, concessão `owner` ativa e auditoria só com IDs (D4). | Node, banco |
| RD8 | A política nega por padrão. O leitor público só tem `publication.read`, em `en` e `pt-BR`. | Node, banco, Docker, navegador |
| RD9 | O canal nasce fechado e só abre por confirmação do operador, ligada ao cluster e ao banco em uso. A restauração pelo roteiro o fecha de novo, até o operador refazer as retiradas e aceitar, uma a uma, as versões antigas; o que não pode ser recuperado é declarado e auditado. | banco, Docker |
| RD10 | No encerramento, a API fecha as duas instâncias HTTP, interrompe buscas de conteúdo e fecha os dois pools em paralelo, dentro do teto atual de 4 s. | banco |
| RD11 | `revoke-grant` confirma a revogação e a auditoria em uma transação e, numa segunda, avança a versão da política do Scriptum; só então sai com sucesso. Como a primeira não depende da política, a revogação não espera comando editorial em andamento. Escrita já autorizada que segura a versão com `FOR SHARE` termina antes do avanço; qualquer escrita decidida depois da revogação é negada, e uma repetição completa o avanço que falhou. | Node, banco |

### Estados

Conteúdo estático inválido falha o build (RG4). Páginas sob demanda respondem em até 2 s, então não há tela de carregando; só o envio do contato mostra "Enviando…".

| Situação | Status | Menu | Sitemap e `hreflang` | Alternador |
| --- | --- | --- | --- | --- |
| Página estática sem conteúdo no idioma, inclusive Projetos só no outro | `404` | Fora | Fora | Home do outro idioma |
| Projetos com itens nos dois idiomas, ainda que diferentes | `200` | Dentro | Dentro, como par | Projetos do outro |
| Blog sem artigo no idioma: "Ainda não há artigos", com link para o outro se houver artigo lá | `200`, `noindex` | `blogInNavigation` do idioma | Fora | Lista do outro idioma |
| Canal fechado ou fora do ar | `503` na lista, no artigo, no feed e em `sitemap-posts.xml`; Home sem a seção | Sem mudança | Páginas estáticas continuam | Lista do outro idioma |
| Artigo só no outro idioma, ou inexistente | `404` (RB9, RB9b) | — | Fora | RG3 |
| Artigo com bloco desconhecido | `500` (RB10) | — | — | RG3 |

Toda página de erro é HTML com título próprio e saída para a Home. Artigo ausente usa a página localizada de RB9; os demais `404`, a página bilíngue atual. O `503` leva `Retry-After: 30`.

## 3. Decisão de renderização

**Escolha:** saída estática por padrão, com poucas rotas sob demanda habilitadas só no build Node. A web não acessa banco: lê publicações da API por um socket local.

| Rota | Vercel (antes do corte) | Contêiner (depois do corte) |
| --- | --- | --- |
| Sobre, Experiência, Projetos, 404 | Estática | Estática, mesmo HTML |
| Home | Estática, sem artigos | Sob demanda, com últimos artigos |
| Contato | Estática, só canais diretos | Sob demanda, com formulário se `CONTACT_FORM_ENABLED=true` |
| Blog, artigo, feed, sitemap de artigos | Não existem (`404`) e não têm link | Sob demanda |
| Imagens de artigos | Não se aplica | R2 público |

O Astro 7.5.2 instalado oferece os dois recursos usados: `injectRoute`, para criar rotas só no modo Node, e o hook `astro:route:setup`, para mudar `prerender` de Home e Contato. Sem adapter, uma rota sob demanda falharia o build; por isso ela nem é registrada na Vercel.

### Como uma publicação aparece

1. A web pede a lista de publicações do idioma e a guarda por até 10 s, contados do início da busca. Requisições simultâneas compartilham a mesma busca. Com 5 s de idade, uma visita já dispara a renovação, sem esperar por ela.
2. Com a lista completa em mãos, slug fora dela responde `404` sem tocar na API. Slugs aleatórios não geram consulta.
3. Slug na lista busca o artigo, com o mesmo cache. **Sem a lista, ou com ela incompleta**, a web busca o artigo direto pelo slug, com no máximo 2 buscas assim por vez; as demais respondem `503`.
4. Página, busca e paginação são funções puras sobre a lista. Feed e sitemap partem dela.
5. Filtro: o slug é procurado na lista de termos usados. Se existir, a web pede os artigos daquele termo e cruza os IDs com a lista. Categoria e tag juntas são a interseção de duas respostas. As chaves de cache são `lista:<idioma>`, `termos:<idioma>`, `termo:<idioma>:<id>` e `artigo:<idioma>:<slug>`. A quantidade de chaves é limitada pelos termos e artigos que existem, não pelo que o visitante digita.

Vencido o prazo, não se usa dado antigo: com a API fora, blog e artigo respondem `503`. Sem cache compartilhado, a expiração curta atende à regra de [invalidação](../aicontext/arquitetura.md#concorrência-e-publicação), sem fila nem evento.

### O que muda com o corte

Cada merge publica na Vercel na hora, então texto pessoal só entra depois de aprovado por Alfredo. O código sob demanda pode ser integrado antes do corte, porque não aparece nesse build. O alias congelado da contingência da P3 não tem blog: `blogInNavigation` só é ligado depois da aposentadoria dela (spec 004, seção 9) e da abertura do canal (P4p).

### Imagem real e imagem de teste

O conteúdo de `content/` é compilado, e a imagem de release só terá o que Alfredo fornecer. Por isso a CI constrói a web duas vezes, do mesmo commit:

| | Imagem real | Imagem de teste |
| --- | --- | --- |
| Conteúdo estático | `content/` | `apps/web/test/content/`: fixo, inventado, nos dois idiomas, com 12 projetos |
| O que prova | Rotas, sockets, cabeçalhos, encerramento, blog e Home com artigos semeados no banco; JS das páginas que existirem (RF2); tempos e memória (RF3) | Páginas com conteúdo, formulário, acessibilidade, Lighthouse (RF1) e JS de todas as páginas (RF2) |
| Vai para release | Sim | Nunca |

Para cada página comum às duas imagens, o conjunto completo de scripts carregados, com o nome inteiro (hash incluído) e os bytes, é idêntico nas duas: script a mais, a menos ou diferente reprova. Nenhum script varia legitimamente com o conteúdo: as ilhas recebem os dados no HTML, e o script de tema e o de RUM são fixos.

**Barreiras da imagem de teste:** (1) nome `portfolio-web-test-content`, alvo próprio no Dockerfile e rótulo `io.portfolio.content=test`; (2) `<meta name="content-source" content="test">` em toda página; (3) o processo web recusa iniciar com `PORTFOLIO_RUNTIME_ENV=production`; (4) descritor, manifesto e validação OCI recusam o rótulo; (5) o build da Vercel falha se o conteúdo de teste for pedido.

## 4. Dados

### Origem de cada dado

| Dado | Origem | Observação |
| --- | --- | --- |
| Artigos, revisões, slugs, SEO, categorias, tags | Scriptum | `getPublished`, `listPublished`, `listTerms` com `scope: "public"` |
| Tipo do artigo | `metadata.type` do Scriptum | O Scriptum não tem tipo. O host valida `{ type: PostType }` ao gravar e ao ler |
| Perfil, experiência, projetos, canais | `apps/web/content/*.json` | Sem tabela na P4. A P5 decide se vão para o banco, junto da tela que os edita |
| Dimensão da imagem | Chave do objeto | O Scriptum guarda a dimensão, mas não a devolve na leitura pública |

A única tabela própria nova é `app.content_release`, que guarda para qual banco o canal foi aberto. Comunidade e agentes ficam desligados: `community: { enabled: false }`, sem `agents`. Assim, o Scriptum não guarda dado de visitante.

### Migrações

1. Migration Drizzle manual `0005`: só `CREATE SCHEMA scriptum`.
2. `db:migrate` chama o `migrate` da biblioteca com um pool cujo `search_path` é `scriptum`, depois do Drizzle e antes de filas e privilégios. As tabelas do Scriptum não têm schema no nome, por isso toda conexão dele precisa fixar o `search_path`.
3. A prontidão da API confere também os arquivos esperados em `scriptum.scriptum_migrations`, por uma verificação à parte. `isDatabaseReady`, comum à API e ao worker, não muda: o worker não tem acesso ao schema e responderia `503`.
4. A migration Drizzle `0006`, da P4g, cria `app.content_release`.

O Scriptum vira dependência de `packages/db`, por causa do `db:migrate`. Por isso ele também fica instalado na imagem do worker, que não o carrega: a importação ocorre só ao migrar ou revogar.

### Privilégios

Conferidos nos comandos da tag v0.7.0. A lista é fechada: coluna ou verbo fora dela é negado. Todos os papéis abaixo têm `USAGE` nos schemas citados; os nomes omitem o prefixo `scriptum_`.

| Papel | Privilégios |
| --- | --- |
| `portfolio_migration` | Dono de `scriptum` e de `app.content_release` |
| `portfolio_api` | `SELECT` em `publications`, `revisions`, `revision_terms`, `revision_media`, `terms`, `term_localizations`, `policy_versions` e `migrations`; `INSERT (organization_id, version)` e `UPDATE (version)` em `policy_versions`; `SELECT (organization_id, state, system_identifier, database_oid)` em `app.content_release` |
| `portfolio_backup` | `SELECT` em todas as tabelas e sequências de `scriptum` e em `app.content_release` |
| `portfolio_worker`, `portfolio_erasure_trigger` | Nenhum |

**`portfolio_editor`** (novo, P4n). "Todas" são todas as colunas. O Drizzle 0.45.4 cita todas no `INSERT`, inclusive as de identidade, com `default` no lugar do valor (`insert into "scriptum_events" ("organization_id", "sequence", …, "id") values ($1, default, …)`); o PostgreSQL exige `INSERT` em cada coluna citada, mesmo com `DEFAULT`.

| Tabela | `SELECT` | `INSERT` | `UPDATE` | `DELETE` |
| --- | --- | --- | --- | --- |
| `policy_versions` | Todas | Todas | `version` | — |
| `posts` | `organization_id`, `id` | Todas | `created_at` | — |
| `revisions` | Todas | Todas | `state` | — |
| `variants` | Todas | Todas | `current_revision_id` | — |
| `publications` | Todas | Todas | `revision_id`, `slug`, `published_at` | Sim |
| `revision_terms`, `revision_media` | Todas | Todas | — | — |
| `media`, `terms` | Todas | Todas | — | — |
| `term_localizations` | Todas | Todas | `name`, `slug`, `description`, `updated_at` | — |
| `event_positions` | Todas | Todas | `last_position` | — |
| `events` | `organization_id`, `id`, `position` | Todas, inclusive `sequence` e `id` | — | — |
| `transitions`, `publication_history` | — | Todas, inclusive `id` | — | — |
| `proposals` | Todas | — | `state` | — |
| `revision_credits` | `organization_id`, `revision_id`, `contributor_id`, `role`, `ordinal` | — | — | — |
| `contributors` | `organization_id`, `id`, `state`, `avatar_media_key` | — | — | — |
| `app.access_grant` | As mesmas da API | — | `created_at` | — |
| `app.audit_entry` | — | As mesmas da API | — | — |
| `app.content_release` | Todas | Todas | Todas, menos `organization_id` | — |

- **Travas de linha:** `SELECT … FOR SHARE` e `FOR UPDATE` exigem `UPDATE` em ao menos uma coluna. Por isso `created_at`, que ninguém altera, aparece em `posts` e em `access_grant`; `revoked_at` fica fora do alcance.
- **`policy_versions`:** `lockPolicyVersion` faz `INSERT … ON CONFLICT DO NOTHING` e `SELECT … FOR SHARE` até na leitura pública. Alterar o contador só força nova consulta à política, que fica no código do host.
- **`events` e `RETURNING`:** `insertEvent` devolve `id` e `position`, então essas duas colunas são as únicas com `SELECT` em `events`. Não há `UPDATE` nem `DELETE` em `events`, `transitions` e `publication_history`.
- **Tabelas de recursos desligados:** salvar rascunho marca propostas pendentes por `getAgentProposal`, que faz `SELECT *` em `proposals`; publicar lê os créditos da revisão; conferir o uso de imagem lê os contribuidores. Vale mesmo com agentes e comunidade desligados.
- **Outros `SELECT *`:** revisões, publicações, mídia, termos e suas localizações são lidos inteiros e já têm `SELECT` em todas as colunas. O único `RETURNING` é o `id` e `position` de `events`.

**Quem consegue ler rascunhos no banco:** os logins da API, do backup, da migração e o editorial. Para o visitante, a barreira é a biblioteca, a política, o canal e os testes. RLS foi rejeitada: com `--enable-row-security`, o `pg_dump` funcionaria sem `BYPASSRLS`, mas uma política incompleta omitiria linhas do dump, e as contagens, lidas pelo mesmo login, concordariam com ele.

### Efeito nas garantias da P3

| Garantia | Efeito |
| --- | --- |
| Backup | O dump já cobre o banco inteiro, mas falharia sem privilégio no schema novo. Privilégio, contagens, detecção de banco vazio e checagem do alvo entram na fatia que cria o schema. `readTableCounts` conta toda tabela de `app`, então a fatia que cria `app.content_release` já inclui o `SELECT` do backup em `grants.sql` e em `backup-access.sql`. Sem o schema, a imagem nova grava hash nulo para as migrations do Scriptum |
| Baseline | Versão 2: contagens de `scriptum` e hash das migrations dele. A versão 1 continua aceita e compara só `app`, `auth` e `pgboss`, inclusive se o dump já tiver `scriptum` |
| Eliminações e sanitização | Não mudam. Nenhuma transação do Scriptum toma a trava `7303004`, e a leitura pública não depende de concessão |

### Conferência depois de restaurar

**O problema:** backup às 3h, artigo retirado às 10h, restauração às 15h. No banco restaurado, o artigo volta a constar como publicado. Com uma correção posterior ao backup, volta o texto antigo.

**Trava:** `app.content_release` tem chave primária na organização, então existe no máximo uma linha; estado (`open`, `closed` ou `restored`), versão, incrementada a cada mudança, identificador do cluster, OID do banco, instante do backup, ator e data. `open` cria a linha se faltar e recusa se ela mudar ou sumir antes do commit; `close` grava `closed`, criando a linha fechada se faltar. O canal só responde com estado `open` e os dois identificadores iguais aos do banco em uso. São duas barreiras:

1. O `merge` do [roteiro da P3x](https://github.com/alfredo-petri/portfolio/pull/36) grava `restored` e o instante do backup, exista ou não a linha, na mesma transação que revoga as concessões, e o `verify` confere. Assim, um canal aberto só depois do backup também passa pela conferência. Vale também para `pg_restore` no mesmo banco esvaziado, que preserva os identificadores.
2. Em outro cluster, a comparação falha mesmo sem o roteiro.

**Limite:** copiar os arquivos do volume preserva estado e identificadores, e a cópia abre como o original. O roteiro não usa cópia física; quem a fizer precisa executar `content-channel close --restored` antes de servir tráfego, o que exige a mesma conferência.

Sem linha, `closed`, `restored` ou identificador diferente, o canal responde `409`; `open` cria a linha na primeira abertura. Depois de `pg_restore` pelo roteiro, a linha já está `restored` pelo `merge`. Se a trava não puder ser lida, responde `503`: a web tenta o outro slot e o alerta de `5xx` dispara.

**Acréscimos ao roteiro da P3x.** As regras de eliminação não mudam.

| Passo do roteiro | Acréscimo | Fatia |
| --- | --- | --- |
| 2. Fechar a origem | Com o banco acessível e a API parada, `content-channel export` grava em `$WORK` o que está publicado | P4p |
| 5. Criar o banco novo | Senha editorial em `provision.env`, vinda do pacote `config/` | P4n |
| 7. Migrar e aplicar | `merge` grava `restored`; `verify` confere | P4p |
| Novo, depois do 8 | O stack já está no ar com o canal fechado. `review`, retiradas e `open` | P4p |

`review` compara o banco com a lista exportada:

| Caso | O que o operador faz |
| --- | --- |
| Publicado aqui, ausente da lista: **retirado depois do backup** | Retira de novo. `open` recusa enquanto restar algum |
| Revisão diferente: **atualizado depois do backup** | Retira, ou aceita a versão antiga com `--accept <artigo>:<idioma>` em `open`. Sem uma das duas, `open` recusa |
| Só na lista: **publicado depois do backup** | O texto se perdeu com o banco; publica de novo a partir do original |

O aceite não tem estado intermediário: vale só para aquele `open`, entra no código de confirmação e gera uma entrada de auditoria por artigo, com as duas revisões.

**Perda total:** `open --origin-lost` lista tudo o que ficará público e mostra a declaração: "Retiradas e mudanças feitas depois de `<instante do backup, ou desconhecido>` podem ter se perdido. Confirmo que conferi os artigos listados." A declaração entra no código, e a auditoria grava `origin_lost`, o instante do backup e o da abertura. Aqui não há como apontar diferenças, então `--accept` não se aplica.

### Imagens: limites da retirada

A imagem é pública desde o envio, em um endereço com UUID que só aparece quando o artigo sai. Retirar o artigo não a apaga, porque outro pode usá-la. Apagada, ela ainda pode vir por até 24 h do cache da Cloudflare ou do navegador; em urgência, Alfredo limpa o da Cloudflare no painel. A limpeza automática foi dispensada para não guardar mais uma credencial. O bucket não faz parte da restauração do banco: imagem apagada continua apagada.

## 5. Contratos

### Rotas e URLs

| ID | `en` | `pt-BR` |
| --- | --- | --- |
| `home` | `/` | `/pt-br` |
| `about` | `/about` | `/pt-br/sobre` |
| `experience` | `/experience` | `/pt-br/experiencia` |
| `projects` | `/projects` | `/pt-br/projetos` |
| `blog` | `/blog` | `/pt-br/blog` |
| artigo | `/blog/<slug>` | `/pt-br/blog/<slug>` |
| feed | `/blog/feed.xml` | `/pt-br/blog/feed.xml` |
| `contact` | `/contact` | `/pt-br/contato` |

**Redirecionamentos:** nenhum novo. As regras de [legado e barra final](002-web-astro.md#redirecionamentos-antigos) já cobrem subcaminhos (`/en/about` → `/about`, `/pt-BR/sobre` → `/pt-br/sobre`, `/about/` → `/about`) e continuam no Nginx e na Vercel.

```ts
type RouteId = "home" | "about" | "experience" | "projects" | "blog" | "contact"
localizePath(id: RouteId, locale: Locale): string
localizePostPath(slug: string, locale: Locale): string
type Equivalents = Partial<Record<Locale, string>> // só caminhos publicados
alternates(equivalents: Equivalents, site: URL): ReadonlyArray<Alternate>
```

### Conteúdo versionado

```ts
type YearOrMonth = string // "AAAA" ou "AAAA-MM"
type Localized<T> = { en: T | null; "pt-BR": T | null } // null = não existe neste idioma
type MediaRef = { key: string; alt: string } // alt não vazio
type Profile = Localized<{
  headline: string; introduction: string; photo?: MediaRef // Sobre: opcional
  biography?: string[]; specialties?: string[]; credentials?: string[] // sem biography, Sobre não existe (RG5)
}>
type Experience = {
  id: string; start: YearOrMonth; end: YearOrMonth | null; technologies: string[]
  text: Localized<{ organization: string; role: string; summary: string; results: string[] }>
}
type Project = {
  id: string; stack: string[]; links: { github?: string; live?: string }; featured: boolean
  type: "web" | "mobile" | "api" | "library" | "other"
  text: Localized<{ slug: string; title: string; description: string }>
}
type Site = {
  channels: { kind: "email" | "linkedin" | "github"; url: string }[]
  blogInNavigation: Record<Locale, boolean>
  privacyNotice: Localized<{ stored: string; purpose: string; retention: string; erasure: string }>
  shareImage?: MediaRef // og:image, com alt
}
```

O repositório responde publicamente no GitHub. Só entra nesses arquivos o que pode ser público. O Tailwind não varre `content/`, para o texto não alterar o CSS.

### Portas editoriais

`PostRepository` e `PostRendererAdapter` mantêm nomes e assinaturas do [guia](../aicontext/integracoes/scriptum.md). A P4 fixa o que faltava, acrescenta um parâmetro opcional e cria uma porta para os termos.

```ts
// Uma instância por organização e idioma.
interface PostRepository {
  listPosts(filter?: { term: Pick<Term, "id" | "kind"> }): Promise<PostSummary[]>
  getPostBySlug(slug: string): Promise<Post>
}
interface TermRepository { listTerms(): Promise<Term[]> } // só termos usados em publicação do idioma
type Term = { id: string; kind: "category" | "tag"; name: string; slug: string }
type PostSummary = { id: string; slug: string; title: string; excerpt: string; noindex: boolean; publishedAt: Date; updatedAt: Date }
type Post = PostSummary & {
  type: PostType; locale: Locale; document: PostDocument
  seo: { title?: string; description?: string; imageKey?: string }
  terms: Term[]
  equivalents: { locale: Locale; slug: string }[]
}
class PostNotFoundError extends Error {}    // não publicado neste idioma, por qualquer motivo
class PostUnavailableError extends Error {} // fonte fora do ar; pode repetir

interface PostRendererAdapter { type: PostType; render(post: Post): React.ReactNode }
```

- `listPosts` devolve as publicações do idioma, da mais nova à mais antiga, até 300. O teto é garantido na publicação. Se algo o ultrapassar, a API devolve as 300 mais novas com `complete: false` e gera evento: as outras somem de lista, busca, feed e sitemap, mas abrem pelo endereço (RB11).
- O resumo não traz termos porque o `listPublished` da v0.7.0 não os devolve; ele aceita filtro por ID, e `listTerms` com `scope: "public"` dá nome, slug e ID.
- `publishedAt` é a primeira publicação e `updatedAt`, a atual.
- `render` continua devolvendo React, usado pelo Astro só no servidor, sem hidratação. Os quatro tipos usam o mesmo renderer na P4.
- O registro de blocos é compartilhado entre quem grava e quem renderiza. Um bloco usado em publicação não sai do registro.

### Canal de conteúdo

HTTP em `/run/portfolio/content/{a|b}.sock`, servido pelo processo da API em uma instância Fastify separada. Não passa pelo Nginx, não tem sessão e recusa qualquer outra rota.

| Rota | Resposta |
| --- | --- |
| `GET /content/v1/posts?locale` | `200 { items: PostSummary[], complete: boolean }` |
| `GET /content/v1/posts?locale&kind&term=<id>` | `200 { items }`, só as publicações com o termo |
| `GET /content/v1/posts/{slug}?locale` | `200 Post`; `404 not_found` |
| `GET /content/v1/terms?locale` | `200 { items: Term[] }`, só termos usados em publicação |

Erros usam o envelope da P2: `400 validation_failed`, `404 not_found`, `503 unavailable`. Canal fechado responde `409 channel_closed` em todas, e a web mostra o `503` ao visitante, sem disparar o alerta de `5xx` da API. Datas em ISO 8601 UTC. Mudanças em `v1` só acrescentam campos, porque web e API de versões vizinhas convivem na troca de slot.

- **Permissões:** diretório `0750` do UID da API; ACL de travessia e de socket só para o UID da web. Nginx e demais usuários não têm acesso.
- **Slots:** a web tenta o último slot que respondeu. Socket ausente, conexão recusada ou cortada antes da resposta e `503` levam ao outro na hora. Com 1 s sem resposta, ela pergunta também ao outro, usa a primeira resposta válida e cancela a que sobrar. Em operação normal só um slot existe, então não há trabalho dobrado. `400`, `404` e `409` são respostas válidas e não trocam de slot.
- **Prazos:** a página espera no máximo 2 s. A busca segue por até 5 s, mesmo que a página já tenha respondido `503`, e serve ao visitante seguinte; sem isso, uma lista lenta nunca ficaria pronta. Resposta de até 2 MiB.
- **Trabalho da lista:** o Scriptum faz cerca de duas consultas por artigo e não aceita cancelamento. A API monta a lista em páginas de 50, com 1 s de limite por consulta no PostgreSQL. Entre páginas, para se a web cancelou a busca ou se o processo está encerrando. Há uma montagem por idioma ou termo de cada vez, e as montagens usam no máximo 2 das 4 conexões do pool; as outras ficam para os artigos.
- **Orçamento de consultas:** uma página faz no máximo duas chamadas de lista e uma busca direta. Achados, negativas e falhas seguem o cache de RB9b; um slug desconhecido nos dois idiomas não gera consulta a cada requisição nem com lista incompleta.
- **Observabilidade:**

### Configuração

| Variável | Serviço | Forma exata | Quando é obrigatória |
| --- | --- | --- | --- |
| `API_CONTENT_SOCKET_PATH` | API | `/run/portfolio/content/a.sock` ou `/run/portfolio/content/b.sock`, com a mesma letra de `API_SOCKET_PATH` | Opcional na P4g: sem ela, a API não abre o canal. A P4h a torna obrigatória com `PORTFOLIO_RUNTIME_ENV=production` |
| `WEB_CONTENT_SOCKET_DIR` | web | Exatamente `/run/portfolio/content` | Criada na P4h, já com a infraestrutura e obrigatória em `production`. Fora dela, a ausência equivale a canal fora do ar |
| `CONTACT_FORM_ENABLED` | web | `true` ou `false`; outro valor impede o início | Nunca; ausente equivale a `false` (P4l). `true` sem o aviso não impede o início (RC2) |
| `R2_PUBLIC_URL` | web e job `content` | Origem HTTPS exata, sem barra final, diferente de `PUBLIC_ORIGIN` | Nunca na web (RM5); no job, com os outros `R2_*` |
| `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Só o job `content` | Nomes do [guia de storage](../aicontext/integracoes/storage.md). Token de leitura e escrita de objetos, restrito ao bucket de mídia | Todos ou nenhum (P4m). Sem eles, `content-media` e artigo com imagem são recusados; artigo só com texto funciona |
| `PORTFOLIO_EDITOR_PASSWORD` | Provisionamento | Como as demais senhas de papel | Em `db:provision-roles`, desde a P4n, que muda no mesmo PR o pacote `config/` e o roteiro de restauração |

O job `content` recebe só `/etc/portfolio/content-media.env` e `/var/lib/portfolio/content`, `0700` do UID 10005: é lá que ficam os arquivos de `--file` e `--out`. O validador aceita somente essas montagens e as redes de backup; `$WORK` do roteiro aponta para esse diretório. As credenciais de mídia ficam em `/etc/portfolio/content-media.env`, `0600`. O validador do Compose recusa `PORTFOLIO_R2_*` no job `content`, credencial `R2_*` em qualquer outro serviço e bucket igual ao de backup.

### Comandos do operador

Rodam no job `content` do Compose: imagem da API, login `portfolio_editor`, redes `net-migration-pg` e `net-egress-r2`, como o backup. O ator é o `owner` ativo, conferido a cada comando, menos em `export` e `close`, que precisam funcionar com as concessões revogadas; neles, a auditoria grava o ator de sistema.

| Comando | Efeito | Código | Resultado |
| --- | --- | --- | --- |
| `content-post term --file <termo.json>` | Cria ou traduz uma categoria ou tag: `{ id?, kind, en?, "pt-BR"? }`, com `name` e `slug` por idioma | Não | `termId` |
| `content-post draft --file <artigo.md>` | Cria o artigo ou, com `id` no cabeçalho, uma nova revisão | Não | `postId`, `locale`, `revisionId` |
| `content-post list [--post <id>]` | Sem opção, as publicações; com ela, cada idioma do artigo com a revisão atual e a publicada. A v0.7.0 não lista rascunhos sem o ID | Não | IDs, slugs e estados |
| `content-post publish --post --locale --revision` | Envia à revisão, aprova e publica. Repetir depois de uma falha continua de onde parou | Sim | `revisionId` |
| `content-post withdraw --post --locale` | Retira do ar | Sim | Chaves das imagens sem uso |
| `content-media upload --file <imagem>` | Valida, grava no bucket e registra | Não | `key`, `width`, `height` |
| `content-media remove --key` | Apaga do bucket imagem sem uso | Sim | `key` |
| `content-channel export --out <arquivo>` | Grava ID, idioma, slug, revisão e data de cada publicação | Não | Quantidade |
| `content-channel review` | Compara, sem mudar nada | Não | Os três casos |
| `content-channel open [--accept …]` | Abre o canal | Sim | O que ficou público |
| `content-channel close [--restored]` | Fecha em até 10 s, sem esperar trava nem chamada externa: grava `closed` e incrementa a versão. Não altera um estado `restored` nem os identificadores, para não pular a conferência | Não, por ser a saída de emergência | Estado |

- **Origem:** `--origin-list <arquivo>` ou `--origin-lost` valem só quando o estado é `restored` ou os identificadores diferem do banco em uso. Primeira abertura, em banco novo sem linha, não exige nenhum dos dois; nos outros casos, as duas opções são recusadas.
- **Confirmação:** onde há código, é obrigatório `--dry-run`, que mostra o plano e o código, ou `--confirm <código>`. O código cobre o plano, o estado, a versão e as revisões atuais. `publish`, `withdraw`, `remove` e `open` tomam a mesma trava consultiva do início ao fim, inclusive nas chamadas ao bucket, então nenhum cruza com outro. `close` não toma essa trava. A transação final de `open` trava a linha com `FOR UPDATE` e confere estado e versão contra o código: se `close` rodou depois do início do `open`, `open` é recusado. Um `close` que chega durante essa transação espera a linha e grava `closed` em seguida. Em qualquer ordem, um `close` posterior ao início do `open` prevalece, e `publish` ou `remove` em andamento continuam.
- **Saída:** uma linha JSON no stdout, `{ ok, command, result }` ou `{ ok: false, error: { code, line? } }`. Código `0`, feito ou simulado; `1`, recusado ou falhou, sem efeito parcial além do indicado; `2`, argumento ou arquivo inválido.
- **Erros:** `invalid_file`, `owner_required`, `not_found`, `conflict`, `slug_changed`, `limit_reached`, `image_missing`, `image_in_use`, `stale_code`, `pending_review`, `media_not_configured`, `unavailable`. Título e texto nunca saem em erro, log ou auditoria.

**Arquivo do artigo:** UTF-8, até 512 KiB, um idioma por arquivo, com cabeçalho YAML de esquema fechado:

```md
---
locale: en
title: Example title
slug: example-title
excerpt: One sentence for lists and search.
type: article
categories: [architecture]
tags: [queues]
# opcionais: id, seoTitle, seoDescription, socialImage, noindex
---

## First heading

Text with **bold** and a [link](https://example.com).

![Description of the image](media:blog/<uuid>-1600x900.webp "Optional caption")
```

Categorias e tags são slugs já criados nesse idioma. O corpo aceita CommonMark e tabelas do GitHub, limitados aos blocos de RB6. HTML, título de nível 1, 5 ou 6, imagem fora de `media:` e qualquer outro bloco são recusados com a linha. Imagem sem descrição é tratada como decorativa.

### Primeira promoção

Para a CLI de slots da [P3y](https://github.com/alfredo-petri/portfolio/pull/35), a ordem é:

1. Criar os diretórios com `systemd-tmpfiles`.
2. `db:provision-roles`, backup pré-migration e `db:migrate`.
3. `promote api` e `promote rum`.
4. `promote web`, só depois de os dois anteriores saírem com `0`.

O rollback faz o contrário: a web volta primeiro. Se a ordem for trocada, nada cai: a web nova com a API antiga responde `503` no blog, e a Home sai sem artigos.

### Cache

| Resposta | `Cache-Control` | Servidor |
| --- | --- | --- |
| Assets com hash | Um ano, `immutable` (igual a hoje) | Arquivo |
| Página estática ou sob demanda, feed, sitemap | `public, max-age=60` (igual a hoje) | Dados por até 10 s, em memória (RN9) |
| `404`, inclusive de artigo | `public, max-age=60` (igual a hoje) | — |
| `500`, `503` | `no-store` | Não guarda |
| Objeto do R2 | `public, max-age=86400` | — |

### Cabeçalhos e CSP

```text
Content-Security-Policy: default-src 'none'; script-src 'self' <hashes dos scripts inline>;
  style-src 'self' 'unsafe-inline'; img-src 'self' <origem de R2_PUBLIC_URL>; font-src 'self';
  connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

Os hashes, do script de tema e das ilhas do Astro, saem do build. O estilo inline é necessário para fontes, Radix e troca de tema; nenhum bloco publicado aceita atributo de estilo. Valem no contêiner; a Vercel não muda.

### Respostas do envio

`POST /v1/contact-messages`, sem mudança no [contrato da P2](003-api-worker.md#http). O navegador usa `credentials: "omit"` e prazo de 10 s.

| Resposta | O que a tela faz |
| --- | --- |
| `202`, inclusive repetido | "Mensagem recebida", limpa o texto e move o foco |
| `400` com campos | Liga cada erro ao campo e foca o primeiro |
| `409` | Informa que uma versão anterior já foi recebida e oferece "enviar como nova mensagem" |
| `413` | Pede texto menor |
| `429` | Mostra a espera de `Retry-After` e reabilita o botão depois dela |
| `503`, outros `5xx`, rede ou prazo esgotado | "Não foi possível confirmar o envio", com nova tentativa pela mesma chave e canais diretos |
| `404`, `405`, `415` | Indisponível, com canais diretos |

A chave é a mesma ao corrigir o texto depois de uma falha: se o primeiro envio tiver chegado, o servidor responde `409` em vez de duplicar. Recarregar a página perde texto e chave, de propósito, para não guardar dado pessoal.

### RUM

As rotas fechadas de `page.route` passam a incluir `about`, `experience`, `projects`, `blog`, `blog_post` e `contact`, cada uma com `_en` e `_pt_br`. Envelope, limites e campos não mudam. O gateway entra em produção antes do cliente; valor antigo continua aceito.

### Emendas propostas à spec 004

| Seção | Texto vigente | Emenda |
| --- | --- | --- |
| 2 | Morpheus e Scriptum não entram nas imagens | O Scriptum passa a ser dependência de execução, fixada pela tag v0.7.0, em web (só blocos e renderer) e API. Fica instalado, sem uso, na imagem do worker, por `packages/db`. Operações e gateway não o recebem |
| 3.1 | Web sem rede de backend; só o slot ativo recebe conexões novas | A web continua sem rede e ganha o socket de conteúdo. A regra do slot ativo vale para o tráfego do Nginx; leituras do canal podem usar qualquer slot pronto |
| 3.3 | Nenhuma rota sob demanda; nenhum dado da requisição na renderização | Permitidas só as rotas da seção 3 e as entradas de I4. A equivalência entre builds vale para as páginas estáticas comuns |
| 3.4, T33 | HTML idêntico nos quatro modos | Continua valendo nas estáticas. Nas sob demanda, vale para os mesmos dados |
| 5 | Linhas Web, Rede e Réplicas: sem rota SSR nova; sockets `{web,api,rum}`; um slot com tráfego novo | Rotas da seção 3; acrescenta `content/{a,b}.sock`; exceção do canal para o slot ativo |
| 6.1 e validador do Compose | Inventário fechado de variáveis, montagens e sockets | Acrescenta a tabela de [configuração](#configuração). Em `infra/compose/validate.mts`: montagem de `/run/portfolio/content` nos slots da API e, somente leitura, nos da web; mais de um socket por serviço; as variáveis novas da web; o job `content` com as montagens e redes de backup; o rótulo da imagem de teste, recusado |
| 6.1, 6.4, 8.2 e 11.2 | Quatro logins de banco | Acrescenta `portfolio_editor`, sua matriz de privilégios e sua senha no provisionamento, no pacote `config/` e na restauração |
| 6.2 | Prontidão e privilégios | A API confere também as migrations do Scriptum; o worker não. Acrescenta a matriz da seção 4, inclusive a leitura de `app.content_release` pelo backup, e o fechamento dos dois pools em paralelo |
| 6.3, P2-OP-02 | `revoke-grant` termina após gravar a revogação | Em transação seguinte, avança a versão da política do Scriptum e só então sai com 0. A restauração não precisa: não há comando editorial em execução |
| 8.1, 8.2 | Contagens de `app`, `auth` e `pgboss` | Acrescenta `scriptum` e `app.content_release`, o baseline versão 2, o estado `restored` no `merge` e a conferência do canal depois da liberação |
| 7.1, 10.2 | Job `verify` com build e E2E; Lighthouse manual no PR, sobre o build local | Acrescenta um job próprio para a imagem de teste, o Lighthouse nela e a comparação dos scripts por página, com o nome inteiro e os bytes; a imagem de teste nunca é publicada |
| 10.2, 10.3 | Três rotas de RUM; orçamento da Home | Novas rotas e orçamentos por página; o teto da Home não muda |

Nenhuma emenda publica porta TCP, dá rede à web, reduz verificação de backup ou altera eliminações.

## 6. Contato: o que é reaproveitado

A P2 e a P3 já entregam validação, idempotência, limites de envio, eliminação e logs sem dado pessoal. A P4 só cria a tela.

**Lacuna confirmada:** ninguém recebe aviso de mensagem nova, e ela só é lida pela rota administrativa, que ainda não tem tela. Por isso o formulário nasce desligado (D3).

## 7. Acessibilidade e desempenho

**Acessibilidade (WCAG 2.2 AA, nos dois temas e idiomas):**

- **RA1.** Um `h1` por página, títulos sem saltos, marcos semânticos e nome acessível em toda região rolável. *(navegador)*
- **RA2.** Tudo operável por teclado, foco visível de 3:1 e nunca encoberto, alvos de ao menos 24 × 24 px. *(navegador)*
- **RA3.** Erros de formulário com `aria-invalid` e `aria-describedby`, resumo anunciado e `autocomplete` em nome e e-mail. *(navegador)*
- **RA4.** Texto a 4,5:1, inclusive código e datas; links reconhecíveis sem depender de cor. *(navegador)*
- **RA5.** Sem perda de conteúdo a 320 px de largura e a 200% de zoom. *(navegador)*
- **RA6.** `prefers-reduced-motion` reduz animações e desliga rolagem suave. *(navegador)*

**Desempenho:**

| ID | Meta | Medição | Teste |
| --- | --- | --- | --- |
| RF1 | Lighthouse mobile ≥ 95 em desempenho e acessibilidade; CLS de laboratório 0 | Imagem de teste atrás do Nginx, no método da spec 004 (10.2): Home, Sobre, Experiência, Projetos, lista, artigo de referência e Contato com formulário, nos dois idiomas. Três execuções por página; **todas** precisam cumprir | navegador |
| RF2 | JS com gzip: até 105.624 bytes em Home, Sobre, Experiência, Blog e artigo; 107.672 em Projetos; 150.000 em Contato | Soma dos scripts carregados, com RUM ligado. Na imagem de teste, todas as páginas. Na real, só as que existem; a Home existe sempre. O relatório diz quais ficaram sem medição na real | Node, navegador |
| RF3 | Montagem da lista no canal: p95 ≤ 600 ms. Página no socket da web, até o último byte: p95 ≤ 100 ms a quente e ≤ 800 ms a frio. Memória da web ≤ 110 MiB | Imagens reais com os limites do Compose e, no banco, 300 artigos por idioma de 30 KiB e 20 termos. Páginas: Home, lista, lista filtrada e artigo. A quente: 200 requisições em sequência, depois de uma de aquecimento. A frio: 30, cada uma após reiniciar a web, sem esperar os 10 s do cache. p95 é o valor na posição `⌈0,95·n⌉`, sem descartar amostras | banco, Docker |

**Artigo de referência:** 1.500 palavras, 5 blocos de código, 1 tabela e, depois da P4m, 2 imagens.

**Quando medir:** a montagem na P4g, com o banco real; tempo e memória da página na P4j. A P4o só repete. Se a meta falhar, a fatia para e propõe ajuste com os números; o limite atual da web é 128 MiB e 0,25 CPU.

**Acompanhamento depois do corte, sem bloquear integração:** p75 de LCP ≤ 2,5 s, INP ≤ 200 ms e CLS ≤ 0,1, pelo RUM, já ligados ao alerta `rum-limits`.

## 8. Matriz de testes

Cada linha começa com um teste que falha. A natureza diz do que ele precisa; os nomes dos projetos e os shards são definidos fora desta spec.

**Node:** funções, HTML renderizado, builds e servidores em processo. **DOM:** componente React em DOM simulado. **banco:** PostgreSQL 18 real. **Docker:** imagens, topologia, MinIO e `pg_dump`. **navegador:** Playwright sobre as imagens de release, com a web real ou a de teste.

Uma linha com várias naturezas vira um teste em cada uma, sem misturá-las no mesmo arquivo. Localmente, roda só o que a fatia tocou; a suíte completa roda no GitHub, e a CI decide a integração.

| ID | Verificação | Cobre | Fatia | Natureza |
| --- | --- | --- | --- | --- |
| CA-01 | Caminhos, equivalentes e `alternates` por ID; página só em um idioma não gera par nem `x-default` indevido | RG1, RX1, RX2 | P4a | Node |
| CA-02 | Navegação e alternador com página completa, sem tradução e sem JavaScript; ordem de foco igual | RG2, RG3 | P4a, P4b, P4c, P4j | navegador |
| CA-03 | Conteúdo válido, ausente e inválido: ID ou slug repetido, `javascript:`, chave extra; período `2024`, `2024-03`, mês 13, fim antes do início, precisões diferentes no mesmo ano, futuro e `null` | RG4, RG5, RE2 | P4a | Node |
| CA-04 | Build sem conteúdo é igual ao atual nas páginas existentes; catálogos com as mesmas chaves | RG6, RG7 | P4a | Node |
| CA-05 | Build padrão sem variáveis: nenhuma rota sob demanda, formulário, CSP ou RUM; `/blog` é `404`; Home sem artigos | RN1, RH3, RC2 | P4a, P4i | Node |
| CA-06 | Build Node: rotas sob demanda presentes; páginas estáticas comuns com HTML igual ao do build padrão, salvo metadados de versão e indexação | RN1 | P4i | Node |
| CA-07 | Página sob demanda expõe versão, SHA e canonical do descritor, sem `noindex`, com o ambiente de execução limpo | RN2, RX1 | P4i | Docker |
| CA-08 | Home com 0, 1 e 4 artigos; canal ausente, lento e com erro: `200` sem a seção, em até 2 s | RH1, RH2 | P4d, P4k | Node, navegador |
| CA-09 | Sobre e Experiência: ordem, período aberto, só ano, `datetime` igual ao do arquivo, âncoras iguais nos dois idiomas, medida de leitura | RS1, RE1, RE2 | P4b | DOM, navegador |
| CA-10 | Projetos: links ausentes, filtro com e sem resultado, tecnologia inválida, sem JavaScript, itens só no outro idioma com e sem página neste | RP1, RP2, RP3, RP4 | P4c | DOM, navegador |
| CA-11 | **Rascunho nunca aparece.** Com sentinelas únicas em rascunho, revisão, aprovado, versão nova de artigo publicado e artigo retirado, nenhuma aparece em artigo, lista, busca, filtro, Home, feed, sitemap, alternates, erro, log ou resposta do canal | RB1, RB2, RB9, RD8, RX3, RX4 | P4g, P4j, P4k | banco, navegador |
| CA-12 | Publicar, atualizar e retirar com os processos no ar: visível em até 10 s, sem reinício; cabeçalho de cache de 60 s | RB8 | P4j | banco, navegador |
| CA-13 | Lista vazia em um e nos dois idiomas, com status, cache, menu e sitemap; paginação, `page` inválida, busca com acento e com 101 caracteres; categoria, tag, as duas juntas e termo desconhecido, este sem chamada à API | RB1, RB2, RB3, RB4, RX6 | P4j | Node, navegador |
| CA-14 | Artigo com todos os blocos de RB6, sem imagem; tempo de leitura e sumário nos limites; bloco desconhecido afeta só aquele artigo. A imagem é testada em CA-33 | RB5, RB6, RB7, RB10 | P4j | Node, navegador |
| CA-15 | Slug publicado só no outro idioma, slug igual nos dois e slug inexistente nos dois: `404` nos três; só o primeiro traz título com `lang` e link. As linhas da tabela de RB9b, com a lista pedida e a outra completa, incompleta, indisponível e fechada. Slugs desconhecidos repetidos com lista incompleta ou indisponível: uma consulta a cada 10 s, não a cada requisição, e `503` só quando a busca falha | RB9, RB9b, RG3 | P4j | banco, navegador |
| CA-16 | Título, resumo, código, link e termo com HTML, aspas e `</script>` não executam nem quebram HTML, JSON-LD, feed ou sitemap | RB6, RX4, RX5 | P4j, P4k | Node, navegador |
| CA-17 | Sitemaps e feeds válidos; pares `/about` e `/pt-br/sobre` nos dois builds; imagem sem `content/` com a lista correta; `noindex` fora; canal fora do ar dá `503` só nos artigos; fora de produção, sitemap `404` | RX3, RX4, RX6 | P4a, P4k | Node, Docker |
| CA-18 | Cada linha da tabela de respostas; perda da resposta depois do commit, correção e reenvio geram uma única mensagem | RC3, RC4, RC5, RC7 | P4l | DOM, banco, navegador |
| CA-19 | Formulário desligado, ligado e ligado sem aviso em um idioma, na mesma imagem; antes de hidratar e sem JavaScript, nenhum envio por URL; os quatro campos do aviso | RC1, RC2, RC6, RC8 | P4l | navegador |
| CA-20 | Sentinelas do contato e da busca ausentes de URL (só o contato), armazenamento, RUM, logs, spans e métricas | RN6, RN8, RC6 | P4j, P4l | navegador |
| CA-21 | Pacote do Contato sem módulos de Node, banco ou acesso | RC3, RF2 | P4l | Node |
| CA-22 | CSP sem violação em todas as páginas, temas, ilhas, formulário e RUM; script injetado é bloqueado; demais cabeçalhos presentes | RN4 | P4i, P4l | navegador |
| CA-23 | Cookie, `Authorization`, `Host` e IP forjados não mudam o HTML; `POST` em página dá `405`; nenhum `Set-Cookie`; quatro modos iguais | RN3, RN7 | P4i | Docker |
| CA-24 | RUM em página estática e sob demanda; gateway aceita rotas novas e antigas e recusa slug; build sem `client/index.html` | RN5, RN6 | P4e, P4i | Node, navegador |
| CA-25 | Migração em banco vazio, sobre a versão atual, repetida, simultânea e interrompida; sem as tabelas, API em `503` e worker em `200`; imagem anterior funciona no banco novo | RD1 | P4f | banco |
| CA-26 | Privilégios do catálogo do PostgreSQL iguais à seção 4, por tabela, coluna e verbo, para mais e para menos. Cada comando roda com o login real, com proposta pendente no rascunho, inclusive `draft`, `publish`, `withdraw`, `term` e o registro de imagem, que citam colunas de identidade no `INSERT`. Negados ao editorial: `UPDATE` de `revoked_at`; em `events`, `SELECT` fora de `organization_id`, `id` e `position`; em `transitions` e `publication_history`, `SELECT`; nas três, `UPDATE` e `DELETE`; todo verbo ou coluna fora da seção 4; contato, sessões, filas e DDL. Negada escrita de conteúdo a API e worker. Contagens e `pg_dump` com o login de backup, incluindo `app.content_release` | RD2 | P4f, P4g, P4n | banco |
| CA-27 | Backup e restauração com artigos nos dois idiomas; backup pré-migration com a imagem nova e banco ainda sem `scriptum`; baseline versões 1 e 2; alvo com `scriptum` não é vazio; contagem divergente falha | RD3 | P4f | banco, Docker |
| CA-28 | **Backup, retirada e restauração, nessa ordem**, pelo roteiro da P3x, com origem acessível e com perda total. Retirado, corrigido e publicado depois do backup não aparecem em página, busca, feed ou sitemap antes da conferência. Retirada refeita e versão antiga aceita antes de abrir, com a auditoria de cada uma. Eliminações `pending`, `done` e `denied` iguais às da P3 | RD4, RD9 | P4p | banco, Docker |
| CA-29 | Conexões derrubadas durante o `BEGIN`, uma a uma, em número maior que o dobro do pool: depois, 4 leituras simultâneas ainda são atendidas. Com o pool preso, contato e prontidão respondem | RD5 | P4g | banco |
| CA-30 | Com a web real: promoção, drenagem, rollback e queda da API sob leitura contínua, sem erro enquanto houver slot pronto; um slot que responde `503` ou trava leva ao outro dentro dos 2 s da página, mesmo com o cache vazio; web nova com API antiga e o inverso | RD6 | P4i | Docker |
| CA-31 | Canal com cliente de teste nos dois slots: UID da web conecta, Nginx e outros UIDs não; rota de contato, autenticação e administração inexistentes nele; nenhuma porta TCP; validador recusa variável, montagem ou letra de slot errada | RD6, RD8 | P4h | Node, Docker |
| CA-32 | Cada comando de artigo e termo: saída, códigos e auditoria; sem `owner`, código vencido, slug alterado, revisão antiga, tradução, 301ª publicação e falha entre aprovar e publicar. Markdown: cada bloco aceito, cada recusa com a linha, cabeçalho com campo extra. Revogação com publicação autorizada em andamento e parada depois de autorizar: o comando sai sem esperar a publicação, que fica sem confirmar a escrita; escrita decidida depois é negada; falha entre revogar e avançar a versão, seguida de repetição | RD7, RD8, RD11, RB11 | P4n | Node, banco |
| CA-33 | Upload: tipo falso, EXIF, limites, colisão, falha do R2 e sem `R2_*`. Publicação: retirar o artigo, apagar a imagem e publicar de novo o texto antigo é recusado, ainda que o cache e o registro respondam; o mesmo com a imagem social. Restauração que traz artigo com imagem apagada: listada em `open`. Remoção: em uso recusada, sem uso apagada, cruzada com uma publicação. Página: objeto ausente e sem `R2_PUBLIC_URL`, sem deslocamento. Credencial ausente dos outros serviços | RM1, RM2, RM3, RM4, RM5, RM6 | P4m | banco, Docker, navegador |
| CA-34 | axe, teclado, foco, alvos, 320 px, zoom, movimento reduzido e contraste em todas as páginas e estados. Leitor de tela por roteiro humano no PR | RA1, RA2, RA3, RA4, RA5, RA6 | Cada fatia com página | navegador |
| CA-35 | Lighthouse na imagem de teste e JS na de teste e nas páginas que a real tem (CA-40); o relatório lista as não medidas na real e traz todas as amostras | RF1, RF2 | Cada fatia com página | navegador |
| CA-36 | Trava sem linha, `closed`, `restored`, outro cluster e outro OID: `409`. Ilegível ou banco fora: `503`. `pg_restore` no mesmo banco esvaziado, pelo roteiro: fechado. Cópia física: aberta, como declarado, e fechada por `close --restored`. `close` sobre `restored` mantém a conferência; canal aberto só depois do backup também a exige; `close` e `export` sem `owner`. `open` recusado com retirada ou versão pendente, opção de origem faltando ou sobrando e código vencido. `open` parado no meio e `close`: `close` conclui em até 10 s, `open` é recusado e o canal termina fechado; o mesmo com `publish` e `remove` em andamento, que continuam. `close` durante a transação final de `open`: `open` confirma e `close` fecha em seguida. Sem linha, com linha sumida ou com duas, uma só é possível pela chave primária | RD9 | P4g, P4p | banco, Docker |
| CA-37 | Cliente com sockets falsos: ausente, recusado, cortado, `503` e travado levam ao outro slot; `409` e `404` não. Cache: prazo contado do início de uma busca lenta; renovação antecipada; busca que passa dos 2 s da página e atende o visitante seguinte; 8 MiB respeitados com artigos no tamanho máximo; uma só tentativa em 2 s após falha; buscas simultâneas viram uma | RN9, RB8, RD6 | P4q | Node |
| CA-38 | `SIGTERM` com os dois pools presos e uma lista em montagem: saída `0` em até 4 s, sem erro não tratado | RD10 | P4g | banco |
| CA-39 | Com 300 artigos: lista completa e slug ausente nos dois idiomas em `404` sem consulta ao canal. Com 301, criado por fixture: `complete: false`, evento, o mais antigo fora da lista e aberto pelo endereço, slug desconhecido em `404` depois de consultar. Lista lenta ou falhando com artigos em `200`; busca cancelada interrompe a montagem na página seguinte; duas conexões livres durante a montagem; o `404` de artigo de outro idioma segue RB9b | RB11, RB9b, RD5 | P4g, P4j, P4q | Node, banco |
| CA-40 | Imagem de teste recusada em `production`, no descritor, no manifesto, na validação OCI e na Vercel; imagem real sem a marca e sem texto fictício; scripts idênticos por página comum, com nome e bytes. Mutação que troca um script em uma imagem reprova | RG8 | P4r | Node, Docker |
| CA-41 | Tempos e memória de RF3 com 300 artigos: montagem da lista na P4g, páginas na P4j; o relatório traz todas as amostras | RF3 | P4g, P4j | banco, Docker |
| CA-42 | Dados estruturados: `WebSite` na Home; `Person` em Sobre; `BlogPosting` no artigo, com datas, idioma e imagem quando houver. Campo ausente no conteúdo não aparece no JSON, e JSON-LD válido nos dois idiomas | RX5 | P4b, P4j, P4k | Node |

**Primeiro teste a falhar (P4a):** em `routes.test.ts`, "omits the Portuguese alternate when a page exists only in English". Ele falha pela asserção, porque o registro atual sempre emite os dois idiomas.

## 9. Plano em fatias

Cada fatia é um PR com testes, guias e changeset próprios, e mantém verde o build da Vercel. A coluna **Fatia** da matriz diz quem entrega cada verificação. "Produção" diz quando o visitante percebe a mudança.

| Fatia | Entrega | Depende de | Arquivos principais | Produção |
| --- | --- | --- | --- | --- |
| **P4a** Rotas e conteúdo | Registro, equivalentes, navegação, schemas, arquivos vazios; lista de páginas gerada no build | — | `apps/web/src/{i18n,content,components,layouts,server}`, `apps/web/content` | Sem mudança visível |
| **P4r** Imagem de teste | Conteúdo fictício, segunda imagem, barreiras, job próprio da CI e Lighthouse nela | P4a, PR #41 | `apps/web/test/content`, `docker`, `.github/workflows/ci.yml`, `scripts/release-*` | Nunca vai ao ar |
| **P4b** Sobre e Experiência | RS e RE | P4r | `apps/web/src/{pages,features/profile}` | Vercel, com o texto aprovado |
| **P4c** Projetos | RP | P4r | `apps/web/src/features/projects` | Vercel, com o texto aprovado |
| **P4d** Home e Contato estáticos | Seções da Home, canais diretos | P4b, P4c | `apps/web/src/{pages,features}` | Vercel, com o texto aprovado |
| **P4e** Rotas de RUM no gateway | Lista fechada ampliada | — | `apps/rum-gateway/src/rum` | Depois do corte |
| **P4f** Scriptum no banco | Schema, migração, privilégios dos papéis atuais, prontidão da API, backup e restauração | PR #36 | `packages/{db,operations}`, `apps/api/src/health` | Depois do corte |
| **P4g** Leitura editorial | Política, registro de blocos, canal opcional na API, trava com privilégios de API e backup, encerramento, medição da lista | P4f | `packages/{content,access,db}`, `apps/api` | Canal desligado |
| **P4h** Canal na infraestrutura | Diretório, ACL, Compose, validador, ambientes da CI e a exigência das duas variáveis, no mesmo PR; ordem de promoção | P4g, PRs #35 e #41 | `infra/{compose,tmpfiles.d,deploy}`, `scripts/release-e2e*`, configuração de `apps/{api,web}` | Depois do corte |
| **P4q** Cliente do canal | Cliente, troca de slot, cache e pausa, sem nenhuma rota | P4g | `apps/web/src/server/content` | Sem mudança visível |
| **P4i** Web sob demanda | Rotas só no Node, `build-info`, cabeçalhos, RUM | P4a, P4e, P4h, P4q | `apps/web/src/{server,site,rum}`, `astro.config.ts`, `docker` | Depois do corte |
| **P4j** Blog | Lista, busca, filtros, artigo, estados, medição de tempo e memória | P4i | `apps/web/src/features/blog` | Depois da P4p |
| **P4k** Descoberta | Feed, sitemap de artigos, JSON-LD, artigos na Home | P4j, P4d | `apps/web/src/{server,components,features}` | Depois da P4p |
| **P4l** Formulário | Tela, chave, estados, aviso e `CONTACT_FORM_ENABLED` | P4d, P4i | `apps/web/src/features/contact`, `packages/contact`, `infra/compose` | Depois do corte e de D3 |
| **P4n** Comando editorial | `content-post`, login `portfolio_editor`, job, avanço da política na revogação; senha nova no pacote `config/` e no roteiro de restauração | P4h | `packages/{content,db,operations}`, `infra/compose`, guia de infraestrutura | Depois do corte |
| **P4p** Abertura do canal | `content-channel`, estado `restored` no `merge`, acréscimos ao roteiro, `$WORK` no job `content` | P4k, P4n | `packages/{content,operations}`, `infra/compose`, guia de infraestrutura | **Libera o blog** |
| **P4m** Mídia | `MediaStorage`, bloco de imagem, `content-media`, conferência na publicação | P4j, P4n, P4p | `packages/media`, `packages/content`, `apps/web/src/features/blog`, `infra/{env,compose}` | Depois de D2 |
| **P4o** Fechamento | E2E completo, repetição das medições, roteiro humano, guias | Todas | `apps/web/e2e`, `scripts`, guias | — |

As naturezas de teste de cada fatia são as das linhas dela na matriz.

**Começam logo após a D1:** P4a e P4e. As outras esperam a fatia ou o PR indicado.

**Em paralelo:** (1) P4a → P4r → P4b e P4c → P4d; (2) P4f → P4g → P4h e P4q; (3) P4e. Depois da P4h, P4n corre junto com a P4i; depois da P4i, P4l corre junto com a P4j.

**Canal aberto só em teste:** da P4i à P4k ainda não existe comando de abertura. Uma fixture em `packages/content/src/testing`, fora do pacote de produção, grava a trava. Ela recusa banco que não seja `portfolio_test_*` nem o do E2E, reconhecido por um comentário que só o harness grava.

**A `main` continua implantável a cada merge:** o canal é opcional até a P4h, e entre a P4i e a P4p o contêiner responde `503` no blog, sem link para ele. Se D4 for "esperar a P5", P4n, P4p e P4m passam para ela.

**Dependência da P3:** nenhuma fatia espera o corte para ser integrada. Entre a release candidata da P3 e o fim da janela de contingência, só entra fatia da P4 com liberação da sessão principal, para não mudar o digest ensaiado.

## 10. Riscos, alternativas e migração

### Riscos

| Risco | Tratamento |
| --- | --- |
| A Vercel passa a baixar o Scriptum do GitHub na P4f, embora a web estática não o use | Lockfile fixa a tag; conferir a prévia da Vercel antes do merge |
| O Scriptum abre transações direto no pool, e o Drizzle 0.45.4 perde a conexão se ela cair no `BEGIN` | Pool isolado que devolve o cliente (CA-29); correção pedida à biblioteca |
| Realce de código e React no servidor não cabem em 128 MiB | Medir na P4j; reduzir idiomas antes de pedir mais memória |
| Rota sob demanda exige React na imagem, hoje só dependência de desenvolvimento | Teste de imagem na P4i |
| Conteúdo fictício publicado por engano | Cinco barreiras (CA-40) |
| Novas páginas mudam as listas de T17, T28 e T33 da P3 | Atualizar na fatia que cria cada página, sem retirar as atuais |

### Dependências pedidas às bibliotecas

Nenhuma bloqueia a P4.

| Falta na v0.7.0 do Scriptum | Alternativa na P4 |
| --- | --- |
| Leitura pública sem gravar `policy_versions` | Privilégio mínimo nessa tabela |
| Busca, lista de rascunhos e endereço antigo após troca de slug | Filtro sobre a lista; ID devolvido por `draft`; I7 |
| Metadados, termos e tamanho menor em `listPublished` | Cartão com título, resumo e data; filtro por termo em consulta própria |
| Cancelamento de leitura | Montagem em páginas de 50, com parada entre elas |
| Dimensão da mídia em `getPublished` | Dimensão na chave |
| Chave de operação em `createPost` | Repetir após falha pode deixar um rascunho sem uso, invisível ao público |
| Checkout seguro no `BEGIN` | Pool isolado que devolve o cliente |

### Alternativas rejeitadas

Experiência em página própria e perfil, experiência e projetos em arquivos até a P5 são escolhas técnicas desta spec: o escopo separa as páginas, e no banco esses dados só apareceriam depois do corte e sem tela para editá-los.

| Alternativa | Motivo |
| --- | --- |
| Web com acesso ao PostgreSQL | Dá rede e credencial à web e contraria a fronteira da arquitetura |
| Nginx com socket interno para a API | Socket que sobra de uma queda impede o Nginx de subir e derruba os outros sites do host |
| Reusar o socket principal da API | Daria à web acesso a autenticação, administração e IP de cliente confiado |
| Arquivos gerados pelo worker a cada publicação | Mais resistente a quedas, mas exige consumidor de eventos, cursor, volume e regra própria na restauração. Reavaliar se o blog precisar funcionar com a API parada |
| Comando editorial com o login de migração | Daria DDL e o banco inteiro a quem só precisa publicar |
| Cache com dado vencido durante falhas | Um artigo retirado poderia continuar no ar |
| Medir com o conteúdo real | A CI dependeria de textos que Alfredo ainda não forneceu |

### Migração e reversão

- URLs e banco só recebem acréscimos. A imagem anterior funciona com o banco novo.
- **Antes do corte:** `git revert` da fatia; a Vercel republica. **Depois:** voltar os slots ao digest anterior; o blog passa a `404`, e o schema continua no backup.
- **Sem deploy:** `CONTACT_FORM_ENABLED=false` e reinício da web, `content-post withdraw` ou `content-channel close`.
- **SemVer:** `minor` por fatia com efeito para quem usa ou opera. As notas da P4f e da P4n pedem repetir `db:provision-roles` e `db:migrate`; a da P4n avisa da senha nova.

## Divergências encontradas

| Fonte | Diz | Tag ou código | Tratamento |
| --- | --- | --- | --- |
| [Guia do Scriptum](../aicontext/integracoes/scriptum.md) | v0.1.0; CMS e agentes planejados | A v0.7.0 entrega ambos, com PostgreSQL | Atualizar na P4g |
| [Guia do Morpheus](../aicontext/integracoes/morpheus.md) | v0.6.0; editor, renderers e prévia planejados | A v0.9.0 entrega os três | Atualizar na P5 |
| [Design system](../aicontext/design-system.md) | Marca cyan-500 | O Morpheus v0.9.0 recusa `#06b6d4`: 2,37:1 contra o mínimo de 3:1. Ele também usa uma só cor de marca nos dois temas | D5 |
| [Guia de storage](../aicontext/integracoes/storage.md) | Chave `blog/example/diagram.webp`; cliente S3 instalado | O Scriptum pede chave por UUID, porque ela aparece em eventos. O SDK saiu na P1; há um cliente próprio em `packages/operations` | RM3; extrair o cliente na P4m; os nomes `R2_*` do guia são mantidos |
| [Spec 002](002-web-astro.md) e spec 004 | Repositório privado | O repositório responde sem login no GitHub | Informar Alfredo; não muda a P4 |

## Decisões para Alfredo

### Bloqueiam alguma fatia

**D1. Aprovar esta spec e as mudanças que ela faz na P3.** Bloqueia toda a implementação. O site passa a ler os artigos por um canal interno do servidor, sem abrir porta para a internet. O que você precisa saber:
- *Rascunhos:* o visitante nunca os vê. No banco, os logins da API e do backup conseguem lê-los; o do backup já lê tudo hoje.
- *Restauração de backup:* os artigos publicados depois do último backup se perdem. Guarde os originais. O blog também fica fora do ar até alguém conferir a lista de artigos; sem isso, um artigo retirado voltaria.
- *Banco:* surge um quinto login, só para publicar artigos.

Opções:
- *Aprovar (recomendado):* um artigo aparece em segundos, sem deploy (instalar uma versão nova do site).
- *Recusar:* o blog fica fixo em cada versão, e todo artigo exige um deploy.

**D2. Onde ficam as imagens dos artigos.** Bloqueia só as imagens. Elas ficariam em um bucket, uma pasta de arquivos na Cloudflare. A imagem é pública desde o envio, para quem tiver o endereço. Retirar o artigo não a apaga; depois de apagada, ela ainda pode aparecer por até 24 h.
- *`media.alfredopetri.dev.br` (recomendado):* endereço seu e estável. Você autoriza criar o bucket, uma credencial só para ele e um registro de DNS, que liga o endereço ao bucket.
- *Endereço `r2.dev`:* não mexe no DNS, mas a Cloudflare o destina a testes e limita o uso.
- *Sem imagens por enquanto:* nada a configurar; os artigos saem com texto, código e tabelas.

### Podem seguir com o padrão indicado

**D3. Quando ligar o formulário de contato.** Hoje nada avisa você de uma mensagem nova, e não há tela para lê-la. Em qualquer opção, ele só aparece com o aviso de privacidade escrito.
- *Ligar quando o `/admin` puder mostrar as mensagens (padrão, recomendado):* até lá, a página mostra e-mail e redes.
- *Ligar antes, com aviso por e-mail sem o conteúdo:* exige uma fatia extra, e a leitura seria por comando.
- *Ligar já, sem aviso por e-mail:* mensagens podem ficar esquecidas.

**D4. Como publicar antes do `/admin`.**
- *Comando no servidor (padrão, recomendado):* você escreve em Markdown, um texto simples com marcas para título, link e negrito, e o blog pode ser lançado na P4.
- *Esperar a P5:* menos trabalho agora, mas o blog fica fechado e as imagens dos artigos também são adiadas.

**D5. Cor da marca.** O Morpheus, a biblioteca de aparência, recusa o ciano atual por contraste baixo no tema claro.
- *Manter as cores e adotar o Morpheus na P5 (padrão, recomendado):* nada muda no visual.
- *Trocar agora para um ciano mais escuro (`#0891b2`, que ele aceita):* antecipa a integração e muda a identidade.

## Conteúdo que Alfredo precisa fornecer

Nada disso é inferido nem preenchido por agente. Tudo em inglês e português; se vier em um idioma só, a página existe só nele.

| Conteúdo | Sem ele |
| --- | --- |
| Título profissional, apresentação curta e especialidades | A Home mantém o título atual |
| Biografia, credenciais e links profissionais | Sobre não existe |
| Experiências: organização, cargo, período, resumo, resultados e tecnologias que podem ser públicos | Experiência não existe |
| Projetos: nome, descrição, tecnologias, tipo, links e quais destacar | Projetos não existe |
| E-mail público e redes para contato | Contato não existe enquanto o formulário estiver desligado |
| Texto do aviso de privacidade: prazo de guarda e canal para pedir eliminação | O formulário não é ligado |
| Primeiros artigos | O blog fica fora do menu |
| Foto (com descrição) e imagem de compartilhamento (com descrição) | Sobre sem foto e cartão sem imagem |

## Referências

[Constituição](../constitution.md) · [Índice de contexto](../aicontext/INDEX.md) · [Spec 002](002-web-astro.md) · [Spec 003](003-api-worker.md) · [Spec 004](004-infraestrutura.md) · [Contato](../aicontext/modulos/contato.md)
