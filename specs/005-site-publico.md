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
| Página estática | HTML gerado no build, igual para todos |
| Página sob demanda | HTML gerado pelo processo Node da web a cada requisição, só no contêiner |
| Publicação | Revisão que o Scriptum aponta como publicada em um idioma |
| Item | Projeto ou experiência, com ID estável e texto por idioma |
| Equivalente | A mesma página, artigo ou item, localizado pelo ID no outro idioma |
| Canal de conteúdo | Socket Unix da API que só responde leituras de publicações |
| Canal aberto | Canal que o operador liberou para este banco. Em qualquer outro banco, inclusive restaurado, ele está fechado |

### Invariantes

- **I1.** A web só recebe publicações. Rascunho, revisão, aprovação pendente e publicação retirada nunca chegam ao processo web.
- **I2.** Uma página existe em um idioma somente se o conteúdo dela existir nesse idioma. Não há substituição pelo outro.
- **I3.** O equivalente é achado pelo ID, nunca por troca de texto na URL.
- **I4.** Nenhum dado da requisição além de caminho, `page`, `q`, `category` e `tag` entra na renderização. Cookie, sessão, `Host` e IP não entram.
- **I5.** O build padrão, sem `WEB_ADAPTER`, não depende de banco, API, R2 nem segredo, e continua publicável na Vercel.
- **I6.** Falha de conteúdo dinâmico nunca derruba página estática, envio de contato nem prontidão da web.
- **I7.** O slug de uma publicação não muda na P4.
- **I8.** Nome, e-mail e mensagem do contato nunca aparecem em URL, armazenamento do navegador, log, telemetria ou cache.
- **I9.** Um banco restaurado não publica artigo antes da conferência do operador.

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

### Home

| ID | Requisito | Teste |
| --- | --- | --- |
| RH1 | Mostrar, nesta ordem e só quando houver conteúdo: apresentação, especialidades, até 3 projetos em destaque, 3 experiências mais recentes, 3 últimos artigos e contato. | Node, navegador |
| RH2 | No contêiner, a Home é servida sob demanda para incluir os últimos artigos. Sem artigo no idioma, ou com o canal de conteúdo fora do ar, a seção some e a página responde `200`. | Node, navegador |
| RH3 | Na Vercel, a Home é estática e não tem a seção de artigos. | Node |

### Sobre e Experiência

| ID | Requisito | Teste |
| --- | --- | --- |
| RS1 | Sobre mostra biografia, especialidades, credenciais e links profissionais fornecidos. Texto em `prose`, coluna de leitura de até 72 caracteres. | DOM, navegador |
| RE1 | Experiência lista os itens do mais recente ao mais antigo, com organização, cargo, período, resumo, resultados e tecnologias. Cada item tem âncora igual ao ID, idêntica nos dois idiomas. | DOM, navegador |
| RE2 | O período usa `AAAA` ou `AAAA-MM`; sem fim (`null`), mostra "atual". O fim não pode ser anterior ao início, comparado na precisão comum aos dois, e nenhum pode estar depois do mês do build. `<time datetime>` leva o valor exato do arquivo; "atual" não usa `<time>`. | Node, DOM, navegador |

### Projetos

| ID | Requisito | Teste |
| --- | --- | --- |
| RP1 | Grade de 1, 2 ou 3 colunas com o modelo do [guia](../aicontext/modulos/portfolio.md), mais `id`. Links ausentes não deixam espaço nem botão vazio. | DOM, navegador |
| RP2 | Filtro por tecnologia com `?tech=`, aplicado no navegador. Sem JavaScript, todos aparecem e o filtro fica oculto. A contagem é anunciada em região `aria-live="polite"`; o endereço muda sem recarregar e pode ser compartilhado. | DOM, navegador |
| RP3 | Filtro sem resultado mostra o motivo e um botão para limpar. Tecnologia desconhecida em `?tech=` equivale a sem resultado. | DOM, navegador |
| RP4 | Item sem texto no idioma não entra na grade. Se a página existir neste idioma, uma linha informa quantos existem só no outro e leva à lista de lá. Sem nenhum item no idioma, vale a [publicação por idioma](#publicação-por-idioma). | DOM, navegador |

### Blog

| ID | Requisito | Teste |
| --- | --- | --- |
| RB1 | A lista mostra só publicações do idioma, da mais nova à mais antiga pela primeira publicação, 10 por página, com título, resumo e data. | Node, banco, navegador |
| RB2 | Busca `?q=` no título e no resumo das publicações do idioma, sem diferenciar acento ou caixa, com até 100 caracteres; o excedente é ignorado. Funciona sem JavaScript, por formulário `GET`. | Node, banco, navegador |
| RB3 | Filtros `?category=` e `?tag=` por slug, combináveis entre si e com a busca. A categoria filtra só por ela mesma, sem as filhas. Termo que nenhuma publicação do idioma usa mostra "sem resultado", sem consulta à API. | Node, navegador |
| RB4 | `page` fora de 1–100, não numérica ou além do fim responde `404`. | Node, navegador |
| RB5 | O artigo mostra título, resumo, datas de publicação e de atualização, tempo de leitura (200 palavras por minuto, mínimo 1), categorias, tags e sumário quando houver 3 títulos ou mais. | Node, navegador |
| RB6 | Blocos aceitos: parágrafo, títulos 2 a 4, listas, citação, linha, quebra, código, tabela e imagem; marcas negrito, itálico, código e link. Nenhum conteúdo executa script. | Node, navegador |
| RB7 | Código tem idioma, rolagem própria alcançável por teclado e realce com contraste de 4,5:1 nos dois temas. Tabela larga rola dentro da própria região nomeada. | Node, navegador |
| RB8 | Publicar, atualizar ou retirar aparece em até **10 s** para uma requisição nova e em até **70 s** para quem já tinha a página em cache, sem build, deploy ou reinício. | Node, banco, navegador |
| RB9 | Artigo inexistente ou não publicado responde `404`. Se o mesmo slug estiver publicado no outro idioma, a página diz que o artigo não existe neste idioma e oferece o link; o título de lá é marcado com `lang`. | banco, navegador |
| RB10 | Um documento que o renderer não reconhece responde `500` só naquele artigo e gera um evento sem slug nem conteúdo. | Node, navegador |
| RB11 | Há no máximo 300 publicações por idioma; o comando recusa a seguinte. Lista lenta ou fora do ar não derruba os artigos: cada um é buscado pelo próprio slug. | Node, banco |

### Contato

| ID | Requisito | Teste |
| --- | --- | --- |
| RC1 | A página mostra os canais diretos fornecidos e, quando habilitado, o formulário com nome, e-mail e mensagem. Sem canal e sem formulário, a página não existe. | navegador |
| RC2 | `CONTACT_FORM_ENABLED` (`true` ou `false`, padrão `false`) liga o formulário no processo web, sem rebuild. A Vercel nunca o mostra. | Node, navegador |
| RC3 | Validação com o schema da P2, em módulo que não leve código de servidor ao navegador, com React Hook Form. O servidor sempre valida de novo. | Node, DOM, banco, navegador |
| RC4 | Cada intenção de envio tem uma `Idempotency-Key` UUID v4, mantida em memória e reutilizada em toda nova tentativa, inclusive com o texto corrigido. Só o sucesso ou a escolha explícita "enviar como nova mensagem" cria outra. | DOM, banco, navegador |
| RC5 | Os estados seguem a [tabela de respostas](#respostas-do-envio). O texto digitado é preservado em todos, menos no sucesso. | DOM, banco, navegador |
| RC6 | Antes da hidratação, o botão fica desabilitado e o formulário usa `method="post"`. Sem JavaScript, `<noscript>` mostra os canais diretos. Assim, nenhum dado pessoal vai para a URL. | navegador |
| RC7 | O sucesso diz "mensagem recebida", nunca "entregue" ou "lida", e recebe o foco. | DOM, banco, navegador |
| RC8 | Um aviso curto informa o que é guardado, para quê, por quanto tempo e como pedir a eliminação. | navegador |

### Mídia

| ID | Requisito | Teste |
| --- | --- | --- |
| RM1 | `MediaStorage` mantém `getPublicUrl(key)` e `upload(file)`. O bucket é público, próprio e distinto do bucket de backup. A credencial de escrita existe só no comando de mídia, nunca na web, na API ou nos jobs de backup. | Docker, navegador |
| RM2 | O envio aceita PNG, JPEG e WebP pelos bytes, até 5 MiB e 8.192 px por lado, e recusa arquivo com EXIF ou XMP, que pode trazer localização. | Docker, navegador |
| RM3 | A chave é `blog/<uuid>-<largura>x<altura>.<ext>`, gravada com `If-None-Match: *` e `Cache-Control: public, max-age=86400`. | Docker, navegador |
| RM4 | A imagem tem largura e altura reservadas, `alt` ou `decorative`, legenda opcional, `loading="lazy"` fora da primeira imagem e `referrerpolicy="no-referrer"`. | Docker, navegador |
| RM5 | Com o arquivo indisponível, ficam texto alternativo, legenda e o espaço reservado. Sem `R2_PUBLIC_URL`, a figura mostra só texto alternativo e legenda. | Docker, navegador |
| RM6 | Retirar um artigo lista as imagens que nenhuma publicação usa mais. Um comando próprio, com confirmação, apaga o objeto e recusa imagem ainda em uso. Cópias em cache podem durar até 24 h ([limites](#imagens-limites-da-retirada)). Publicar recusa imagem que não existe mais. | Docker, navegador |

### SEO

| ID | Requisito | Teste |
| --- | --- | --- |
| RX1 | Cada página tem título e descrição próprios, canonical absoluto a partir da origem do build, `hreflang` só entre equivalentes publicados, Open Graph e Twitter Card. | Node, Docker |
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
| RD2 | Os papéis recebem só os privilégios da [seção 4](#privilégios). A matriz de papéis falha com objeto ou privilégio não revisado. | banco |
| RD3 | Dump, baseline, detecção de banco vazio e restauração cobrem `scriptum`. Backups antigos continuam restauráveis, e a imagem nova faz o backup pré-migration de um banco que ainda não tem o schema. | banco, Docker |
| RD4 | As regras de eliminação, sanitização, concessões e bootstrap da P3 continuam iguais. A leitura pública não depende de concessão. | banco, Docker |
| RD5 | A API responde ao canal com pool, prazos e limites próprios. Esgotá-lo não afeta contato, autenticação nem prontidão. Conexões que caem durante o `BEGIN` são devolvidas, e o pool mantém a capacidade depois de qualquer número de quedas. | Node, banco |
| RD6 | A web alcança qualquer slot pronto da API e continua servindo durante promoção, drenagem e rollback. Socket ausente, conexão recusada ou cortada, `503` e 1 s sem resposta levam ao outro slot, uma vez. A web nova funciona com a API anterior, sem artigos. | Node, Docker |
| RD7 | Um comando do operador cria rascunho, publica e retira artigo, com login próprio, concessão `owner` ativa, confirmação explícita para publicar e retirar, e auditoria sem conteúdo (D4). | banco |
| RD8 | A política nega por padrão. O leitor público só tem `publication.read`, em `en` e `pt-BR`. | Node, banco, Docker, navegador |
| RD9 | O canal nasce fechado e só abre por confirmação do operador, ligada ao cluster e ao banco em uso. Depois de restaurar, continua fechado até o operador conferir as publicações e refazer as retiradas; o que não pode ser recuperado é declarado e auditado. | banco, Docker |
| RD10 | No encerramento, a API fecha as duas instâncias HTTP, interrompe buscas de conteúdo e fecha os dois pools em paralelo, dentro do teto atual de 4 s. | banco |
| RD11 | Revogar uma concessão avança a versão da política do Scriptum. Nenhuma escrita editorial autorizada antes é confirmada depois que o comando termina; repetir o comando completa um avanço que falhou. | banco |

### Estados por página

| Página | Vazio | Erro | Carregando | Sem tradução |
| --- | --- | --- | --- | --- |
| Home | Seções somem (RG7) | Artigos somem (RH2) | Não há: HTML completo | Seções existem por idioma |
| Sobre, Experiência | `404`, sem link (RG5) | Build falha antes de publicar (RG4) | Não há | RG3 |
| Projetos | `404`, sem link | Build falha antes de publicar | Não há | RP4 e RG3 |
| Blog, lista | "Ainda não há artigos" | `503` localizado, com nova tentativa | Prazo de 2 s no servidor | Vazio do idioma e link para o outro, se houver artigos lá |
| Artigo | Não se aplica | `503`, ou `500` (RB10) | Prazo de 2 s no servidor | RB9 |
| Contato | RC1 | [Tabela](#respostas-do-envio) | Botão desabilitado e "Enviando…" | RG3 |

Toda página de erro é HTML com título próprio e saída para a Home. Artigo ausente usa a página localizada de RB9; os demais `404` usam a página bilíngue atual. O `503` leva `Retry-After: 30`. O cache de cada uma está na [tabela](#cache).

### Publicação por idioma

| Situação | Status | Menu | Sitemap e `hreflang` | Alternador |
| --- | --- | --- | --- | --- |
| Página estática sem conteúdo no idioma, inclusive Projetos só no outro | `404` | Fora | Fora | Home do outro idioma |
| Projetos com itens nos dois idiomas, ainda que diferentes | `200` | Dentro | Dentro, como par | Projetos do outro |
| Blog sem artigo no idioma | `200`, `noindex` | Conforme `blogInNavigation` do idioma | Fora | Lista do outro idioma |
| Blog sem artigo em nenhum | `200`, `noindex`, sem link para o outro no texto | Conforme `blogInNavigation` do idioma | Fora | Lista do outro idioma |
| Canal fechado ou fora do ar | `503` na lista, no feed e em `sitemap-posts.xml` | Sem mudança | As páginas estáticas continuam no sitemap | Lista do outro idioma |
| Artigo só no outro idioma | `404` | — | Fora | RB9 |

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

```text
comando do operador (P4) ou /admin (P5)
  └─ Scriptum: publish → scriptum_publications (transação)
navegador → Nginx → web (slot) ─ cache em memória de 10 s
                      └─ socket /run/portfolio/content/{a|b}.sock → API → Scriptum → PostgreSQL
```

1. A web pede a lista de publicações do idioma e a guarda por até 10 s, contados do início da busca. Requisições simultâneas compartilham a mesma busca. Com 5 s de idade, uma visita já dispara a renovação, sem esperar por ela.
2. Com a lista em mãos, slug fora dela responde `404` sem tocar na API. Slugs aleatórios não geram consulta.
3. Slug na lista busca o artigo, com o mesmo cache. **Sem a lista**, a web busca o artigo direto pelo slug, com no máximo 2 buscas assim por vez; as demais respondem `503`.
4. Página, busca e paginação são funções puras sobre a lista. Feed e sitemap partem dela.
5. Filtro: o slug é procurado na lista de termos usados. Se existir, a web pede os artigos daquele termo e cruza os IDs com a lista. Categoria e tag juntas são a interseção de duas respostas. As chaves de cache são `lista:<idioma>`, `termos:<idioma>`, `termo:<idioma>:<id>` e `artigo:<idioma>:<slug>`. A quantidade de chaves é limitada pelos termos e artigos que existem, não pelo que o visitante digita.

Vencido o prazo, não se usa dado antigo: com a API fora, blog e artigo respondem `503`. Não há fila, evento nem limpeza de cache distribuído, então nada fica preso após uma restauração. Isso atende à regra de [invalidação](../aicontext/arquitetura.md#concorrência-e-publicação) por expiração curta, porque não existe cache compartilhado.

### O que muda com o corte

- **Antes:** entram pela Vercel as fatias estáticas (Sobre, Experiência, Projetos, Home sem artigos, Contato com canais). Cada merge publica na hora, então texto pessoal só entra depois de aprovado por Alfredo.
- **Só depois:** blog, busca, feed, sitemap de artigos, imagens do R2 e formulário. O código pode ser integrado antes, porque não aparece no build da Vercel.
- **Durante a janela de contingência da P3:** o alias congelado não tem blog. O blog só é divulgado, e `blogInNavigation` só é ligado, depois da aposentadoria da contingência (spec 004, seção 9) e da abertura do canal (P4p).

## 4. Dados

### Origem de cada dado

| Dado | Origem | Observação |
| --- | --- | --- |
| Artigos, revisões, slugs, SEO, categorias, tags | Scriptum | `getPublished`, `listPublished`, `listTerms` com `scope: "public"` |
| Tipo do artigo | `metadata.type` do Scriptum | O Scriptum não tem tipo. O host valida `{ type: PostType }` ao gravar e ao ler |
| Tempo de leitura e sumário | Calculados do documento | Não são gravados |
| Perfil, experiência, projetos, canais | `apps/web/content/*.json` | Sem tabela na P4. A P5 decide se vão para o banco, junto da tela que os edita |
| Dimensão da imagem | Chave do objeto | O Scriptum guarda a dimensão, mas não a devolve na leitura pública |
| Aparência | Tokens atuais | Nada do Morpheus é gravado na P4 (D5) |

A única tabela própria nova é `app.content_release`, que guarda para qual banco o canal foi aberto. Comunidade e agentes ficam desligados: `community: { enabled: false }`, sem `agents`. Assim, o Scriptum não guarda dado de visitante.

### Migrações

1. Migration Drizzle manual `0005`: só `CREATE SCHEMA scriptum`.
2. `db:migrate` chama o `migrate` da biblioteca com um pool cujo `search_path` é `scriptum`, depois do Drizzle e antes de filas e privilégios. As tabelas do Scriptum não têm schema no nome, por isso toda conexão dele precisa fixar o `search_path`.
3. A prontidão da API confere também os arquivos esperados em `scriptum.scriptum_migrations`, por uma verificação à parte. `isDatabaseReady`, comum à API e ao worker, não muda: o worker não tem acesso ao schema e responderia `503`.
4. A migration Drizzle `0006`, da P4g, cria `app.content_release`.

O Scriptum vira dependência de `packages/db`, por causa do `db:migrate`. Por isso ele também fica instalado na imagem do worker, que não o carrega: a importação ocorre só ao migrar ou revogar.

A mudança só acrescenta objetos. A imagem anterior continua funcionando com o banco novo; voltar a imagem não exige restauração.

### Privilégios

| Papel | No schema `scriptum` |
| --- | --- |
| `portfolio_migration` | Dono |
| `portfolio_api` | `USAGE`; `SELECT` em `publications`, `revisions`, `revision_terms`, `revision_media`, `terms`, `term_localizations`, `policy_versions` e `migrations`; `INSERT` e `UPDATE (version)` em `policy_versions`. Em `app.content_release`, só `SELECT` |
| `portfolio_editor` (novo, P4n) | `USAGE`; `SELECT`, `INSERT` e `UPDATE` só nas tabelas que os comandos editoriais usam; `DELETE` só em `publications`. Em `app`: ler e travar concessões, gravar auditoria e escrever em `content_release`. Sem contato, sessões, filas ou DDL |
| `portfolio_worker` | Nenhum |
| `portfolio_backup` | `USAGE` e `SELECT` em tabelas e sequências, exigidos pelo `pg_dump` |
| `portfolio_erasure_trigger` | Nenhum |

Os nomes acima omitem o prefixo `scriptum_`. **A escrita em `policy_versions` é necessária:** na v0.7.0, `getPublished` e `listPublished` executam `INSERT … ON CONFLICT DO NOTHING` e `SELECT … FOR SHARE` nessa tabela. Ela só tem organização e um contador; alterá-lo força uma nova consulta à política e não concede acesso. A política fica no código do host.

**Quem consegue ler rascunhos no banco:** o login da API, porque o PostgreSQL não separa rascunho de publicado na mesma tabela, e o `portfolio_backup`, que já lê o banco inteiro, inclusive o contato, para fazer a cópia. O dono e o login editorial também leem, por função. Para o visitante, a barreira é a biblioteca, a política, o canal que só tem leituras públicas e os testes.

**RLS foi avaliada e rejeitada.** Com `--enable-row-security` e uma política própria, o `pg_dump` funcionaria sem `BYPASSRLS`. O problema é o erro silencioso: uma política incompleta omitiria linhas do dump, e as contagens do baseline, lidas pelo mesmo login, concordariam com ele. O backup pareceria íntegro.

### Efeito nas garantias da P3

| Garantia | Efeito |
| --- | --- |
| Backup | O dump já cobre o banco inteiro; faltam o privilégio de leitura e as contagens. Entram na mesma fatia que cria o schema, senão o backup falharia. Sem o schema, a imagem nova grava contagens só do que existe e hash nulo para as migrations do Scriptum |
| Baseline | Versão 2: contagens de `scriptum` e hash das migrations dele. A versão 1 continua aceita e compara só `app`, `auth` e `pgboss`, inclusive se o dump já tiver `scriptum` |
| Banco vazio | `scriptum` entra na detecção de vazio e na checagem do alvo da restauração |
| Restauração | `db:migrate` continua antes da fusão. Os artigos voltam ao estado do snapshot, com o canal fechado ([conferência](#conferência-depois-de-restaurar)) |
| Eliminações | Registro, sequência, travas e fusão não mudam. Nenhuma transação do Scriptum toma a trava `7303004` |
| Sanitização | Sessões, tokens e concessões continuam apagados ou revogados. A leitura pública não depende de concessão, só do canal aberto |
| Logins | Cinco em vez de quatro. A senha do novo entra no provisionamento, no pacote `config/` e no roteiro de restauração |

### Conferência depois de restaurar

**O problema:** backup às 3h, artigo retirado às 10h, restauração às 15h. No banco restaurado, o artigo volta a constar como publicado. O mesmo vale para uma correção publicada depois do backup: volta o texto antigo.

**Trava:** `app.content_release` guarda a organização, o identificador do cluster e o OID do banco em que o canal foi aberto. A cada resposta, a API compara com o banco em uso. O [roteiro da P3x](https://github.com/alfredo-petri/portfolio/pull/36) sempre restaura em um cluster novo, então a comparação falha e o canal fica fechado, mesmo que o operador esqueça um passo. Falha ao ler a trava também fecha. Com o canal fechado, o resto do site e o contato funcionam.

**Acréscimos ao roteiro da P3x** (feitos na P4p; as etapas `load`, `merge` e `verify` e as eliminações não mudam):

| Passo do roteiro | Acréscimo |
| --- | --- |
| 2. Fechar a origem | Com o banco original acessível e a API parada, `content-channel export` grava em `$WORK` a lista do que está publicado: ID, idioma, slug, revisão e data |
| 5. Criar o banco novo | A senha do login editorial entra em `provision.env` |
| 8. Conferir e liberar | O stack sobe com o canal fechado |
| Novo, depois do 8 | `content-channel review`, retiradas e `content-channel open` |

`review` compara o banco com a lista exportada e separa três casos:

| Caso | O que o operador faz |
| --- | --- |
| Publicado aqui, ausente da lista: **foi retirado depois do backup** | Retira de novo. `open` recusa enquanto restar algum |
| Revisão diferente: **foi atualizado depois do backup** | Retira ou aceita a versão antiga, um a um |
| Só na lista: **foi publicado depois do backup** | O texto se perdeu com o banco; publica de novo a partir do original |

**Perda total:** não há lista. `review` mostra todas as publicações e o instante do backup, e `open` exige a declaração de que retiradas e atualizações posteriores a ele podem ter sido perdidas. O intervalo e a declaração ficam na auditoria.

`open` usa o padrão da P3x: `--dry-run` mostra o que será publicado e um código; `--confirm <código>` só vale se nada mudou. `content-channel close` fecha a qualquer momento, e o blog sai do ar em até 10 s. A primeira abertura, no lançamento, usa o mesmo comando.

### Imagens: limites da retirada

- A imagem é pública desde o envio, antes de o artigo sair. O endereço tem um UUID e não aparece em nenhum lugar até a publicação.
- Retirar o artigo não apaga a imagem: outro artigo pode usá-la. O operador apaga depois, com o comando.
- Apagada do bucket, ela ainda pode ser servida por até 24 h pelo cache da Cloudflare ou do navegador. Em urgência, Alfredo limpa o cache da Cloudflare no painel. Um token de limpeza automática foi dispensado, para não guardar mais uma credencial. Cópias já baixadas não têm volta.
- O R2 não faz parte da restauração do banco: imagem apagada continua apagada.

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

**Redirecionamentos:** nenhum novo. As regras de [legado e barra final](002-web-astro.md#redirecionamentos-antigos) já cobrem subcaminhos (`/en/about` → `/about`, `/pt-BR/sobre` → `/pt-br/sobre`, `/about/` → `/about`) e continuam no Nginx e na Vercel. `/en/sobre` leva a `/sobre`, que é `404`, porque nunca existiu.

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
type Profile = Localized<{ headline: string; introduction: string; biography: string[]; specialties: string[]; credentials: string[] }>
type Experience = {
  id: string; start: YearOrMonth; end: YearOrMonth | null; technologies: string[]
  text: Localized<{ organization: string; role: string; summary: string; results: string[] }>
}
type Project = {
  id: string; stack: string[]; links: { github?: string; live?: string }; featured: boolean
  type: "web" | "mobile" | "api" | "library" | "other"
  text: Localized<{ slug: string; title: string; description: string }>
}
type Site = { channels: { kind: "email" | "linkedin" | "github"; url: string }[]; blogInNavigation: Record<Locale, boolean> }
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

- `listPosts` devolve as publicações do idioma, da mais nova à mais antiga, até 300. Se houver mais, apesar da recusa na publicação, devolve as 300 mais novas e gera evento; as outras continuam acessíveis pelo endereço.
- O resumo não traz termos porque o `listPublished` da v0.7.0 não os devolve; ele aceita filtro por ID, e `listTerms` com `scope: "public"` dá nome, slug e ID.
- `publishedAt` é a primeira publicação e `updatedAt`, a atual.
- `render` continua devolvendo React, usado pelo Astro só no servidor, sem hidratação. Os quatro tipos usam o mesmo renderer na P4.
- O registro de blocos é compartilhado entre quem grava e quem renderiza. Um bloco usado em publicação não sai do registro.

### Canal de conteúdo

HTTP em `/run/portfolio/content/{a|b}.sock`, servido pelo processo da API em uma instância Fastify separada. Não passa pelo Nginx, não tem sessão e recusa qualquer outra rota.

| Rota | Resposta |
| --- | --- |
| `GET /content/v1/posts?locale` | `200 { items: PostSummary[] }` |
| `GET /content/v1/posts?locale&kind&term=<id>` | `200 { items }`, só as publicações com o termo |
| `GET /content/v1/posts/{slug}?locale` | `200 Post`; `404 not_found` |
| `GET /content/v1/terms?locale` | `200 { items: Term[] }`, só termos usados em publicação |

Erros usam o envelope da P2: `400 validation_failed`, `404 not_found`, `503 unavailable`. Canal fechado responde `409 channel_closed` em todas, e a web mostra o `503` ao visitante. Assim, um fechamento deliberado não dispara o alerta de `5xx` da API. Datas em ISO 8601 UTC. Mudanças em `v1` só acrescentam campos, porque web e API de versões vizinhas convivem na troca de slot.

- **Permissões:** diretório `0750` do UID da API; ACL de travessia e de socket só para o UID da web. Nginx e demais usuários não têm acesso.
- **Slots:** a web tenta o último slot que respondeu. Socket ausente, conexão recusada ou cortada antes da resposta e `503` levam ao outro na hora. Com 1 s sem resposta, ela pergunta também ao outro, usa a primeira resposta válida e cancela a que sobrar. Em operação normal só um slot existe, então não há trabalho dobrado. `400`, `404` e `409` são respostas válidas e não trocam de slot.
- **Prazos:** a página espera no máximo 2 s. A busca segue por até 5 s, mesmo que a página já tenha respondido `503`, e serve ao visitante seguinte; sem isso, uma lista lenta nunca ficaria pronta. Resposta de até 2 MiB.
- **Trabalho da lista:** o Scriptum faz cerca de duas consultas por artigo e não aceita cancelamento. A API monta a lista em páginas de 50, com 1 s de limite por consulta no PostgreSQL. Entre páginas, para se a web cancelou a busca ou se o processo está encerrando. Há uma montagem por idioma ou termo de cada vez, e as montagens usam no máximo 2 das 4 conexões do pool; as outras ficam para os artigos.
- **Observabilidade:** a API mede o canal com `http.route` normalizada, e os `5xx` entram no alerta existente. A web continua sem OTLP: seus eventos de conteúdo saem só no stdout, com nome fixo.

### Configuração

| Variável | Serviço | Forma exata | Quando é obrigatória |
| --- | --- | --- | --- |
| `API_CONTENT_SOCKET_PATH` | API | `/run/portfolio/content/a.sock` ou `/run/portfolio/content/b.sock`, com a mesma letra de `API_SOCKET_PATH` | Opcional na P4g: sem ela, a API não abre o canal. A P4h a torna obrigatória com `PORTFOLIO_RUNTIME_ENV=production` |
| `WEB_CONTENT_SOCKET_DIR` | web | Exatamente `/run/portfolio/content` | Criada na P4h, já com a infraestrutura e obrigatória em `production`. Fora dela, a ausência equivale a canal fora do ar |
| `CONTACT_FORM_ENABLED` | web | `true` ou `false`; outro valor impede o início | Nunca; ausente equivale a `false` (P4l) |
| `R2_PUBLIC_URL` | web e comando de mídia | Origem HTTPS exata, sem barra final, diferente de `PUBLIC_ORIGIN` | Nunca na web (RM5); sempre no comando (P4m) |
| `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | Só o comando de mídia | Nomes do [guia de storage](../aicontext/integracoes/storage.md). Token de leitura e escrita de objetos, restrito ao bucket de mídia | Sempre no comando (P4m) |
| `PORTFOLIO_EDITOR_PASSWORD` | Provisionamento | Como as demais senhas de papel | Em `db:provision-roles`, desde a P4n |

As credenciais de mídia ficam em `/etc/portfolio/content-media.env`, `0600`. O validador do Compose recusa `PORTFOLIO_R2_*` nesse job, `R2_*` com segredo em qualquer outro serviço e bucket igual ao de backup.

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

Os hashes cobrem o script de tema e os de ilhas do Astro e saem do build. `'unsafe-inline'` em estilo permanece porque fontes, Radix e troca de tema usam estilo inline; nenhum bloco publicado aceita atributo de estilo. Os cabeçalhos valem no contêiner. A Vercel fica como está até a aposentadoria.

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
| 6.1 e validador do Compose | Inventário fechado de variáveis, montagens e sockets | Acrescenta a tabela de [configuração](#configuração). Em `infra/compose/validate.mts`: montagem de `/run/portfolio/content` nos slots da API e, somente leitura, nos da web; mais de um socket por serviço; as variáveis novas da web; os jobs editorial e de mídia, nas mesmas redes dos jobs de backup, sem rede nova |
| 6.1, 6.4, 8.2 e 11.2 | Quatro logins de banco | Acrescenta `portfolio_editor`, sua matriz de privilégios e sua senha no provisionamento, no pacote `config/` e na restauração |
| 6.2 | Prontidão e privilégios | A API confere também as migrations do Scriptum; o worker não. Acrescenta a matriz de `scriptum` e o fechamento dos dois pools em paralelo |
| 6.3, P2-OP-02 | `revoke-grant` termina após gravar a revogação | Avança também a versão da política do Scriptum. A restauração não precisa: ela revoga sem nenhum comando editorial em execução |
| 8.1, 8.2 | Contagens de `app`, `auth` e `pgboss` | Acrescenta `scriptum`, o baseline versão 2 e a conferência do canal depois da liberação |
| 10.2, 10.3 | Três rotas de RUM; orçamento da Home | Novas rotas e orçamentos por página; o teto da Home não muda |

Nenhuma emenda publica porta TCP, dá rede à web, reduz verificação de backup ou altera eliminações.

## 6. Contato: o que é reaproveitado

A P2 e a P3 já entregam validação, idempotência por 24 h, limite de 5 envios a cada 10 minutos por cliente, limite de rajada no Nginx, transação com evento e job, eliminação e ausência de dado pessoal em logs. A P4 só cria a tela.

**Lacuna confirmada:** o worker apenas registra que a mensagem foi processada. Ninguém recebe aviso, e a mensagem só é lida pela rota administrativa, que ainda não tem tela. Por isso o formulário nasce desligado (D3).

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
| RF1 | Lighthouse mobile ≥ 95 em desempenho e acessibilidade; CLS de laboratório 0 | Imagem de release atrás do Nginx de teste, no método da spec 004 (10.2). Páginas: Home, Sobre, Experiência, Projetos com 12 itens, lista do blog, artigo de referência e Contato com formulário, nos dois idiomas. Três execuções por página; **todas** precisam cumprir | Docker, navegador |
| RF2 | JS com gzip: até 105.624 bytes em Home, Sobre, Experiência, Blog e artigo; 107.672 em Projetos; 150.000 em Contato | Soma dos scripts carregados, com RUM ligado | Node, Docker, navegador |
| RF3 | No socket da web, da requisição ao último byte: p95 ≤ 100 ms a quente e ≤ 800 ms a frio. Memória da web ≤ 110 MiB | Imagem de release com os limites do Compose. Dados: 300 artigos por idioma, documentos de 30 KiB, 20 termos. Páginas: Home, lista, lista filtrada e artigo. A quente: 200 requisições em sequência depois de uma de aquecimento. A frio: 30 requisições, cada uma com o cache vencido. p95 por página, pelo valor da posição `⌈0,95·n⌉`, sem descartar amostras | Docker, navegador |

**Artigo de referência:** 1.500 palavras, 5 blocos de código, 1 tabela e 2 imagens.

**Acompanhamento depois do corte, sem bloquear integração:** p75 de LCP ≤ 2,5 s, INP ≤ 200 ms e CLS ≤ 0,1, pelo RUM. São as metas da spec 004, já ligadas ao alerta `rum-limits`. CA-24 prova que as páginas novas enviam esses dados.

O limite atual da web é 128 MiB e 0,25 CPU. A fatia do blog mede consumo com realce de código e só propõe aumento com evidência.

## 8. Matriz de testes

Cada linha começa com um teste que falha. A natureza diz do que o teste precisa, para a suíte ser dividida por ela; os nomes dos projetos e os shards são definidos fora desta spec.

| Natureza | O que exige |
| --- | --- |
| Node | Só Node: funções puras, HTML renderizado, builds e servidores em processo |
| DOM | Componente React em DOM simulado |
| banco | PostgreSQL 18 real |
| Docker | Contêineres: imagens de release, topologia, MinIO, `pg_dump` |
| navegador | Playwright sobre as imagens de release |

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
| CA-14 | Artigo com todos os blocos; tempo de leitura e sumário nos limites; bloco desconhecido afeta só aquele artigo | RB5, RB6, RB7, RB10 | P4j | Node, navegador |
| CA-15 | Slug publicado só no outro idioma, slug igual nos dois com artigos diferentes e slug inexistente | RB9, RG3 | P4j | banco, navegador |
| CA-16 | Título, resumo, código, link e termo com HTML, aspas e `</script>` não executam nem quebram HTML, JSON-LD, feed ou sitemap | RB6, RX4, RX5 | P4j, P4k | Node, navegador |
| CA-17 | Sitemaps e feeds válidos; pares `/about` e `/pt-br/sobre` nos dois builds; imagem sem `content/` com a lista correta; `noindex` fora; canal fora do ar dá `503` só nos artigos; fora de produção, sitemap `404` | RX3, RX4, RX6 | P4a, P4k | Node, Docker |
| CA-18 | Cada linha da tabela de respostas; perda da resposta depois do commit, correção e reenvio geram uma única mensagem | RC3, RC4, RC5, RC7 | P4l | DOM, banco, navegador |
| CA-19 | Formulário desligado e ligado no mesmo digest; antes de hidratar e sem JavaScript, nenhum envio por URL; aviso de privacidade | RC1, RC2, RC6, RC8 | P4l | navegador |
| CA-20 | Sentinelas do contato e da busca ausentes de URL (só o contato), armazenamento, RUM, logs, spans e métricas | RN6, RN8, RC6 | P4j, P4l | navegador |
| CA-21 | Pacote do Contato sem módulos de Node, banco ou acesso | RC3, RF2 | P4l | Node |
| CA-22 | CSP sem violação em todas as páginas, temas, ilhas, formulário e RUM; script injetado é bloqueado; demais cabeçalhos presentes | RN4 | P4i, P4l | navegador |
| CA-23 | Cookie, `Authorization`, `Host` e IP forjados não mudam o HTML; `POST` em página dá `405`; nenhum `Set-Cookie`; quatro modos iguais | RN3, RN7 | P4i | Docker |
| CA-24 | RUM em página estática e sob demanda; gateway aceita rotas novas e antigas e recusa slug; build sem `client/index.html` | RN5, RN6 | P4e, P4i | Node, navegador |
| CA-25 | Migração em banco vazio, sobre a versão atual, repetida, simultânea e interrompida; sem as tabelas, API em `503` e worker em `200`; imagem anterior funciona no banco novo | RD1 | P4f | banco |
| CA-26 | Matriz positiva e negativa dos papéis; leitura pública com o login real da API; escrita de conteúdo negada a API e worker; login editorial sem acesso a contato, sessões, filas e DDL | RD2 | P4f, P4g, P4n | banco |
| CA-27 | Backup e restauração com artigos nos dois idiomas; backup pré-migration com a imagem nova e banco ainda sem `scriptum`; baseline versões 1 e 2; alvo com `scriptum` não é vazio; contagem divergente falha | RD3 | P4f | banco, Docker |
| CA-28 | **Backup, retirada e restauração, nessa ordem.** O artigo retirado, a versão corrigida e o publicado depois do backup não aparecem em página, busca, feed ou sitemap antes da conferência; a retirada precisa ser refeita para abrir. Eliminações `pending`, `done` e `denied` dão os mesmos resultados da P3. Roda pelo roteiro da P3x, com origem acessível e com perda total | RD4, RD9 | P4p | banco, Docker |
| CA-29 | Conexões derrubadas durante o `BEGIN`, uma a uma, em número maior que o dobro do pool: depois, 4 leituras simultâneas ainda são atendidas. Com o pool preso, contato e prontidão respondem | RD5 | P4g | banco |
| CA-30 | Com a web real: promoção, drenagem, rollback e queda da API sob leitura contínua, sem erro enquanto houver slot pronto; um slot que responde `503` ou trava leva ao outro dentro dos 2 s da página, mesmo com o cache vazio; web nova com API antiga e o inverso | RD6 | P4i | Docker |
| CA-31 | Canal com cliente de teste nos dois slots: UID da web conecta, Nginx e outros UIDs não; rota de contato, autenticação e administração inexistentes nele; nenhuma porta TCP; validador recusa variável, montagem ou letra de slot errada | RD6, RD8 | P4h | Node, Docker |
| CA-32 | Comando: sem `owner`, sem `--confirm`, slug alterado, revisão antiga, tradução e 301ª publicação; auditoria sem conteúdo. Revogação durante uma publicação já autorizada: a escrita não é confirmada. Falha entre revogar e avançar a versão, seguida de repetição | RD7, RD8, RD11, RB11 | P4n | banco |
| CA-33 | Upload: tipo falso, EXIF, limites, colisão, falha do R2, objeto ausente e sem `R2_PUBLIC_URL`; sem deslocamento ao carregar. Remoção: imagem em uso recusada, sem uso apagada, publicação com imagem apagada recusada; credencial ausente dos outros serviços | RM1, RM2, RM3, RM4, RM5, RM6 | P4m | Docker, navegador |
| CA-34 | axe, teclado, foco, alvos, 320 px, zoom, movimento reduzido e contraste em todas as páginas e estados. Leitor de tela por roteiro humano no PR | RA1, RA2, RA3, RA4, RA5, RA6 | Todas as de página, P4o | navegador |
| CA-35 | Orçamentos, Lighthouse, tempos e memória, com os dados e o método de RF1 a RF3; o relatório traz todas as amostras | RF1, RF2, RF3 | P4o | Docker, navegador |
| CA-36 | Canal sem registro, com outro cluster, com outro OID, ilegível, fechado e aberto; código vencido por mudança no meio; `open` recusado com retirada pendente e, em perda total, sem a declaração; intervalo na auditoria | RD9 | P4g, P4p | banco |
| CA-37 | Cache: prazo contado do início de uma busca lenta; renovação antecipada; busca que passa dos 2 s da página e atende o visitante seguinte; 8 MiB respeitados com artigos no tamanho máximo; uma só tentativa em 2 s após falha; buscas simultâneas viram uma | RN9, RB8 | P4i | Node |
| CA-38 | `SIGTERM` com os dois pools presos e uma lista em montagem: saída `0` em até 4 s, sem erro não tratado | RD10 | P4g | banco |
| CA-39 | 300 artigos por idioma: lista completa; lista lenta ou falhando com artigos ainda em `200`; busca cancelada interrompe a montagem na página seguinte; duas conexões livres durante a montagem | RB11, RD5 | P4g, P4j | Node, banco |

**Primeiro teste a falhar (P4a):** em `routes.test.ts`, "omits the Portuguese alternate when a page exists only in English". Ele falha pela asserção, porque o registro atual sempre emite os dois idiomas.

## 9. Plano em fatias

Cada fatia é um PR com testes, guias e changeset próprios, e mantém verde o build da Vercel. A coluna **Fatia** da matriz diz quem entrega cada verificação. Localmente, a fatia roda só os testes que tocou, das naturezas indicadas; o merge depende da CI completa. "Produção" diz quando o visitante percebe a mudança.

| Fatia | Entrega | Depende de | Arquivos principais | Produção | Testes |
| --- | --- | --- | --- | --- | --- |
| **P4a** Rotas e conteúdo | Registro, equivalentes, navegação, schemas, arquivos vazios; lista de páginas gerada no build e lida pelo wrapper | — | `apps/web/src/{i18n,content,components,layouts,server}`, `apps/web/content`, `astro.config.ts` | Sem mudança visível | Node, navegador |
| **P4b** Sobre e Experiência | RS e RE | P4a | `apps/web/src/{pages,features/profile}` | Vercel, com o texto aprovado | Node, DOM, navegador |
| **P4c** Projetos | RP | P4a | `apps/web/src/features/projects` | Vercel, com o texto aprovado | Node, DOM, navegador |
| **P4d** Home e Contato estáticos | Seções da Home, canais diretos | P4b, P4c | `apps/web/src/{pages,features/home,features/contact}` | Vercel, com o texto aprovado | Node, navegador |
| **P4e** Rotas de RUM no gateway | Lista fechada ampliada | — | `apps/rum-gateway/src/rum` | Depois do corte | Node |
| **P4f** Scriptum no banco | Dependência, schema, migração, privilégios dos papéis atuais, prontidão da API, backup e restauração | PR #36 na `main` | `packages/db`, `packages/operations`, `apps/api/src/health` | Depois do corte | banco, Docker |
| **P4g** Leitura editorial | `packages/content`, política, registro de blocos, canal opcional na API, trava `content_release`, encerramento | P4f | `packages/{content,access,db}`, `apps/api` | Sem efeito: canal desligado | Node, banco |
| **P4h** Canal na infraestrutura | Diretório, ACL, Compose, validador, ambientes da CI e a obrigatoriedade das duas variáveis, no mesmo PR; ordem de promoção no guia | P4g e PR #35 na `main` | `infra/{compose,tmpfiles.d,deploy}`, `scripts/release-e2e*`, configuração de `apps/{api,web}` | Depois do corte | Node, Docker |
| **P4i** Web sob demanda | Rotas só no Node, cliente do canal, cache, `build-info`, cabeçalhos, RUM, troca de slot | P4a, P4e, P4h | `apps/web/src/{server,site,rum}`, `astro.config.ts`, `docker` | Depois do corte | Node, Docker, navegador |
| **P4j** Blog | Lista, busca, filtros, artigo e estados | P4i | `apps/web/src/features/blog` | Depois da P4p | Node, banco, navegador |
| **P4k** Descoberta | Feed, sitemap de artigos, JSON-LD, artigos na Home | P4j, P4d | `apps/web/src/{server,components,features}` | Depois da P4p | Node, banco, navegador |
| **P4l** Formulário | Tela, chave, estados e `CONTACT_FORM_ENABLED` | P4d, P4i | `apps/web/src/features/contact`, `packages/contact`, `infra/compose` | Depois do corte e de D3 | Node, DOM, banco, navegador |
| **P4n** Comando editorial | Login `portfolio_editor`, job, rascunho, publicação, retirada e avanço da política na revogação | P4h | `packages/content/src/cli`, `packages/db`, `infra/compose` | Depois do corte | banco, Docker |
| **P4p** Abertura do canal | `content-channel`, acréscimos ao roteiro de restauração | P4k, P4n | `packages/content/src/cli`, guia de infraestrutura | **Libera o blog** | banco, Docker |
| **P4m** Mídia | `MediaStorage`, bloco de imagem, envio e remoção, credencial e job próprios | P4j, P4n | `packages/media`, `apps/web/src/features/blog`, `infra/{env,compose}` | Depois de D2 | Node, Docker, navegador |
| **P4o** Fechamento | E2E completo, medições, roteiro humano, guias | Todas | `apps/web/e2e`, `scripts`, guias | — | Docker, navegador |

**Começam logo após a D1, sem esperar outra branch:** P4a e P4e. A P4f começa quando o PR #36 entrar, porque os dois alteram `packages/operations`.

**Em paralelo:** (1) P4a → P4b e P4c → P4d; (2) P4f → P4g → P4h; (3) P4e. Depois da P4h, P4i e P4n correm juntas. P4j e P4l correm juntas sobre a P4i. P4i, P4j e P4k tocam arquivos comuns e são sequenciais.

**A `main` continua implantável a cada merge:** na P4g o canal é opcional e fica desligado. Na P4h, variável, Compose, diretório e exigência entram juntos. Entre a P4i e a P4p, o contêiner responde `503` no blog, sem link para ele.

**Se D4 for "esperar a P5":** P4n, P4p e P4m passam para a P5, e o canal fica fechado até lá.

**Dependência da P3:** nenhuma fatia espera o corte para ser integrada. Entre a release candidata da P3 e o fim da janela de contingência, só entra fatia da P4 com liberação da sessão principal, para não mudar o digest ensaiado.

## 10. Riscos, alternativas e migração

### Riscos

| Risco | Tratamento |
| --- | --- |
| Merge publica texto pessoal na Vercel na hora | Conteúdo só entra em PR com aprovação de Alfredo registrada |
| A Vercel instala o workspace inteiro e passa a baixar o Scriptum do GitHub na P4f, embora a web estática não o use | Lockfile fixa a tag; conferir a prévia da Vercel antes do merge |
| Backup quebra ao surgir o schema `scriptum` | Privilégio, baseline e teste na mesma fatia (CA-27) |
| O Scriptum abre transações direto no pool, e o Drizzle 0.45.4 perde a conexão se ela cair no `BEGIN` | Pool isolado que devolve o cliente quando o `BEGIN` falha, com mais quedas que conexões no teste (CA-29); correção pedida à biblioteca |
| `listPublished` faz cerca de duas consultas por artigo e lê o documento inteiro | Limite de 300, montagem em páginas, renovação antecipada, artigo independente da lista e medição no limite (RF3) |
| Restauração traz de volta artigo retirado | Canal preso ao banco e conferência obrigatória (CA-28, CA-36) |
| Artigo ou imagem publicados por engano | Confirmação antes de publicar; retirada do artigo em até 10 s e da imagem em até 24 h |
| Realce de código e React no servidor não cabem em 128 MiB | Medir na P4j; reduzir idiomas antes de pedir mais memória |
| Rota sob demanda exige React na imagem, hoje só dependência de desenvolvimento | Teste de imagem na P4i |
| Mensagem recebida que ninguém lê | Formulário desligado até D3 |
| Novas páginas mudam as listas de T17, T28 e T33 da P3 | Atualizar as listas na fatia que cria cada página, sem retirar as atuais |

### Dependências pedidas às bibliotecas

Nenhuma bloqueia a P4.

| Falta na v0.7.0 do Scriptum | Alternativa na P4 |
| --- | --- |
| Leitura pública sem gravar `policy_versions` | Privilégio mínimo nessa tabela |
| Metadados, termos e tamanho menor em `listPublished` | Cartão com título, resumo e data; filtro por termo em consulta própria |
| Cancelamento de leitura | Montagem em páginas de 50, com parada entre elas |
| Busca | Filtro sobre a lista publicada |
| Dimensão da mídia em `getPublished` | Dimensão na chave |
| Endereço antigo após troca de slug | I7; o comando recusa a troca |
| Chave de operação em `createPost` | Repetir após falha pode deixar um rascunho sem uso, invisível ao público |
| Checkout seguro no `BEGIN` | Pool isolado que devolve o cliente |

### Alternativas rejeitadas

| Alternativa | Motivo |
| --- | --- |
| Rebuild ou deploy a cada publicação | Contraria o objetivo e a regra de [releases](../aicontext/releases.md) |
| Web com acesso ao PostgreSQL | Dá rede e credencial à web e contraria a fronteira da arquitetura |
| Web chamando a API pelo domínio público | Exige saída à internet e expõe a rota de conteúdo |
| Nginx com socket interno para a API | Socket que sobra de uma queda impede o Nginx de subir e derruba os outros sites do host |
| Reusar o socket principal da API | Daria à web acesso a autenticação, administração e IP de cliente confiado |
| Arquivos gerados pelo worker a cada publicação | Mais resistente a quedas, mas exige consumidor de eventos, cursor, volume e regra própria na restauração. Reavaliar se o blog precisar funcionar com a API parada |
| Artigos carregados no navegador | Some sem JavaScript e piora SEO |
| Tabelas para projetos e experiência agora | Não há tela para editá-las antes da P5, e só apareceriam depois do corte |
| Experiência dentro de Sobre | O escopo da P4 a trata como item próprio, e recrutadores ganham um endereço direto |
| Reabrir o canal sozinho após restaurar | Republicaria artigo retirado |
| RLS para rascunhos | Erro silencioso no backup ([privilégios](#privilégios)) |
| Comando editorial com o login de migração | Daria DDL e o banco inteiro a quem só precisa publicar |
| Cache com dado vencido durante falhas | Um artigo retirado poderia continuar no ar |

### Migração e reversão

- **URLs:** só acréscimos. **Banco:** só acréscimos.
- **Reversão antes do corte:** `git revert` da fatia; a Vercel republica.
- **Reversão depois:** voltar os slots ao digest anterior. O schema `scriptum` fica sem uso e continua no backup. As páginas do blog passam a `404` na versão antiga.
- **Desligar sem deploy de imagem:** `CONTACT_FORM_ENABLED=false` e reinício da web; um artigo sai do ar pelo comando de retirada, e o blog inteiro, por `content-channel close`.
- **SemVer:** `minor` por fatia com efeito para quem usa ou opera. As notas da P4f e da P4n avisam que é preciso repetir `db:provision-roles` e `db:migrate`; a da P4n, que há uma senha nova.

## Divergências encontradas

| Fonte | Diz | Tag ou código | Tratamento |
| --- | --- | --- | --- |
| [Guia do Scriptum](../aicontext/integracoes/scriptum.md) | v0.1.0; CMS e agentes planejados | A v0.7.0 entrega ambos, com PostgreSQL | Atualizar na P4g |
| [Guia do Morpheus](../aicontext/integracoes/morpheus.md) | v0.6.0; editor, renderers e prévia planejados | A v0.9.0 entrega os três | Atualizar na P5 |
| [Design system](../aicontext/design-system.md) | Marca cyan-500 | O Morpheus v0.9.0 recusa `#06b6d4`: 2,37:1 contra o mínimo de 3:1. Ele também usa uma só cor de marca nos dois temas | D5 |
| [Guia de storage](../aicontext/integracoes/storage.md) | Chave `blog/example/diagram.webp`; cliente S3 instalado | O Scriptum pede chave por UUID, porque ela aparece em eventos. O SDK saiu na P1; há um cliente próprio em `packages/operations` | RM3; extrair o cliente na P4m; os nomes `R2_*` do guia são mantidos |
| [Portfólio](../aicontext/modulos/portfolio.md) e [arquitetura](../aicontext/arquitetura.md) | Evento de publicação invalida cache | Sem cache compartilhado não há o que invalidar | Expiração de 10 s |
| [Spec 002](002-web-astro.md) e spec 004 | Repositório privado | O repositório responde sem login no GitHub | Informar Alfredo; não muda a P4 |

## Decisões para Alfredo

### Bloqueiam alguma fatia

**D1. Aprovar esta spec e as emendas à P3.** Bloqueia toda a implementação. O site passa a ler os artigos da API por um canal interno do servidor, sem porta aberta. O que você precisa saber:
- *Rascunhos:* o visitante nunca os vê. No banco, porém, o login da API e o do backup conseguem lê-los. O do backup já lê tudo hoje.
- *Restauração:* depois de restaurar um backup, o blog fica fora do ar até você, ou quem opera o servidor, conferir os artigos. Sem isso, um artigo retirado voltaria. Se o banco original se perder, retiradas e mudanças feitas depois do último backup dependem da sua memória.
- *Banco:* surge um quinto login, só para publicar artigos.

Opções:
- *Aprovar (recomendado):* artigos aparecem em segundos, sem deploy.
- *Recusar:* o blog fica estático, e cada artigo exige novo deploy.

**D2. Onde ficam as imagens dos artigos.** Bloqueia só as imagens (P4m). Nas duas primeiras opções, a imagem é pública desde o envio, para quem tiver o endereço. Retirar o artigo não a apaga; depois de apagada, ela ainda pode aparecer por até 24 h em cópias temporárias.
- *`media.alfredopetri.dev.br` em um bucket novo do R2 (recomendado):* endereço seu e estável. Exige bucket, uma credencial só para ele e um registro de DNS, com sua autorização.
- *Endereço `r2.dev`:* mais rápido, mas a Cloudflare o destina a testes e limita o uso.
- *Sem imagens por enquanto:* nada a configurar; os artigos saem só com texto, código e tabelas.

### Podem seguir com o padrão indicado

**D3. Quando ligar o formulário de contato.** Hoje nada avisa você de uma mensagem nova, e não há tela para lê-la.
- *Ligar quando o `/admin` puder mostrar as mensagens (padrão, recomendado):* até lá, a página mostra e-mail e redes.
- *Ligar antes, com aviso por e-mail sem o conteúdo:* exige uma fatia extra, e a leitura seria por comando.
- *Ligar já, sem aviso:* mensagens podem ficar esquecidas.

**D4. Como publicar antes do `/admin`.**
- *Comando no servidor que lê Markdown (padrão, recomendado):* permite lançar o blog na P4.
- *Esperar a P5:* menos trabalho agora; o blog fica pronto, mas fechado.

**D5. Cor da marca.** O Morpheus recusa o ciano atual por contraste baixo no tema claro.
- *Manter as cores e adotar o Morpheus na P5 (padrão, recomendado):* nada muda no visual.
- *Trocar agora para um ciano mais escuro (`#0891b2`, que ele aceita):* antecipa a integração e muda a identidade.

### Fechadas nesta spec

Eram perguntas e viraram escolhas técnicas, reversíveis até o lançamento:

- **Experiência tem página própria.** O escopo da P4 já a separa de Sobre.
- **Projetos e experiência ficam em arquivos do repositório até a P5.** É a única forma que funciona antes do corte; no banco, não haveria tela para editá-los.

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
| Foto e imagem de compartilhamento (opcionais) | Página sem foto e cartão sem imagem |

## Referências

[Constituição](../constitution.md) · [Arquitetura](../aicontext/arquitetura.md) · [Design system](../aicontext/design-system.md) · [Internacionalização](../aicontext/internacionalizacao.md) · [Segurança](../aicontext/seguranca.md) · [Testes](../aicontext/testes.md) · [Observabilidade](../aicontext/observabilidade.md) · [Portfólio](../aicontext/modulos/portfolio.md) · [Contato](../aicontext/modulos/contato.md) · [Administrativo](../aicontext/modulos/administrativo.md) · [Spec 002](002-web-astro.md) · [Spec 003](003-api-worker.md) · [Spec 004](004-infraestrutura.md)
